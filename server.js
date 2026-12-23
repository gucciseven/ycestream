// YceStream: serve o site e apresenta os navegadores uns aos outros.
// Tela, câmera e voz NÃO passam por aqui: vão direto entre as pessoas (WebRTC).
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PEOPLE = Number(process.env.MAX_PEOPLE) || 12;
const PUBLIC = path.join(__dirname, 'public');
const EMPTY_ROOM_MS = 5 * 60 * 1000;

const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
if (process.env.TURN_URL) {
  iceServers.push({
    urls: process.env.TURN_URL.split(',').map((s) => s.trim()),
    username: process.env.TURN_USER || '',
    credential: process.env.TURN_PASS || '',
  });
}

/* ---------- páginas ---------- */
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
};
// Lê e comprime tudo uma vez, ao ligar.
const files = new Map();
for (const name of fs.readdirSync(PUBLIC)) {
  const type = TYPES[path.extname(name)];
  if (!type) continue;
  const raw = fs.readFileSync(path.join(PUBLIC, name));
  files.set('/' + name, {
    raw, type, br: zlib.brotliCompressSync(raw), gz: zlib.gzipSync(raw),
    etag: `W/"${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`,
  });
}
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; media-src 'self' blob: mediastream:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};

function json(res, body) {
  res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  let url;
  try { url = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400).end(); return; }

  if (url === '/api/online') {
    const v = (req.url.match(/[?&]v=([a-f0-9]{16})$/) || [])[1];
    if (v && (visitors.has(v) || visitors.size < 5000)) visitors.set(v, Date.now());
    return json(res, { online: onlineCount() });
  }
  const api = url.match(/^\/api\/sala\/([A-Z0-9]{6})$/);
  if (api) {
    const room = rooms.get(api[1]);
    return json(res, room ? { exists: true, locked: !!room.pass, full: room.peers.size >= MAX_PEOPLE } : { exists: false });
  }

  const f = files.get(url === '/' || /^\/sala\/[^/]+$/.test(url) ? '/index.html' : url);
  if (!f) { res.writeHead(404, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' }).end('Página não encontrada'); return; }
  const base = { ...HEADERS, 'Content-Type': f.type, ETag: f.etag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
  if ((req.headers['if-none-match'] || '').includes(f.etag.slice(3, -1))) { res.writeHead(304, base).end(); return; }
  const accept = req.headers['accept-encoding'] || '';
  if (/\bbr\b/.test(accept)) res.writeHead(200, { ...base, 'Content-Encoding': 'br' }).end(f.br);
  else if (/\bgzip\b/.test(accept)) res.writeHead(200, { ...base, 'Content-Encoding': 'gzip' }).end(f.gz);
  else res.writeHead(200, base).end(f.raw);
});

/* ---------- salas ---------- */
const rooms = new Map();
// Conta gente de verdade: quem está nas salas e quem está com a página inicial aberta.
const visitors = new Map();
function onlineCount() {
  const old = Date.now() - 70000;
  for (const [id, seen] of visitors) if (seen < old) visitors.delete(id);
  return visitors.size + [...rooms.values()].reduce((n, r) => n + r.peers.size, 0);
}

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode() {
  let code;
  do { code = Array.from({ length: 6 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join(''); } while (rooms.has(code));
  return code;
}
const hash = (pass, salt) => crypto.scryptSync(pass, salt, 32);
function makePass(pass) {
  if (!pass) return null;
  const salt = crypto.randomBytes(16);
  return { salt, key: hash(pass, salt) };
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v, lo, hi) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo);
const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
function broadcast(room, msg, except) {
  const text = JSON.stringify(msg);
  for (const p of room.peers.values()) if (p !== except && p.ws.readyState === 1) p.ws.send(text);
}
const publicPeer = (p) => ({ id: p.id, nick: p.nick, media: p.media });

function freeNick(room, nick, self) {
  const taken = new Set([...room.peers.values()].filter((p) => p !== self).map((p) => p.nick.toLowerCase()));
  let out = nick;
  for (let i = 2; taken.has(out.toLowerCase()); i++) out = `${nick} ${i}`;
  return out;
}
const cleanNick = (v) => str(v, 20).replace(/\s+/g, ' ').trim();

function join(ws, m) {
  const nick = cleanNick(m.nick);
  if (!nick) return send(ws, { t: 'error', code: 'nick' });

  const visit = /^[a-f0-9]{16}$/.test(m.visit) ? m.visit : null; // segredo de cada aba, nunca vai pros outros
  let code, room;
  if (m.create) {
    code = newCode();
    room = { code, pass: makePass(str(m.pass, 60)), peers: new Map(), strokes: new Map(), chat: [], owner: null, fails: 0, failReset: 0, timer: null };
    rooms.set(code, room);
  } else {
    code = str(m.room, 6).toUpperCase();
    room = rooms.get(code);
    if (!room) return send(ws, { t: 'error', code: 'missing' });
    if (room.peers.size >= MAX_PEOPLE && ![...room.peers.values()].some((p) => visit && p.visit === visit)) return send(ws, { t: 'error', code: 'full' });
    if (room.pass) {
      const now = Date.now();
      if (now > room.failReset) { room.fails = 0; room.failReset = now + 60000; }
      if (room.fails >= 10) return send(ws, { t: 'error', code: 'wait' });
      if (!crypto.timingSafeEqual(hash(str(m.pass, 60), room.pass.salt), room.pass.key)) {
        room.fails++;
        return send(ws, { t: 'error', code: 'pass' });
      }
    }
  }
  // A mesma aba voltou (celular saiu do navegador): tira a conexão antiga, que ficou parada.
  const ghost = visit && [...room.peers.values()].find((p) => p.visit === visit);
  const wasOwner = ghost && room.owner === ghost.id;
  if (ghost) { leave(ghost); ghost.ws.peer = null; ghost.ws.close(4001, 'aberta de novo'); }
  clearTimeout(room.timer);

  const finalNick = freeNick(room, nick);

  const peer = { id: crypto.randomUUID(), nick: finalNick, ws, room, visit, media: { mic: false, micId: null, cam: null, screen: null } };
  ws.peer = peer;
  if (!room.peers.size || wasOwner) room.owner = peer.id;
  send(ws, {
    t: 'joined', owner: room.owner, id: peer.id, nick: finalNick, room: code, locked: !!room.pass, iceServers,
    peers: [...room.peers.values()].map(publicPeer), chat: room.chat, strokes: [...room.strokes.values()],
  });
  room.peers.set(peer.id, peer);
  visitors.delete(m.visit);
  broadcast(room, { t: 'peer-joined', peer: publicPeer(peer) }, peer);
  if (wasOwner) broadcast(room, { t: 'owner', id: peer.id }, peer);
}

function leave(peer) {
  const { room } = peer;
  if (!room.peers.delete(peer.id)) return;
  broadcast(room, { t: 'peer-left', id: peer.id });
  if (room.owner === peer.id && room.peers.size) {
    room.owner = room.peers.keys().next().value;
    broadcast(room, { t: 'owner', id: room.owner });
  }
  if (!room.peers.size) room.timer = setTimeout(() => rooms.delete(room.code), EMPTY_ROOM_MS);
}

function handle(peer, m) {
  const { room } = peer;
  switch (m.t) {
    case 'signal': {
      const to = room.peers.get(m.to);
      if (to) send(to.ws, { t: 'signal', from: peer.id, data: m.data });
      break;
    }
    case 'media': {
      const s = m.media || {};
      peer.media = { mic: !!s.mic, micId: str(s.micId, 100) || null, cam: str(s.cam, 100) || null, screen: str(s.screen, 100) || null };
      broadcast(room, { t: 'media', id: peer.id, media: peer.media }, peer);
      break;
    }
    case 'chat': {
      const text = str(m.text, 1000).trim();
      const img = typeof m.img === 'string' && m.img.length < 300000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(m.img) ? m.img : undefined;
      if (!text && !img) break;
      const msg = { from: peer.id, nick: peer.nick, text, img, at: Date.now() };
      room.chat.push(msg);
      // guarda só as últimas imagens, pra não encher a memória
      const imgs = room.chat.filter((c) => c.img);
      if (imgs.length > 8) room.chat.splice(room.chat.indexOf(imgs[0]), 1);
      if (room.chat.length > 100) room.chat.shift();
      broadcast(room, { t: 'chat', msg });
      break;
    }
    case 'draw': {
      if (!Array.isArray(m.pts)) break;
      const pts = m.pts.slice(0, 400).map((n) => Math.round(num(n, 0, 1) * 1e4) / 1e4);
      if (pts.length % 2) pts.pop();
      const id = str(m.id, 40);
      if (!id || !pts.length) break;
      let s = room.strokes.get(id);
      if (s && s.by !== peer.id) break;
      if (!s) {
        s = { id, by: peer.id, color: /^#[0-9a-f]{6}$/i.test(m.color) ? m.color : '#ffffff', size: num(m.size, 1, 120), erase: !!m.erase, pts: [] };
        room.strokes.set(id, s);
        if (room.strokes.size > 3000) room.strokes.delete(room.strokes.keys().next().value);
      }
      if (s.pts.length > 8000) break;
      s.pts.push(...pts);
      broadcast(room, { t: 'draw', stroke: { ...s, pts } }, peer);
      break;
    }
    case 'nick': {
      const nick = cleanNick(m.nick);
      if (!nick) break;
      peer.nick = freeNick(room, nick, peer);
      broadcast(room, { t: 'nick', id: peer.id, nick: peer.nick });
      break;
    }
    case 'undo': {
      const s = room.strokes.get(str(m.id, 40));
      if (s && s.by === peer.id) { room.strokes.delete(s.id); broadcast(room, { t: 'undo', id: s.id }, peer); }
      break;
    }
    case 'clear':
      room.strokes.clear();
      broadcast(room, { t: 'clear', nick: peer.nick });
      break;
  }
}

/* ---------- conexões ---------- */
const wss = new WebSocketServer({
  server, path: '/ws', maxPayload: 400 * 1024,
  verifyClient: ({ origin, req }) => {
    try { return new URL(origin).host === (req.headers['x-forwarded-host'] || req.headers.host); } catch { return false; }
  },
});

wss.on('connection', (ws) => {
  ws.alive = true;
  ws.budget = 300;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('close', () => { if (ws.peer) leave(ws.peer); });
  ws.on('message', (raw) => {
    if (--ws.budget < 0) return ws.close(1008, 'mensagens demais');
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'ping') return send(ws, { t: 'pong' });
    if (ws.peer) handle(ws.peer, m);
    else if (m.t === 'join') join(ws, m);
  });
});

setInterval(() => { for (const ws of wss.clients) ws.budget = Math.min(300, ws.budget + 100); }, 1000);
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 20000);

server.listen(PORT, () => console.log(`YceStream rodando em http://localhost:${PORT}`));
