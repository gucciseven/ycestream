# YceStream

Site de salas da Black Yce: tela com som, câmera, voz, lousa e chat.

## Testar no seu computador
1. Instale o Node.js (https://nodejs.org).
2. Abra um terminal nesta pasta e rode `npm install` e depois `npm start`.
3. Abra http://localhost:3000

## Colocar no ar de graça (Render)
1. Crie um repositório no GitHub e envie todos os arquivos desta pasta, incluindo a pasta `public`.
2. No https://render.com, crie um "Web Service" e escolha esse repositório.
3. Build Command: `npm install`. Start Command: `npm start`. Plano: Free.
4. Quando terminar, o Render mostra o link do site. É esse que você manda pra galera.

O site precisa de HTTPS pra liberar tela, câmera e microfone. O Render já entrega assim.
Hospedagem só de arquivos (Netlify, GitHub Pages) não serve, porque o site tem um servidor.

## Ajustes (variáveis de ambiente, opcionais)
- `MAX_PEOPLE`: máximo de pessoas por sala (padrão 12).
- `TURN_URL`, `TURN_USER`, `TURN_PASS`: servidor TURN. Sem ele, algumas redes (4G, empresa, escola)
  não conseguem se conectar e o quadro mostra "sem conexão direta".

## Trocar a logo
Substitua `public/logo.svg` pela sua, com o mesmo nome.
