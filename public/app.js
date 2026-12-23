'use strict';
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
function icon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('class', 'i');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', '#i-' + name);
  s.append(u);
  return s;
}
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* sem armazenamento */ } },
};
let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('on'), 3800);
}
async function copy(text, done) {
  try { await navigator.clipboard.writeText(text); toast(done); } catch { prompt('Copie o link:', text); }
}

/* ================= entrada ================= */
let pending = null; // { create, pass } ou { room, locked }

const tab = {
  get: (k) => { try { return sessionStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { sessionStorage.setItem(k, v); } catch { /* sem armazenamento */ } },
};
const visitId = tab.get('yce-aba') || Array.from(crypto.getRandomValues(new Uint8Array(8)), (n) => n.toString(16).padStart(2, '0')).join('');
tab.set('yce-aba', visitId);
async function refreshOnline() {
  if ($('home').hidden) return;
  try {
    const { online } = await (await fetch('/api/online?v=' + visitId)).json();
    $('online').textContent = online;
    $('onlineText').textContent = online === 1 ? 'pessoa online agora' : 'pessoas online agora';
  } catch { /* tenta de novo depois */ }
}
refreshOnline();
setInterval(refreshOnline, 10000);

$('shareSite').onclick = () => copy(location.origin, 'Link do site copiado');
$('lock').onchange = () => { $('newPass').hidden = !$('lock').checked; if ($('lock').checked) $('newPass').focus(); };

function askNick(next) {
  if ($('nickGo').disabled) return; // já está entrando
  pending = next;
  // Quem já escolheu apelido entra direto (sala trancada ainda pede a senha).
  const saved = (store.get('yce-nick') || '').trim();
  const known = next.room && tab.get('yce-senha-' + next.room);
  if (saved && !next.rename && (!next.locked || known)) return enter(saved, next.create ? next.pass : known || '');
  $('nickSub').textContent = next.create ? 'É assim que você vai aparecer na sala nova.' : `É assim que você vai aparecer na sala ${next.room}.`;
  $('passWrap').hidden = !next.locked;
  $('nickError').textContent = '';
  $('nick').value = store.get('yce-nick') || '';
  $('nickTitle').textContent = next.rename ? 'Trocar apelido' : 'Qual é o seu apelido?';
  if (next.rename) $('nickSub').textContent = 'A galera vai ver o nome novo na hora.';
  $('nickGo').lastChild.textContent = next.rename ? 'Salvar' : 'Entrar';
  $('nickDialog').showModal();
  ($('nick').value && next.locked ? $('joinPass') : $('nick')).focus();
}
$('createForm').onsubmit = (e) => {
  e.preventDefault();
  const pass = $('lock').checked ? $('newPass').value.trim() : '';
  if ($('lock').checked && !pass) { $('newPass').focus(); toast('Escolha uma senha ou desligue a tranca'); return; }
  askNick({ create: true, pass });
};
async function openRoom(raw) {
  const code = (raw.trim().match(/(?:^|\/)([a-z0-9]{6})\/?$/i) || [])[1]?.toUpperCase();
  $('homeError').textContent = '';
  if (!code) { $('homeError').textContent = 'O código tem 6 letras ou números. Você também pode colar o link.'; return; }
  try {
    const info = await (await fetch('/api/sala/' + code)).json();
    if (!info.exists) $('homeError').textContent = `A sala ${code} não existe ou já fechou. Peça um link novo ou crie uma sala.`;
    else if (info.full) $('homeError').textContent = 'Essa sala está cheia agora.';
    else askNick({ room: code, locked: info.locked });
  } catch { $('homeError').textContent = 'Sem conexão com o site. Confira sua internet e tente de novo.'; }
}
$('joinForm').onsubmit = (e) => { e.preventDefault(); openRoom($('code').value); };
$('nickClose').onclick = () => $('nickDialog').close();
$('nickDialog').addEventListener('close', () => { if (!me) pending = null; });
function enter(nick, pass) {
  $('nickGo').disabled = true;
  $('nickError').textContent = $('homeError').textContent = '';
  if (!$('nickDialog').open) toast(`Entrando como ${nick}…`);
  session = { ...pending, nick, pass };
  connect();
}
// Mostra o erro na janela do apelido ou, se ela não abriu, na página inicial.
function enterFailed(text) {
  $('nickGo').disabled = false;
  if ($('nickDialog').open) $('nickError').textContent = text;
  else { $('homeError').textContent = text; toast(text); }
}
$('nickForm').onsubmit = (e) => {
  e.preventDefault();
  const nick = $('nick').value.trim();
  if (!nick) { $('nickError').textContent = 'Escreva um apelido pra entrar.'; $('nick').focus(); return; }
  store.set('yce-nick', nick);
  if (pending.rename) { if (nick !== me.nick) send({ t: 'nick', nick }); $('nickDialog').close(); return; }
  enter(nick, pending.create ? pending.pass : $('joinPass').value.trim());
};

/* ================= conexão com o servidor ================= */
let ws, session, me = null, iceServers = [], retry = 0;
const peers = new Map(); // id -> { id, nick, media, pc, slots, in, ... }
const local = { mic: null, cam: null, screen: null, micOn: false };
const send = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

const ERRORS = {
  nick: 'Escreva um apelido pra entrar.', missing: 'Essa sala não existe mais.', full: 'Essa sala está cheia agora.',
  pass: 'Senha errada. Confira com quem te chamou.', wait: 'Muitas senhas erradas. Espere um minuto e tente de novo.',
};
function connect() {
  const sock = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
  ws = sock;
  sock.onopen = () => send({ t: 'join', ...session, visit: visitId });
  sock.onmessage = (e) => { if (ws === sock) onMessage(JSON.parse(e.data)); };
  sock.onclose = (e) => {
    if (ws !== sock) return;
    if (e.code === 4001 && me) { leaveRoom(); $('homeError').textContent = 'Você abriu essa sala em outra aba.'; return; }
    if (!me) { enterFailed('Não deu pra conectar. Tente de novo.'); return; }
    toast('A conexão caiu. Reconectando…');
    setTimeout(() => { if (ws === sock) connect(); }, Math.min(8000, 1000 * 2 ** retry++));
  };
}
function drop() { const s = ws; ws = null; if (s) s.close(); }

function onMessage(m) {
  const p = peers.get(m.id || m.from);
  switch (m.t) {
    case 'pong': clearTimeout(pongTimer); break;
    case 'error':
      drop();
      if (me) { leaveRoom(); $('homeError').textContent = ERRORS[m.code] || 'Não deu pra voltar pra sala.'; } else {
        enterFailed(ERRORS[m.code] || 'Não deu pra entrar.');
        if (m.code === 'pass' && !$('nickDialog').open && session.room) { tab.set('yce-senha-' + session.room, ''); askNick({ room: session.room, locked: true }); $('nickError').textContent = ERRORS.pass; } else if (m.code === 'pass') { $('joinPass').focus(); $('joinPass').select(); }
      }
      break;
    case 'joined': onJoined(m); break;
    case 'peer-joined': addPeer(m.peer, false); note(`${m.peer.nick} entrou`); layout(); break;
    case 'peer-left': if (p) { note(`${p.nick} saiu`); removePeer(p); layout(); } break;
    case 'media': if (p) { p.media = m.media; layout(); } break;
    case 'signal': if (p) queue(p, () => onSignal(p, m.data)); break;
    case 'chat': addMsg(m.msg); if ($('side').hidden && m.msg.from !== me.id) $('bMore').classList.add('dot'); break;
    case 'draw': addStroke(m.stroke); if (focus !== 'board') $('bBoard').classList.add('dot'); break;
    case 'owner': owner = m.id; layout(); break;
    case 'nick': {
      const who = m.id === me.id ? me : p;
      if (!who) break;
      note(`${who.nick} agora é ${m.nick}`);
      who.nick = m.nick;
      if (who === me) session.nick = m.nick;
      layout();
      break;
    }
    case 'undo': strokes.delete(m.id); redraw(); break;
    case 'clear': strokes.clear(); mine.length = 0; redraw(); note(`${m.nick} limpou a lousa`); break;
  }
}

function onJoined(m) {
  const first = !me;
  me = { id: m.id, nick: m.nick };
  retry = 0;
  iceServers = m.iceServers;
  session = { room: m.room, pass: session.pass, nick: session.nick };
  if (m.locked) tab.set('yce-senha-' + m.room, session.pass);
  keepAwake();
  for (const p of [...peers.values()]) removePeer(p);
  if (first) {
    $('nickDialog').close();
    $('nickGo').disabled = false;
    $('joinPass').value = '';
    $('home').hidden = true;
    $('room').hidden = false;
    showChat(true);
    history.replaceState(null, '', '/sala/' + m.room);
    document.title = `Sala ${m.room} · YceStream`;
  } else toast('Você voltou pra sala');
  owner = m.owner;
  $('roomCode').textContent = m.room;
  $('roomLock').style.display = m.locked ? '' : 'none';
  $('log').textContent = '';
  m.chat.forEach(addMsg);
  strokes.clear();
  mine.length = 0;
  for (const s of m.strokes) strokes.set(s.id, s);
  redraw();
  m.peers.forEach((p) => addPeer(p, true));
  sendMedia();
  layout();
}

function leaveRoom() {
  drop();
  for (const p of [...peers.values()]) removePeer(p);
  for (const k of ['mic', 'cam', 'screen']) { local[k]?.getTracks().forEach((t) => t.stop()); local[k] = null; }
  local.micOn = false;
  me = null; focus = null; pending = null;
  clearTimeout(pongTimer);
  wakeLock?.release().catch(() => {}); wakeLock = null;
  for (const t of tiles.values()) t.root.remove();
  tiles.clear();
  meters.clear();
  $('room').hidden = true;
  $('home').hidden = false;
  history.replaceState(null, '', '/');
  document.title = 'YceStream';
  refreshOnline();
}
$('bExit').onclick = leaveRoom;

/* ================= sair e voltar pro navegador (celular) ================= */
let pongTimer, wakeLock;
// O celular congela a página quando você sai. Ao voltar, confere a conexão e reconecta na hora se ela caiu.
function comeBack() {
  if (!me || document.hidden) return;
  keepAwake();
  for (const v of document.querySelectorAll('video, audio')) if (v.srcObject && v.paused) start(v);
  if (!ws || ws.readyState !== 1) { if (!ws || ws.readyState !== 0) connect(); return; }
  send({ t: 'ping' });
  clearTimeout(pongTimer);
  pongTimer = setTimeout(() => { if (me) connect(); }, 2500);
}
document.addEventListener('visibilitychange', comeBack);
addEventListener('pageshow', comeBack);
addEventListener('online', comeBack);
// Não deixa o celular apagar a tela sozinho enquanto está na sala.
async function keepAwake() {
  try { if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* sem suporte */ }
}
// Janelinha que continua por cima dos outros aplicativos.
const canFloat = (v) => (document.pictureInPictureEnabled && !!v.requestPictureInPicture) || !!v.webkitSupportsPresentationMode?.('picture-in-picture');
async function floatVideo(v) {
  try {
    if (document.pictureInPictureElement === v) await document.exitPictureInPicture();
    else if (document.pictureInPictureEnabled && v.requestPictureInPicture) await v.requestPictureInPicture();
    else v.webkitSetPresentationMode(v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
  } catch { toast('Este navegador não abriu a janelinha. No iPhone, tente pelo Safari.'); }
}
const copyLink = () => copy(`${location.origin}/sala/${session.room}`, 'Link da sala copiado');
$('copyCode').onclick = copyLink;
$('invite').onclick = copyLink;

/* ================= WebRTC: cada navegador fala direto com os outros ================= */
// Cada conexão nasce com 4 canais fixos (voz, câmera, imagem e som da tela). Ligar ou desligar
// algo só troca a faixa do canal, sem negociar de novo. Quem chega na sala é quem inicia.
const SLOTS = ['audio', 'video', 'video', 'audio'];
const outgoing = () => [local.mic?.getAudioTracks()[0], local.cam?.getVideoTracks()[0], local.screen?.getVideoTracks()[0], local.screen?.getAudioTracks()[0]];

function addPeer(info, caller) {
  const p = { ...info, caller, failed: false, slots: [], early: [], chain: Promise.resolve() };
  const pc = p.pc = new RTCPeerConnection({ iceServers });
  p.audio = el('audio');
  p.audio.autoplay = true;
  $('audios').append(p.audio);
  pc.onicecandidate = ({ candidate }) => { if (candidate) send({ t: 'signal', to: p.id, data: { candidate } }); };
  pc.onconnectionstatechange = () => {
    p.failed = pc.connectionState === 'failed';
    if (p.failed) { if (caller) queue(p, () => call(p, true)); else send({ t: 'signal', to: p.id, data: { restart: true } }); }
    if (pc.connectionState === 'connected') tune();
    layout();
  };
  peers.set(p.id, p);
  if (caller) {
    useSlots(p, SLOTS.map((kind) => pc.addTransceiver(kind, { direction: 'sendrecv' })));
    queue(p, () => call(p));
  }
}
function queue(p, job) {
  p.chain = p.chain.then(() => (peers.get(p.id) === p ? job() : null)).catch((err) => { if (peers.get(p.id) === p) console.warn('conexão', err); });
}
function useSlots(p, slots) {
  p.slots = slots;
  const [mic, cam, video, sound] = slots.map((t) => t.receiver.track);
  p.in = { mic: new MediaStream([mic]), cam: new MediaStream([cam]), screen: new MediaStream([video, sound]) };
  fill(p);
}
function fill(p) { const out = outgoing(); p.slots.forEach((t, i) => { t.sender.replaceTrack(out[i] || null).catch(() => {}); }); }
function removePeer(p) {
  p.pc.onconnectionstatechange = p.pc.onicecandidate = null;
  p.pc.close();
  p.audio.remove();
  meters.delete(p.id);
  peers.delete(p.id);
}
async function call(p, iceRestart = false) {
  if (p.pc.signalingState !== 'stable') return;
  await p.pc.setLocalDescription(await p.pc.createOffer({ iceRestart }));
  sendDesc(p);
}
// Pede som estéreo e com mais qualidade, e vídeo que já começa nítido em vez de ir melhorando aos poucos.
function betterSdp(sdp) {
  return sdp.replace(/useinbandfec=1/g, 'useinbandfec=1;stereo=1;maxaveragebitrate=128000')
    .split(/(?=^m=)/m).map((part) => {
      if (!part.startsWith('m=video')) return part;
      for (const [line, pt] of part.matchAll(/^a=rtpmap:(\d+) (?:VP8|VP9|H264|AV1)\/90000\r?\n/gm)) {
        const fmtp = new RegExp(`^a=fmtp:${pt} [^\\r\\n]*`, 'm');
        part = fmtp.test(part) ? part.replace(fmtp, '$&;x-google-start-bitrate=2500') : part.replace(line, `${line}a=fmtp:${pt} x-google-start-bitrate=2500\r\n`);
      }
      return part;
    }).join('');
}
function sendDesc(p) {
  const { type, sdp } = p.pc.localDescription;
  send({ t: 'signal', to: p.id, data: { description: { type, sdp: betterSdp(sdp) } } });
}
async function onSignal(p, { description, candidate, restart }) {
  const { pc } = p;
  if (description) {
    await pc.setRemoteDescription(description);
    if (description.type === 'offer') {
      if (!p.slots.length) {
        const slots = pc.getTransceivers();
        slots.forEach((t) => { t.direction = 'sendrecv'; });
        useSlots(p, slots);
      }
      await pc.setLocalDescription(await pc.createAnswer());
      sendDesc(p);
    }
    for (const c of p.early.splice(0)) await pc.addIceCandidate(c);
    tune(); layout();
  } else if (candidate) {
    if (pc.remoteDescription) await pc.addIceCandidate(candidate); else p.early.push(candidate);
  } else if (restart && p.caller) await call(p, true);
}
// Tela mais nítida (texto, jogo parado) ou mais fluida (movimento rápido). Fica salvo.
let sharp = store.get('yce-tela') !== 'fluida';
function setSharp(on) {
  sharp = on;
  store.set('yce-tela', on ? 'nitida' : 'fluida');
  $('mSharp').querySelector('span').textContent = on ? 'Tela: mais nítida' : 'Tela: mais fluida';
  const v = local.screen?.getVideoTracks()[0];
  if (v) v.contentHint = on ? 'detail' : 'motion';
  tune();
}
// Divide a banda de envio entre quem está assistindo (canal 1 é a câmera, 2 é a tela).
function tune() {
  const n = Math.max(1, peers.size);
  const rates = [[1, Math.min(9e5, Math.max(2e5, 3e6 / n))], [2, Math.min(8e6, Math.max(1.5e6, 20e6 / n))]];
  for (const p of peers.values()) for (const [slot, value] of rates) {
    const s = p.slots[slot]?.sender;
    const params = s?.getParameters();
    const rate = Math.round(value);
    const prefer = slot === 2 && sharp ? 'maintain-resolution' : 'balanced';
    if (!params?.encodings?.length || (params.encodings[0].maxBitrate === rate && params.degradationPreference === prefer)) continue;
    params.encodings[0].maxBitrate = rate;
    params.degradationPreference = prefer;
    s.setParameters(params).catch(() => {});
  }
}

function publish(kind, stream) {
  local[kind] = stream;
  peers.forEach(fill);
  tune(); sendMedia(); layout();
}
function unpublish(kind) {
  const stream = local[kind];
  if (!stream) return;
  local[kind] = null;
  peers.forEach(fill);
  stream.getTracks().forEach((t) => t.stop());
  sendMedia(); layout();
}
const myMedia = () => ({ mic: local.micOn, micId: local.mic?.id || null, cam: local.cam?.id || null, screen: local.screen?.id || null });
const sendMedia = () => send({ t: 'media', media: myMedia() });

const denied = (what, err) => toast(err.name === 'NotFoundError' ? `Não achei ${what} neste aparelho`
  : err.name === 'NotAllowedError' ? `Libere ${what} no navegador pra usar` : `Não deu pra ligar ${what}. Veja se outro programa está usando.`);
const once = (fn) => { let busy = false; return async () => { if (busy) return; busy = true; try { await fn(); } finally { busy = false; } }; };

$('bMic').onclick = once(async () => {
  if (!local.mic) {
    let s;
    try { s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); } catch (err) { return denied('o microfone', err); }
    if (!me) return s.getTracks().forEach((t) => t.stop());
    s.getAudioTracks()[0].onended = () => { local.micOn = false; unpublish('mic'); };
    local.micOn = true;
    return publish('mic', s);
  }
  local.micOn = !local.micOn;
  local.mic.getAudioTracks()[0].enabled = local.micOn;
  sendMedia(); layout();
});
$('bCam').onclick = once(async () => {
  if (local.cam) return unpublish('cam');
  let s;
  try { s = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, resizeMode: { ideal: 'none' } } }); } catch (err) { return denied('a câmera', err); }
  if (!me) return s.getTracks().forEach((t) => t.stop());
  s.getVideoTracks()[0].onended = () => unpublish('cam');
  publish('cam', s);
});
const iOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const android = /Android/i.test(navigator.userAgent);
const NO_SCREEN = iOS ? 'Pra passar a tela pelo iPhone, atualize pro iOS 27 ou mais novo e abra o site no Safari.'
  : android ? 'Os navegadores do Android não deixam passar a tela. Dá pra abrir a câmera, ou usar um computador.'
    : 'Este navegador não passa a tela. Abra o site no Chrome ou no Edge.';
$('bScreen').onclick = once(async () => {
  if (local.screen) return unpublish('screen');
  if (!navigator.mediaDevices?.getDisplayMedia) return toast(NO_SCREEN);
  let s;
  try {
    // No celular, pedido simples: as opções avançadas são só de computador.
    s = await navigator.mediaDevices.getDisplayMedia(iOS || android ? { video: true, audio: true } : {
      video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 30, max: 60 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, systemAudio: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'include',
    });
  } catch (err) { if (android) toast(NO_SCREEN); else if (err.name !== 'NotAllowedError') toast('Não deu pra compartilhar a tela. Tente de novo.'); return; }
  if (!me) return s.getTracks().forEach((t) => t.stop());
  const v = s.getVideoTracks()[0];
  v.contentHint = sharp ? 'detail' : 'motion';
  v.onended = () => unpublish('screen');
  if (!s.getAudioTracks().length) toast(iOS ? 'Compartilhando sem o som do aparelho.' : 'Compartilhando sem som. Pra ir com som, marque a opção de áudio ao escolher a tela.');
  publish('screen', s);
});

/* ================= quem aparece onde ================= */
const tiles = new Map();
let owner = null;
const quality = new Map(); // id -> 0 a 4 barras
let focus = null; // chave de um quadro, 'board' ou null (todos lado a lado)

function wanted() {
  const list = [];
  const add = (id, nick, media, get, self, failed) => {
    for (const kind of ['screen', 'cam']) if (media[kind]) list.push({ key: `${id}:${kind}`, id, nick, kind, stream: get(kind), self, mic: media.mic, failed });
  };
  add(me.id, me.nick, myMedia(), (k) => local[k], true, false);
  for (const p of peers.values()) add(p.id, p.nick, p.media, (k) => p.in?.[k], false, p.failed);
  return list;
}
const COLORS = ['#7dd3fc', '#ffffff', '#38bdf8', '#bae6fd', '#0ea5e9', '#cbd5e1', '#67e8f9', '#93c5fd'];
const colorOf = (nick) => COLORS[[...nick].reduce((n, c) => (n * 31 + c.codePointAt(0)) >>> 0, 7) % COLORS.length];
const letter = (nick) => [...nick][0].toUpperCase();
function bars(id) { const b = el('span', 'bars'); b.dataset.bars = id; for (let i = 0; i < 4; i++) b.append(el('i')); return b; }
function people() {
  const rows = [{ ...me, media: myMedia() }, ...peers.values()].map((p) => {
    const li = el('li');
    li.dataset.id = p.id;
    li.dataset.q = quality.get(p.id) || 0;
    const ava = el('span', 'ava', letter(p.nick));
    ava.style.background = colorOf(p.nick);
    li.append(ava);
    if (p.id === owner) { const c = icon('crown'); c.classList.add('crown'); c.setAttribute('aria-label', 'Criou a sala'); li.append(c); }
    li.append(el('span', 'nick', p.id === me.id ? `${p.nick} (você)` : p.nick));
    if (p.media.screen) li.append(icon('screen'));
    li.append(icon(p.media.mic ? 'mic' : 'mic-off'));
    if (p.id !== me.id) li.append(bars(p.id));
    return li;
  });
  $('people').replaceChildren(...rows);
  $('count').textContent = rows.length;
  $('meNick').textContent = me.nick;
  $('meLetter').textContent = letter(me.nick);
  $('meLetter').parentNode.style.background = colorOf(me.nick);
  $('hello').textContent = `Bem-vindo, ${me.nick}!`;
}
function makeTile(d) {
  const root = el('div', 'tile ' + d.kind);
  const video = el('video');
  video.autoplay = video.playsInline = true;
  video.muted = d.self || d.kind === 'cam';
  const avatar = el('div', 'avatar', [...d.nick][0].toUpperCase());
  const name = el('div', 'name');
  const label = el('span');
  const mic = el('div'); mic.append(icon('mic-off')); mic.style.display = 'flex';
  name.append(mic, label);
  const acts = el('div', 'acts');
  if (d.kind === 'screen' && !d.self && !iOS) { // no iPhone o volume é só pelos botões do aparelho
    const vol = el('input');
    Object.assign(vol, { type: 'range', min: 0, max: 1, step: 0.05 });
    vol.value = 1;
    vol.setAttribute('aria-label', `Volume da tela de ${d.nick}`);
    vol.oninput = () => { video.volume = vol.value; };
    acts.append(vol);
  }
  const zoom = el('button');
  zoom.append(icon('focus'));
  zoom.onclick = () => { focus = focus === d.key ? null : d.key; layout(); };
  const full = el('button', 'fs');
  full.append(icon('full'));
  full.title = 'Tela cheia';
  full.setAttribute('aria-label', 'Tela cheia');
  full.onclick = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (root.requestFullscreen) root.requestFullscreen();
    else video.webkitEnterFullscreen?.();
  };
  if (!d.self && canFloat(video)) {
    video.setAttribute('autopictureinpicture', '');
    const pip = el('button', 'pip');
    pip.append(icon('pip'));
    pip.title = 'Janela flutuante';
    pip.setAttribute('aria-label', 'Janela flutuante');
    pip.onclick = () => floatVideo(video);
    acts.append(pip);
    if (d.kind === 'screen' && (iOS || android) && !store.get('yce-dica-janela')) {
      store.set('yce-dica-janela', '1');
      setTimeout(() => toast('Vai sair do navegador? Toque no botão de janelinha em cima da tela antes.'), 4500);
    }
  }
  acts.append(zoom, full);
  const mirror = el('div', 'selfnote');
  mirror.append(icon('screen'), el('b', '', 'Sua tela está ao vivo'), el('span', '', 'A galera está vendo. Aqui ela fica escondida pra não virar espelho.'));
  root.append(video, avatar, mirror, name, acts);
  return { root, video, avatar, mirror, label, mic, zoom, full };
}
// Junta vários pedidos de redesenho em um só por quadro.
let drawing = false;
function layout() {
  if (drawing) return;
  drawing = true;
  setTimeout(() => { drawing = false; draw(); }, 0);
}
function draw() {
  if (!me) return;
  const list = wanted();
  const keys = new Set(list.map((d) => d.key));
  for (const [k, t] of tiles) if (!keys.has(k)) { t.root.remove(); tiles.delete(k); }
  for (const d of list) if (!tiles.has(d.key)) { tiles.set(d.key, makeTile(d)); if (d.kind === 'screen' && focus !== 'board') focus = d.key; }
  if (focus && focus !== 'board' && !keys.has(focus)) focus = list.find((d) => d.kind === 'screen')?.key || null;

  $('board').hidden = focus !== 'board';
  $('welcome').hidden = !!(focus || list.length);
  $('soundHelp').hidden = !!list.length && !local.screen;
  $('center').classList.toggle('boarding', focus === 'board');
  people();
  $('bBoard').setAttribute('aria-pressed', focus === 'board');
  if (focus === 'board') $('bBoard').classList.remove('dot');
  const n = focus ? 1 : Math.max(1, list.length);
  $('stage').style.setProperty('--cols', innerWidth <= 860 ? (n > 3 ? 2 : 1) : Math.ceil(Math.sqrt(n)));

  for (const d of list) {
    const t = tiles.get(d.key);
    const home = !focus || focus === d.key ? $('stage') : $('strip');
    const moved = t.root.parentNode !== home;
    if (moved) home.append(t.root);
    // Mostrar a própria tela inteira dentro dela mesma vira um túnel sem fim.
    const tunnel = d.self && d.kind === 'screen' && d.stream?.getVideoTracks()[0]?.getSettings().displaySurface === 'monitor';
    const src = tunnel ? null : d.stream || null;
    t.mirror.hidden = !tunnel;
    if (t.video.srcObject !== src) t.video.srcObject = src;
    if (src && t.video.paused) start(t.video);
    t.video.hidden = !src;
    t.avatar.hidden = !!src || d.kind === 'screen';
    t.full.hidden = !src;
    t.root.classList.toggle('mirror', d.self && d.kind === 'cam');
    t.mic.hidden = d.kind === 'screen' || d.mic;
    const who = d.self ? `${d.nick} (você)` : d.nick;
    t.label.textContent = (d.kind === 'screen' ? `Tela de ${who}` : who) + (d.failed ? ', sem conexão direta' : d.kind === 'screen' && !d.stream ? ', conectando…' : '');
    t.zoom.title = focus === d.key ? 'Ver todos lado a lado' : 'Ver grande';
    t.zoom.setAttribute('aria-label', t.zoom.title);
  }
  for (const p of peers.values()) {
    const s = (p.media.mic && p.in?.mic) || null;
    if (p.audio.srcObject !== s) { p.audio.srcObject = s; if (s) start(p.audio); }
    meter(p.id, p.media.mic ? s : null);
  }
  meter(me.id, local.micOn ? local.mic : null);

  $('bMic').setAttribute('aria-pressed', local.micOn);
  $('bMic').querySelector('use').setAttribute('href', local.micOn ? '#i-mic' : '#i-mic-off');
  $('bCam').setAttribute('aria-pressed', !!local.cam);
  $('bCam').querySelector('span').textContent = local.cam ? 'Fechar câmera' : 'Abrir câmera';
  $('bCam').setAttribute('aria-label', local.cam ? 'Fechar câmera' : 'Abrir câmera');
  $('bScreen').setAttribute('aria-pressed', !!local.screen);
  $('bScreen').querySelector('span').textContent = local.screen ? 'Parar de compartilhar' : 'Compartilhar tela';
  $('bScreen').setAttribute('aria-label', $('bScreen').textContent);
}
addEventListener('resize', layout);
// Celular costuma bloquear som sem toque. A imagem começa muda na hora e o som entra no primeiro toque.
function start(media) {
  media.play().catch((err) => {
    if (err.name !== 'NotAllowedError') return;
    $('unlock').hidden = false;
    if (media.tagName === 'VIDEO' && !media.muted) { media.muted = true; media.dataset.waiting = '1'; media.play().catch(() => {}); }
  });
}
document.addEventListener('click', () => {
  $('unlock').hidden = true;
  if (actx && actx.state !== 'running') actx.resume().catch(() => {});
  for (const m of document.querySelectorAll('video, audio')) {
    if (!m.srcObject) continue;
    if (m.dataset.waiting) { delete m.dataset.waiting; m.muted = false; }
    if (m.paused) start(m);
  }
});
// iPhones antigos não têm janela nativa: mostra a mesma janela de um jeito simples.
for (const d of document.querySelectorAll('dialog')) {
  if (d.showModal) continue;
  d.classList.add('old');
  d.showModal = () => { d.open = true; d.setAttribute('open', ''); };
  d.close = () => { d.open = false; d.removeAttribute('open'); d.dispatchEvent(new Event('close')); };
  d.querySelector('form[method=dialog]')?.addEventListener('submit', (e) => { e.preventDefault(); d.close(); });
}

/* contorno verde em quem está falando */
const meters = new Map();
let actx;
function meter(id, stream) {
  const old = meters.get(id);
  if (old?.stream === stream) return;
  old?.src.disconnect();
  meters.delete(id);
  if (!stream) return;
  actx ||= new AudioContext();
  actx.resume();
  const src = actx.createMediaStreamSource(stream);
  const an = actx.createAnalyser();
  an.fftSize = 512;
  src.connect(an);
  meters.set(id, { stream, src, an, buf: new Float32Array(512) });
}
setInterval(() => {
  if (!me) return;
  for (const li of $('people').children) {
    const m = meters.get(li.dataset.id);
    let level = 0;
    if (m) { m.an.getFloatTimeDomainData(m.buf); level = Math.sqrt(m.buf.reduce((a, x) => a + x * x, 0) / m.buf.length); }
    li.firstChild.classList.toggle('talk', level > 0.015);
    tiles.get(li.dataset.id + ':cam')?.root.classList.toggle('talk', level > 0.015);
  }
}, 150);

/* ================= chat ================= */
function append(node) {
  const log = $('log');
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  log.append(node);
  if (stick) log.scrollTop = log.scrollHeight;
}
function note(text) { append(el('div', 'note', text)); }
function addMsg(m) {
  const box = el('div', 'msg' + (m.from === me.id ? ' me' : ''));
  const body = el('p');
  for (const part of m.text.split(/(https?:\/\/[^\s]+)/)) {
    if (/^https?:\/\//.test(part)) { const a = el('a', '', part); a.href = part; a.target = '_blank'; a.rel = 'noopener noreferrer'; body.append(a); } else body.append(part);
  }
  if (m.img && /^data:image\/jpeg;base64,/.test(m.img)) { const im = el('img'); im.alt = `Imagem de ${m.nick}`; im.onload = () => { $('log').scrollTop = $('log').scrollHeight; }; im.src = m.img; body.append(im); }
  box.append(el('b', '', m.nick), el('time', '', new Date(m.at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })), body);
  append(box);
}
$('chatForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('chatText').value.trim();
  if (!text) return;
  if (ws?.readyState !== 1) return toast('Sem conexão. A mensagem não foi enviada.');
  send({ t: 'chat', text });
  $('chatText').value = '';
};
function showChat(on) {
  $('side').hidden = !on;
  $('mChat').querySelector('span').textContent = on ? 'Esconder chat' : 'Mostrar chat';
  if (on) { $('bMore').classList.remove('dot'); $('log').scrollTop = $('log').scrollHeight; }
}
// Imagem no chat: diminui no navegador antes de mandar.
async function sendImage(file) {
  if (!file?.type.startsWith('image/')) return;
  if (ws?.readyState !== 1) return toast('Sem conexão. A imagem não foi enviada.');
  try {
    const bmp = await createImageBitmap(file);
    for (const [max, q] of [[1100, 0.8], [900, 0.65], [640, 0.5]]) {
      const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
      const c = el('canvas');
      c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
      const x = c.getContext('2d');
      x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
      x.drawImage(bmp, 0, 0, c.width, c.height);
      const img = c.toDataURL('image/jpeg', q);
      if (img.length < 290000) return send({ t: 'chat', text: '', img });
    }
    toast('Essa imagem é grande demais.');
  } catch { toast('Não deu pra abrir essa imagem.'); }
}
$('imgBtn').onclick = () => $('imgFile').click();
$('imgFile').onchange = () => { sendImage($('imgFile').files[0]); $('imgFile').value = ''; };
$('chatText').onpaste = (e) => { const f = [...e.clipboardData.files][0]; if (f) { e.preventDefault(); sendImage(f); } };

/* ================= topo da sala ================= */
const toggleMenu = (on) => { $('menu').hidden = !on; $('bMore').setAttribute('aria-expanded', on); };
$('bMore').onclick = () => toggleMenu($('menu').hidden);
document.addEventListener('click', (e) => { if (!e.target.closest('#bMore')) toggleMenu(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleMenu(false); });
$('meBtn').onclick = $('mNick').onclick = () => { askNick({ rename: true }); $('nick').value = me.nick; $('nick').select(); };
$('mChat').onclick = () => showChat($('side').hidden);
$('mFull').onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.().catch(() => {}); };
$('mSharp').onclick = () => { setSharp(!sharp); toast(sharp ? 'Sua tela vai mais nítida, boa pra texto e detalhes' : 'Sua tela vai mais fluida, boa pra jogo e filme'); };
setSharp(sharp);
$('mExit').onclick = leaveRoom;
$('soundHelp').onclick = () => $('soundDialog').showModal();

// A barra some quando o mouse fica parado em cima de um vídeo.
let idleTimer;
function wake() {
  $('frame').classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (me && tiles.size && focus !== 'board') $('frame').classList.add('idle'); }, 3000);
}
for (const ev of ['pointermove', 'pointerdown', 'focusin']) $('frame').addEventListener(ev, wake);

// Barrinhas de conexão, pelo tempo de resposta real entre os navegadores.
setInterval(async () => {
  if (!me) return;
  for (const p of [...peers.values()]) {
    let rtt = null;
    try { for (const r of (await p.pc.getStats()).values()) if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded' && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime * 1000; } catch { /* conexão fechando */ }
    quality.set(p.id, p.pc.connectionState !== 'connected' ? (p.failed ? 1 : 0) : rtt == null ? 0 : rtt < 120 ? 4 : rtt < 220 ? 3 : rtt < 400 ? 2 : 1);
  }
  if (!me) return;
  for (const li of $('people').children) li.dataset.q = quality.get(li.dataset.id) || 0;
  const known = [...peers.keys()].map((id) => quality.get(id)).filter(Boolean);
  const q = ws?.readyState !== 1 ? 1 : known.length ? Math.min(...known) : 0;
  $('conn').dataset.q = q;
  $('connText').textContent = ['Conexão', 'Conexão ruim', 'Conexão média', 'Conexão boa', 'Conexão ótima'][q];
}, 2000);

/* ================= lousa ================= */
const cv = $('canvas'), ctx = cv.getContext('2d');
const strokes = new Map(), mine = [];
let color = '#ffffff', erasing = false, stroke = null, buffer = [];

$('bBoard').onclick = () => {
  focus = focus === 'board' ? wanted().find((d) => d.kind === 'screen')?.key || null : 'board';
  layout();
};
for (const [hex, label] of [['#ffffff', 'Branco'], ['#a78bfa', 'Roxo'], ['#60a5fa', 'Azul'], ['#6ee7a8', 'Verde'], ['#fde047', 'Amarelo'], ['#fb7185', 'Vermelho']]) {
  const b = el('button');
  b.style.background = hex;
  b.dataset.c = hex;
  b.title = label;
  b.setAttribute('aria-label', label);
  b.onclick = () => { color = hex; erasing = false; tools(); };
  $('colors').append(b);
}
function tools() {
  for (const b of $('colors').children) b.setAttribute('aria-pressed', !erasing && b.dataset.c === color);
  $('erase').setAttribute('aria-pressed', erasing);
}
tools();
$('erase').onclick = () => { erasing = !erasing; tools(); };
$('undo').onclick = () => { const id = mine.pop(); if (id) { strokes.delete(id); send({ t: 'undo', id }); redraw(); } };
$('clear').onclick = () => { if (strokes.size && confirm('Limpar a lousa pra todo mundo?')) send({ t: 'clear' }); };

function paint(s, from = 0) {
  const { width: w, height: h } = cv, p = s.pts;
  ctx.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over';
  ctx.strokeStyle = s.color;
  ctx.lineWidth = s.size;
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.beginPath();
  const i0 = Math.max(0, from - 2);
  ctx.moveTo(p[i0] * w, p[i0 + 1] * h);
  if (p.length === 2) ctx.lineTo(p[0] * w + 0.1, p[1] * h);
  for (let i = i0 + 2; i < p.length; i += 2) ctx.lineTo(p[i] * w, p[i + 1] * h);
  ctx.stroke();
}
function redraw() { ctx.clearRect(0, 0, cv.width, cv.height); for (const s of strokes.values()) paint(s); }
function addStroke(part) {
  const s = strokes.get(part.id);
  if (!s) { strokes.set(part.id, part); paint(part); return; }
  const from = s.pts.length;
  s.pts.push(...part.pts);
  paint(s, from);
}
function flush() {
  if (!stroke || !buffer.length) return;
  send({ t: 'draw', id: stroke.id, color: stroke.color, size: stroke.size, erase: stroke.erase, pts: buffer.splice(0) });
}
function point(e) {
  const r = cv.getBoundingClientRect();
  const c = (v) => Math.min(1, Math.max(0, v));
  const pts = [c((e.clientX - r.left) / r.width), c((e.clientY - r.top) / r.height)];
  buffer.push(...pts);
  addStroke({ id: stroke.id, pts });
}
cv.onpointerdown = (e) => {
  if (e.button || stroke) return;
  cv.setPointerCapture(e.pointerId);
  const size = Number($('size').value);
  stroke = { id: me.id.slice(0, 8) + Date.now().toString(36), color, size: erasing ? size * 4 : size, erase: erasing, pts: [], pointer: e.pointerId };
  strokes.set(stroke.id, stroke);
  mine.push(stroke.id);
  point(e);
};
cv.onpointermove = (e) => { if (stroke?.pointer === e.pointerId) point(e); };
cv.onpointerup = cv.onpointercancel = (e) => { if (stroke?.pointer === e.pointerId) { flush(); stroke = null; buffer = []; } };
setInterval(flush, 50);

// Hospedagem grátis dorme sem tráfego: enquanto você está na sala, avisa que ela está em uso.
setInterval(() => { if (me) send({ t: 'ping' }); }, 4 * 60 * 1000);

// Abriu pelo link do convite.
if (location.pathname.startsWith('/sala/')) { $('code').value = location.pathname.split('/')[2]; openRoom($('code').value); }
