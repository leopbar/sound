# Sound — guia obrigatório antes de qualquer alteração

> **Leia este arquivo inteiro antes de mudar qualquer coisa no sistema.** Ele resume o que existe,
> por que foi feito assim e quais invariantes não podem ser quebrados. Detalhes de uso/deploy
> estão no [README.md](README.md). Ao concluir uma mudança relevante, **atualize este arquivo**.

Idioma: o usuário conversa em **português**; textos de UI, mensagens de erro da API,
comentários e README são em português. Mensagens de commit em inglês.

## O que é

Player de música: busca vídeos no YouTube e toca o áudio via proxy. A busca no catálogo MusicBrainz
(aba "Gravações") foi **removida** por trazer versões erradas; faixas antigas dela (`kind: 'recording'`,
e de Jamendo/Internet Archive) salvas em playlists continuam tocando pelo `/api/stream`. Desde o commit `143441b` tem **login obrigatório**, **playlists
por usuário no PostgreSQL** e **painel de administração**. Dá para **enviar uma música ou uma
playlist a outro usuário** e **tocar a fila na TV** (Google Cast). Está publicado num
VPS (Docker Compose num subcaminho, atrás do nginx do servidor; ver "Ambiente").

## Arquitetura

```
Navegador ──▶ nginx já existente no servidor (subcaminho)  — ou Caddy (perfil "https")
          ──▶ nginx (client/, serve o build do React e faz proxy de {base}/api)
          ──▶ Express (server/, porta 4000) ──▶ PostgreSQL 17 (volume pgdata)
```

### Subcaminho (`BASE_PATH`)
O app roda na raiz (local, `:8088`) **ou** num subcaminho (ex.: `https://seudominio.com/sound`).
- O caminho vem do `APP_URL` (servidor: `config.basePath`, rotas em `${basePath}/api`) e do build
  arg `BASE_PATH` (cliente: `base` do Vite; arquivos em `html/<BASE_PATH>/`). **Os dois têm que bater.**
- Front: nunca escreva `/api/...`, `/icons/...` ou `'/'` direto; use `client/src/lib/base.js`
  (`API_BASE`, `APP_BASE`, `appPath()`). `manifest.webmanifest` usa URLs relativas; `sw.js` deriva
  a base do próprio escopo.
- `streamUrl` das faixas fica salva **relativa** (`/api/stream/...`); o cliente prefixa `API_BASE`.
- `client/nginx.conf.template`: o nginx oficial aplica `envsubst` só em `BASE_PATH`
  (`NGINX_ENVSUBST_FILTER`). Não escreva `${BASE_PATH}` em comentários do template.
- Better Auth: `baseURL = ${APP_URL}/api/auth` (o roteador dele usa o pathname dessa URL).
  Cookies com `cookiePrefix: 'sound'` (o domínio pode hospedar outros apps).
- Healthcheck do Docker: `/api/health` sempre existe na raiz, além de `${basePath}/api/health`.

- **client/**: React 18 + Vite 6 + Tailwind 3 + Zustand 5. Sem router: `App.jsx` alterna views
  (`search | playlists | admin | account`) por estado.
- **server/**: Express 4, **CommonJS**. Better Auth é ESM-only, mas carrega via `require()`
  (Node ≥ 22.12 tem require(esm)); a imagem usa `node:22-alpine`. Não converta para ESM sem motivo.
- Tudo é **mesma origem** (`/api` via nginx em prod, proxy do Vite em dev): cookies first-party,
  sem CORS para o `<audio>`, Web Audio API funciona.

### Arquivos-chave do backend
| Arquivo | Papel |
|---|---|
| `server/auth.js` | Configuração **única** do Better Auth (plugins, sessão, rate limit, hooks). |
| `server/config.js` | Variáveis de ambiente. Em produção exige `BETTER_AUTH_SECRET` ≥ 32 chars. |
| `server/db.js` | `pg.Pool` + helper `transaction(fn)`. |
| `server/migrate.js` | Roda na subida: `getMigrations` do Better Auth + `CREATE TABLE IF NOT EXISTS` das tabelas do app. Também roda isolado (`node migrate.js`). |
| `server/middleware/requireAuth.js` | Sessão obrigatória; 403 `PASSWORD_CHANGE_REQUIRED` se senha temporária. Popula `req.user`/`req.session`. `requireAuthOrTicket` (só no `/api/stream`): sessão **ou** o bilhete `?cast=` da TV (`lib/castTicket.js`), que exige a sessão de quem mandou ainda de pé (conferida no banco a cada pedido: sair, suspensão e senha temporária calam a TV); marca `req.tv` e põe os cabeçalhos CORS. |
| `server/routes/api.js` | `/api/health` público; `/api/stream` com `requireAuthOrTicket` (a TV não tem cookie), por isso vem antes; **tudo abaixo de `router.use(requireAuth)`** só com sessão. |
| `server/services/lyrics.js` | Letras via LRCLIB (sem chave): `/api/get` exato (com duração) → `/api/search` com pontuação. O `/get` responde **503** quando não acha: tratado como "sem correspondência". Limpa título/canal de faixas do YouTube (`kind=video`), inclusive sobras **sem parênteses** no fim (`stripTrailingNoise`: "remastered version 1984"; só sai se houver palavra forte como remastered/version/video/lyrics, então "1999" fica). Sem resultado, **nova busca pelo começo do título** (metade, mín. 2 palavras), aceitando só música cujo nome inteiro esteja no título completo. O LRCLIB recusa pedidos **ao acaso** com 429 (`retry-after: 1`), mesmo sem carga nossa: `lrclib()` repete em 429/5xx/sem resposta (1,5 s, 3 s, 5 s; até 15 s). Falha passageira **nunca** vira "não encontrada" (vira 502, sem cache). Letra encontrada fica **no banco** (`lyrics_cache`, para sempre) e 24h na memória; "não encontrada" só 24h na memória (e `no-store` no navegador). Rota `GET /api/lyrics` (atrás do `requireAuth`). |
| `server/services/translate.js` | Tradução das letras para pt-BR pelo **LibreTranslate** próprio (contêiner `libretranslate`, só na rede Docker; `LIBRETRANSLATE_URL`/`_TARGET`/`_API_KEY`). Detecta o idioma pela letra inteira e traduz em blocos de até 50 linhas/4000 caracteres, sempre uma tradução por linha. A tradução completa fica **no banco** (`translation_cache`, por hash do texto) e 7 dias na memória; falha vira 502 `TRANSLATION_UNAVAILABLE`, sem cache. Letra já em português ⇒ `same: true`. Rota `POST /api/lyrics/translation` `{ lines }` (atrás do `requireAuth`). Testes em `server/test/translate.test.js`. |
| `server/services/musicService.js` | Busca (`GET /api/search`, alias antigo `/api/search/youtube`): vídeos do YouTube na ordem dele, filtrando < 30 s e > 20 min. Cache 1h. |
| `server/services/charts.js` | Tela inicial "Mais tocadas no mundo": playlist oficial **Top 50 - Global do Spotify**, lida do `__NEXT_DATA__` da página de incorporação (`open.spotify.com/embed/playlist/…`, sem chave; a Web API não entrega playlists editoriais a apps novos). Cada música vira um vídeo do YouTube pela busca (`artista principal - título`), aceitando só vídeos com duração a ±20 s da do Spotify e preferindo canal "- Topic"/do artista, sem live/cover/remix. 30 primeiras com vídeo; título/artista/duração vêm do Spotify. `kind: 'song'`, `rank`. Cache 6h da lista, 7 dias por música. Rota `GET /api/charts/top` (atrás do `requireAuth`). |
| `server/services/streamService.js` | Proxy de áudio (YouTube: **a cópia no disco** se houver, `audioCache.js`; senão, yt-dlp; Jamendo/Archive). Cada pedido do YouTube imprime `[stream] <id> bytes=… src=disk\|cache\|joined\|worker\|cli resolve=… queue=… wait=… upstream=… total=…` (ms) para diagnosticar a demora para tocar (`queue` = espera por um processo do yt-dlp; `wait` = espera do `available_at`; `tv=1` = pedido pela TV). Tocou pelo YouTube ⇒ 3 s depois a música inteira começa a ser guardada no disco. **`available_at`**: o YouTube só libera a URL depois do tempo do anúncio que mostraria (5–6 s na maioria das medições), contado do pedido do yt-dlp; antes disso responde 403. É o piso de uma faixa **nunca tocada** (~8 s até sair som); o servidor espera até lá (limite 30 s). Anúncio longo (raro, 10–28 s): `avoidLongAd` pede outro endereço enquanto o tempo corre e fica com o que liberar antes. Na pré-carga esse tempo passa antes do clique. Um 403 depois disso ⇒ resolve de novo uma vez; negada de novo ⇒ a próxima resolução vai com `fresh` (sem os players em cache do yt-dlp). O clique numa faixa em pré-carga passa à frente na fila (`ytdlp.prioritize`). Toda resposta do axios em stream passa por `keepOpen()`: o follow-redirects deixa um timeout de inatividade no socket que **cortava a música** quando o `<audio>` parava de ler (buffer cheio, tela bloqueada). Queda no meio do download **não** invalida a URL em cache (só falha antes dos cabeçalhos). Quem desiste enquanto a música é preparada já fechou a conexão quando ela fica pronta: `pipeWithErrors` confere `res.destroyed` e fecha a origem ou o arquivo (o `close` não vem de novo). Não use a URL remota como id em erro/log (a do Jamendo pode levar a chave). |
| `server/services/audioCache.js` | **Cópias das músicas no disco** (dez/2026: em 4 semanas de log, 36 dos 56 cliques demorados eram de músicas que já tinham tocado antes, porque a URL do YouTube só vale algumas horas). Arquivo inteiro (~4 MB) em `/data/audio` (volume `audio`, `AUDIO_CACHE_DIR`); da segunda vez em diante sai em menos de 0,5 s sem falar com o YouTube. Limite `AUDIO_CACHE_MB` (padrão 4096; 0 desliga): passou, saem as que não tocam há mais tempo (a data do arquivo é a do último uso). Nunca deixa menos de 2 GB livres no disco. É só cache: pode ser apagado, e falha daqui não impede a música de tocar. Log `[audio]`. |
| `server/services/prepare.js` | Guarda músicas no disco **antes** do clique, uma por vez e com prioridade baixa. `soon` (2 s entre elas): música enviada a alguém, adicionada a uma playlist, próximas da fila mandada para a TV. `later` (45 s entre elas, só até 80% do limite e sem apagar outras): playlists de quem abriu o app e as mais tocadas do mundo. Espera 20 s depois de alguém pedir uma música que não estava no disco; anti-bot/429 do YouTube ⇒ para por 1 h; vídeo que falhou só é tentado de novo depois de 6 h. |
| `server/services/ytdlp.js` + `ytdlp_worker.py` | Resolve a URL do áudio. **Processos permanentes** do yt-dlp (`YTDLP_WORKERS`, padrão 3; um vídeo por vez cada) em vez de um processo por música. **Cache do player analisado** (nov/2026: a música levava 15–29 s para começar no VPS): o que pesa é o desafio JS, em que o yt-dlp manda o player inteiro do YouTube (~2,7 MB) para o node analisar a cada vídeo (~1,3 s numa máquina boa, ~15 s no VPS com CPU disputada). O yt-dlp sabe guardar o player já analisado (node em ~1 s no mesmo VPS; resolução de ~16 s para ~5 s) mas traz isso desligado (`_ENABLE_PREPROCESSED_PLAYER_CACHE`, por causa do tamanho dos arquivos); o worker liga (nome interno: se sumir numa versão nova, só volta a ficar lento; o log `processos permanentes com o yt-dlp X (com\|SEM cache do player analisado)` avisa) e cuida da limpeza: pasta própria por versão do yt-dlp (`~/.cache/sound-ytdlp/<versão>`, `YTDLP_CACHE_DIR`), só os 8 players mais recentes (~4 MB cada), `fresh` apaga todos. `YTDLP_PLAYER_CACHE=0` desliga. Na subida e a cada versão nova, um **aquecimento** resolve o vídeo de teste para o player ficar pronto antes do primeiro clique (`[ytdlp] aquecimento: …`); player novo do YouTube ⇒ a primeira resolução paga a análise inteira uma vez (15–33 s no VPS: eram as piores demoras do log). Para esse preço não cair num clique, **`keepWarm`** resolve o vídeo de teste quando faz tempo que nada é resolvido: 30 min com alguém usando o app (o sinal é a consulta a `/api/shares/inbox`), 2 h sem ninguém (`[ytdlp] conferência: …`). Player novo é analisado por **um processo de cada vez** (`share_analysis` no worker, trava em arquivo): o outro espera e aproveita o resultado, em vez de os dois disputarem a CPU. O worker também pula os manifestos HLS/DASH (não servem ao proxy). **Fila** (`viaWorker`/`pump`): clique na frente; pré-carga (`priority: 'low'`: busca, parada) atrás, sempre deixando um processo livre, e **nunca na linha de comando** (antes, 3 das 4 pré-cargas de cada busca viravam processos de linha de comando disputando CPU com o clique); clique sem processo livre espera até 20 s por um antes de ir para a linha de comando (que no VPS leva 25 s ou mais). A **linha de comando é a reserva** e fica igual à do yt-dlp (sem cache, lenta): nenhum processo de pé, processo caiu/travou (35 s; linha de comando 40 s) ou `YTDLP_WORKERS=0`. Cada processo roda no **próprio grupo** (`detached`) e o tempo esgotado mata o grupo: o node do desafio morria órfão gastando CPU. O contêiner usa `init: true` (tini recolhe órfãos; antes viravam zumbis do `node index.js`). A linha de comando é `python3 -m yt_dlp` (respeita o `PYTHONPATH` da versão ativa). Pré-carga (`priority: 'low'`) deixa um processo livre para o clique. Erro não definitivo no processo permanente ⇒ tenta pela linha de comando e, se ela acertar, recicla os processos e apaga os players em cache (`recycle({ purge: true })`). Reciclados a cada 300 vídeos; voltam sozinhos depois de queda (1 s → 2 min). Cookies: o worker grava os renovados após cada vídeo e **recarrega o arquivo quando ele muda por fora** (renovação manual), para não sobrescrevê-lo com os antigos. O ytdl-core foi removido (arquivado em ago/2025, falhava sempre). |
| `server/services/ytdlpUpdate.js` | **Atualização automática do yt-dlp** (em nov/2026 o YouTube mudou o player, a versão da imagem parou de resolver o desafio e o deploy, com cache do Docker, nunca a atualizava). Confere o PyPI 2 min após subir, a cada `YTDLP_UPDATE_HOURS` (6) e logo após falha não definitiva/tempo esgotado (`checkSoon`, no máximo a cada 30 min). Versão nova ⇒ `pip install --target` (com `nice`) numa pasta temporária do volume `ytdlp` (`/data/ytdlp/<versão>`), confere que carrega, **testa resolvendo um vídeo** (`YTDLP_TEST_VIDEO`); só não ativa se ela falhar e a atual funcionar. Ativa via `PYTHONPATH` (`env()`), grava `current.json` e recicla os processos permanentes (o `ready` deles informa a versão no log). Na subida usa a do volume se for mais nova que a da imagem **e** carregar; senão, a da imagem. A conferência da versão (`versionIn`) repete quando estoura o tempo: numa máquina ocupada, o servidor concluía que o yt-dlp não existia e ficava sem processos permanentes até alguém reiniciá-lo. PyPI com UA genérico. `YTDLP_AUTO_UPDATE=0` desliga; build arg `YTDLP_VERSION` fixa a versão da imagem (teste: comece numa antiga e veja `[ytdlp] atualizado de X para Y`). |
| `server/routes/api.js` → `POST /api/client-log` | Diário do player enviado pelo aparelho (pausas com motivo, erros, quedas de rede, retomadas, tela bloqueada; `start` = ms do pedido da faixa até sair som, `src=net\|local`). Só imprime `[client] u=<8 chars do id> <data> <evento> chave=valor` no log (lista fechada de eventos, valores saneados, repetidos descartados). Para "toca mas não sai som": `start` traz `vol` (volume efetivo do `<audio>`) e `ctx` (estado do AudioContext; `none` = sem grafo), `boot` traz `vol` (volume salvo no aparelho) e `audio st=…` registra o AudioContext saindo de `running`. Para diagnosticar o celular: `docker compose logs server \| grep '\[client\]'`. |
| `server/routes/playlists.js` | CRUD de playlists do usuário logado. |
| `server/routes/shares.js` | Compartilhar com outro usuário (`/api/shares`, atrás do `requireAuth`). `GET /users` lista só **id e nome** (sem e-mail; exclui você e suspensos). **Playlist**: `POST /` `{ playlistId, userId }` cria convite (1 pendente por lista+destinatário). `POST /:id/accept` cria uma **cópia** das faixas atuais como playlist nova do destinatário, nome `"<lista> (De <remetente>)"` (cabe em 60), sem tocar nas que ele já tem; lista apagada antes do aceite ⇒ 410. `/:id/decline`, `/:id/seen` (remetente viu). **Música** (`track_share`): `POST /tracks` `{ track, userId }` (a faixa vai inteira, por `cleanTrack`; 1 pendente por faixa+destinatário; já é preparada no disco), `POST /tracks/respond` `{ ids, accept }` e `POST /tracks/seen` `{ ids }` (em grupo, como aparecem na tela; vista a resposta, a linha é apagada). Estas vêm **antes** das `/:id/…` (senão `/tracks/seen` casaria com `/:id/seen`). Máx. 100 pendentes por remetente, de cada tipo. `GET /inbox` → `incoming` e `outcomes` (playlists: convites recebidos e respostas ainda não vistas), `incomingTracks` e `trackOutcomes` (músicas). Cada rota só enxerga convites em que o usuário é remetente ou destinatário. |
| `server/routes/cast.js` + `server/lib/castTicket.js` | Endereços que a **TV** consegue abrir (ela busca o áudio sozinha e não tem o cookie). `POST /api/cast/tickets` `{ paths }` devolve, para cada `streamUrl`, o bilhete `?cast=<validade>.<id da sessão>.<HMAC>`: vale para **um** caminho, por 24 h, com chave própria derivada do `BETTER_AUTH_SECRET`. Também o formato do áudio e a capa grande (`hq720`); a capa tem prazo de 700 ms no total e nunca segura a música (até 6 conexões reaproveitadas: uma fila comprida abria 60 de uma vez). |
| `server/routes/admin.js` | Rotas de admin próprias (cadastro, senha temporária). Checa `req.user.role === 'admin'`. |
| `server/lib/tempPassword.js` | Gera/aplica/criptografa/lê/limpa senhas temporárias. |
| `server/lib/mailer.js` | Nodemailer via `SMTP_URL`; sem SMTP, imprime links no log. |
| `server/scripts/create-admin.js` | Cria ou recupera admin com senha temporária. |
| `server/index.js` | Ordem de montagem importa: `app.all('/api/auth/*', toNodeHandler(auth))` vem **antes** de qualquer `express.json()`. |

### Arquivos-chave do frontend
| Arquivo | Papel |
|---|---|
| `client/src/lib/authClient.js` | `createAuthClient` (plugins passkey, admin, inferAdditionalFields) + tradução de códigos de erro para PT. |
| `client/src/lib/api.js` | `request()` com `credentials: 'include'`; 401/403 disparam `authClient.$store.notify('$sessionSignal')` (refaz o `useSession`). `playlistsApi`, `adminApi`. |
| `client/src/App.jsx` | Gate: sem sessão → `AuthScreen`; `mustChangePassword` → `ForcePasswordChange`; senão `Player` (montado com `key={user.id}`). |
| `client/src/components/AuthScreen.jsx` | Login, cadastro, passkey (inclui autofill condicional), social, esqueci/redefinir senha. |
| `client/src/components/AccountView.jsx` | Perfil, passkeys, troca de senha, sessões ativas, excluir conta. |
| `client/src/components/AdminView.jsx` | Painel admin (só aparece para `role === 'admin'`). |
| `client/src/components/AddToPlaylist.jsx` | Botão "+" (menu: playlists existentes + criar nova). Variantes `card` (canto do card, aparece no hover), `row` (fim da linha da lista) e `bar` (PlayerBar, menu abre para cima). Nas duas primeiras o menu também tem "Enviar para um usuário…" (na barra há um botão só para isso). Se a faixa já está em alguma playlist vira **✓** em destaque (no card fica sempre visível); o menu continua abrindo para adicionar a outras. |
| `client/src/components/SearchResults.jsx` + `TrackList.jsx` | A busca fica sempre compacta no topo. Sem busca, mostra as **30 mais tocadas no mundo** (`store/chartStore.js`, numeradas com `ranked`); apagar o campo de busca volta para elas (`searchStore.clear`). Resultados da busca em **lista** (padrão: miniatura pequena, nome, canal · views, duração) ou **grade** (cards 16:9). Alternância no canto, lembrada em `localStorage['sound:searchView']`. |
| `client/src/lib/useSortable.js` | Reordenação por arrasto **sem HTML5 drag-and-drop** (não funciona no toque): mouse arrasta a linha; toque = segurar ~350 ms ou arrastar pela alça (`touch-action: none`). `touchmove` não passivo bloqueia a rolagem durante o arrasto; rola sozinho perto das bordas/PlayerBar (`[data-player-bar]`). |
| `client/src/lib/pwa.js` | Instalação como app: captura `beforeinstallprompt` cedo (store Zustand), detecta iOS/standalone, registra `/sw.js` (só em produção). Botão em `components/InstallButton.jsx` (nav; no iOS mostra instruções). |
| `client/src/store/lyricsStore.js` + `components/LyricsPanel.jsx` | Letra carregada quando a faixa **começa a tocar** (efeito no `PlayerBar`). Painel em tela cheia atrás da PlayerBar: linha atual destacada (LRC), clique numa linha faz seek; rolagem automática pausa 4 s após rolagem manual. O painel **abre sozinho** a cada faixa nova que começa a tocar; pausar/retomar não o reabre. **Tradução**: botão no cabeçalho do painel (só com letra em texto), desligado por padrão e lembrado em `localStorage['sound:lyricsTranslate']`; a tradução só é buscada com ele ligado (uma vez por faixa, `translation[trackId]`) e aparece em letra menor sob cada linha (sincronizada ou simples). Letra em português desabilita o botão. Erro ao carregar mostra **"Tentar de novo"** (`retry`). |
| `client/src/lib/beatGrid.js` + `lib/beatWorker.js` + `components/Dancer.jsx` + `components/dancers.jsx` + `store/dancerStore.js` | Dançarino: personagem SVG (gato, sapo, pinguim, robô, boneco) que dança no ritmo. **Sincronia por grade pré-calculada**: com o dançarino ligado, a faixa é baixada de novo (`fetch` do `/api/stream`), decodificada a 22.050 Hz mono e analisada num Web Worker com `@audio/beat-track` (Ellis, programação dinâmica; BPM limitado a 70–160; +46 ms = meio quadro de análise). Validado contra o "Beat This!" (CPJKU): ~98% das batidas a ±70 ms. Grade em cache (memória + `localStorage['sound:beats']`, 40 faixas, deltas em ms). O download da grade só começa com a faixa tocando e o `<audio>` já com o arquivo baixado (ou após 10 s; na TV, na hora), não é cancelado quando o `Dancer` remonta (troca de layout do painel), só por outra faixa ou ao desligar (`cancelBeatGrid`). O `Dancer` lê `engine.now() + 35 ms` (`engine.now()` = `audio.currentTime − (outputLatency + baseLatency)` ou, com a música na TV, o tempo dela; os 35 ms compensam a suavização e o quadro) e acha a batida por busca binária; a pose tem ataque seco na batida. Enquanto a grade não fica pronta (ou se falhar), usa `lib/beatTracker.js` (detecção ao vivo pelo `beatAnalyser` do `audioEngine`), que também fornece a intensidade. O `Dancer` só escreve variáveis CSS (`--bob`, `--armL`…) a cada quadro, **sem re-render do React**. Personagem sorteado por faixa (nunca repete o anterior). Botão próprio na PlayerBar, independente da letra: os dois ligados ⇒ a letra ocupa a área toda e o personagem fica **por cima**, na metade de cima (`pointer-events-none`); a linha atual para 12 px abaixo dele e as já cantadas sobem por trás, quase invisíveis (6%). A rolagem é calculada no `SyncedLyrics` (`[data-lyrics-scroll]`, unidades `cqh`); só um ⇒ tela cheia. Ligado/desligado fica em `localStorage['sound:dancer']`; só a letra abre sozinha. O X/Esc do painel desliga os dois. |
| `client/src/store/playerStore.js` + `hooks/useAudioPlayer.js` | Player. **Música na TV**: com `remote` ligado (`attachRemote`), play/pause/seek/troca de faixa vão para a TV (`castStore.js`), o `<audio>` fica solto (`engine.unload()`) e os eventos dele são ignorados (`isRemote()`); o que a TV informa entra por `onRemote`. Código que precise do tempo da música usa `currentTime` do store ou `engine.now()`, **nunca** `engine.audio.currentTime`. `playNow(faixas)` toca já, logo depois da atual, e a fila segue; `notify(texto)` mostra o aviso sobre a barra. Ao abrir o app (`getReady`), a música que ficou na fila já é baixada para a memória no Wi-Fi; nos dados móveis só o servidor se prepara. **Rede instável (4G) não é faixa quebrada**: em erro, `probeStream` sonda a rota; sem rede/gateway/429 ou servidor OK ⇒ `recover()` tenta de novo do ponto onde parou (`#t=` no src; 1, 2, 4, 8, 15, 30 s; sem rede espera o `online` sem limite) e mostra aviso; só pula quando o servidor responde JSON de erro (vídeo privado etc.) ou o navegador recusa o formato 2× seguidas com a tela acesa (um pedido travado com a tela apagada também termina em code 4). Vigia de 45 s em "carregando" (`watchStall`; o yt-dlp pode levar ~20 s no VPS). Passado 1 s em `loading`, o `PlayerBar` mostra o aviso de carregamento (`components/LoadingNotice.jsx`, no lugar do `Notice` quando não há aviso do player): um **bonequinho impaciente** (SVG, braços cruzados, batendo o pé), uma fala engraçada dele, "Carregando… pode levar até 20 s" e os segundos passando. O humor muda com a espera (`moodAt`: 0 esperando, 5 s irritado, 10 s bravo com veia, depois de 20 s furioso soltando fumaça, 30 s dormiu) e a fala é sorteada por humor a cada carregamento (`LINES`; curtas, no celular quebram em duas linhas sem cortar). O SVG é sempre o mesmo: o humor vai em `data-mood` e as animações ficam no CSS (`.waiter` em `index.css`, com `prefers-reduced-motion`). A contagem recomeça ao trocar de faixa; `pointer-events-none` no aviso inteiro, não pode bloquear cliques. Ao tocar, pré-resolve a próxima faixa no servidor (`warmStream`) e, quando a atual já foi toda baixada (ou faltam 90 s), **baixa a próxima inteira para a memória** (`lib/trackCache.js`, Blob, até 3 faixas, nunca descarta a que está tocando): com a tela apagada o Android corta a rede do app quando o som para no fim da faixa, e a próxima pedida pela rede travava até a tela acender (visto no log de produção). `playIndex` usa a cópia local se existir; erro descarta a cópia. O dançarino reaproveita o Blob. Com a tela apagada a recuperação não desiste e tenta de novo assim que a tela acende (`retryNow`). O `<audio>` guarda a faixa carregada em `engine.trackId`. **Grafo da Web Audio só sob demanda** (`engine.wantGraph`, pedido pelo `Visualizer` quando aparece na tela e pelo `Dancer`): `createMediaElementSource` desvia a saída do `<audio>` para o AudioContext para sempre, e contexto parado = música tocando muda; sem quem analise, o `<audio>` toca direto. Contexto fora de `running` com música tocando ⇒ `resume()`. **Volume**: em aparelho de toque (`pointer: coarse`) não há barra de volume e o volume do app é sempre 100% (`HAS_VOLUME_CONTROL`); um volume baixo salvo pela barra com o celular deitado deixava o som mudo. Fila + posição salvas por usuário em `localStorage['sound:player:<userId>']` (e `:pos`) e restauradas pausadas ao abrir; apagadas ao sair/excluir conta (`forgetPlayerState`). Pausa registra quem pediu (`user`, `lockscreen`, senão `system`). Media Session: pular/voltar/arrastar só com a opção da tela Conta → Reprodução (`sound:lockSkip`, desligada por padrão; o Android usa as mesmas ações para tela de bloqueio e fone). `seekto` fica **sempre registrado** e ignora o gesto com a opção desligada: sem handler, o Chrome faz o seek sozinho pela barra da tela de bloqueio. Ações do store recebem `via` string: nunca passe o handler direto no `onClick` (o evento viraria `via`). |
| `client/src/store/castStore.js` + `lib/castSdk.js` + `components/CastDialog.jsx` | **Tocar na TV** (Google Cast: Chromecast, Google TV, TVs com Cast embutido), no player pronto do Google (Default Media Receiver, nada a cadastrar). A TV recebe a fila com endereços assinados (`castApi.tickets`) e busca o áudio direto no servidor: segue tocando com o celular apagado, mas **precisa alcançar o endereço do app** (em `localhost` o botão só avisa). O SDK é um script do Google baixado só no primeiro toque no botão (ou ao reabrir o app com `sound:cast` guardado, para achar a TV que ainda toca). A lista de TVs só abre logo depois de um toque: se o SDK demorou, o app pede outro. A fila vai em partes (o SDK recusa mensagens acima de 32.768 caracteres; `topUp` manda o resto quando faltam 5); pular dentro do que já está lá usa `queueJumpToItem`. **O SDK não é de confiança nos avisos**: comando sem resposta só venceria em 10 min, conexão fechada com `error` não avisa ninguém, `SESSION_RESUMED` pode vir numa conexão nova e a mídia some do `getMediaSession()` entre uma faixa e outra. Por isso todo pedido passa por `ask()` (8 s; carga de faixa, 60 s) e, sem resposta, `askStatus()` decide entre seguir e soltar a TV ("A TV desconectou. Toque ▶ para continuar aqui."). Se falhar o pedido dos endereços (Wi-Fi do celular oscilou), a TV continua com a música de antes: o app avisa e volta para ela, em vez de mostrar a nova parada. Três faixas seguidas com erro ⇒ para. Sem Cast (iPhone/Safari), o botão abre a lista do AirPlay (não testado em aparelho). `leave()` antes de sair da conta. Diário: evento `cast` (`st=start\|resume\|end\|lost\|refused\|error\|none\|nosdk`). |
| `client/src/components/PlayerBar.jsx` + `VolumeControl.jsx` | Celular: três linhas (faixa e controles; progresso; botões em partes iguais). A partir de `md`: três colunas. Botões com `ToolButton`: enviar música, TV, letra, dançarino. `VolumeControl` recebe o store de quem manda no volume (`usePlayerStore` ou, na TV, `useCastStore`); no celular o volume da TV fica na janela da TV. |
| `client/src/lib/playerLog.js` | Fila do diário (`localStorage['sound:playerLog']`, 200 eventos), enviada a cada 10 s/ao esconder/ao fechar/ao voltar a rede, para `POST /api/client-log`. |
| `client/src/store/shareStore.js` + `components/ShareInbox.jsx` + `components/ShareDialog.jsx` | Compartilhamento. `openCompose({ playlist })` ou `openCompose({ track })` abre a escolha do usuário (`ShareDialog`, montado no `Player`): botão **Compartilhar** no topo da playlist; para uma música, o aviãozinho na barra do player e em cada linha da playlist, ou o menu do "+". `ShareInbox` consulta `/api/shares/inbox` a cada 20 s com a tela visível (e ao voltar a ficar visível/online) e mostra modais **bloqueantes** (sem Esc/clique fora): convite recebido ("🎶 Quero ouvir!" verde / "🙅 Agora não" vermelho; o de lista com 🎸🥁🎤🎹🎺) e depois a resposta para quem enviou ("🤩 Oba, X aceitou…" / "🤷 X recusou…"; OK marca como visto). Músicas da mesma pessoa aparecem **juntas numa janela só**; aceitas, tocam na hora (`playNow`, chamado antes de falar com o servidor: o navegador só deixa tocar logo depois do toque), aqui ou na TV. `done` guarda o que já foi respondido, para uma consulta em andamento não reabrir a janela. |
| `client/src/lib/dialog.js` + `components/DialogHost.jsx` + `components/Modal.jsx` + `components/ValidationBubble.jsx` | **Nada de popup do navegador**: não use `window.alert/confirm/prompt`; use `confirmDialog()`/`promptDialog()` (Promise; `DialogHost` montado no `App`). `Modal` sem `onClose` é bloqueante. `ValidationBubble` cancela o balão nativo de validação de formulário (evento `invalid` capturado no documento) e mostra a mensagem num balão do app sob o primeiro campo inválido. Exceções inevitáveis: o pedido de instalação do PWA e as janelas de passkey (WebAuthn) são do navegador. |
| `client/src/store/playlistStore.js` | Playlists vindas do servidor, atualização otimista; em erro, **recarrega do servidor** (não restaura snapshot, por causa de corridas). Importa `localStorage['sound:playlists']` legado no 1º login. |

## PWA (instalável no celular)

- `client/public/manifest.webmanifest` + ícones em `client/public/icons/` (gerados por
  `client/scripts/gen-icons.mjs` a partir de um SVG único: `npm i --no-save sharp && node scripts/gen-icons.mjs`).
- `client/public/sw.js`: cacheia só o casco (navegação rede-primeiro → `/` offline; `/assets/` e
  `/icons/` cache-primeiro). **Nunca intercepte `/api/`** (sessão, playlists e áudio precisam ir
  sempre ao servidor). Ao mudar a estratégia, troque o nome do cache (`sound-shell-vN`).
- nginx: `location = /manifest.webmanifest` define o MIME (o nginx não conhece `.webmanifest`);
  `sw.js` sai com `no-cache` pelo `location /`.
- Instalação só funciona em HTTPS (ou `localhost`); por IP da rede local o Chrome não oferece.
- O painel de navegador interno do app Claude (Electron) não registra service worker; para testar
  use Chrome de verdade (headless via `puppeteer-core` + `Page.getInstallabilityErrors`).
- Tela de bloqueio: `useAudioPlayer` alimenta a Media Session (metadados, play/pause, posição).

## Autenticação (Better Auth 1.7.x, self-hosted)

- **Métodos**: e-mail/senha (mín. 10, máx. 128; scrypt), **passkeys** (`@better-auth/passkey`,
  rpID = hostname do `APP_URL`), Google/GitHub opcionais (só ativam se as chaves existirem no env).
- **Have I Been Pwned**: senhas vazadas são recusadas (falha *fechada* se a API estiver fora).
- **Verificação de e-mail** só é exigida quando `SMTP_URL` está configurado (`mailEnabled`).
- **Sessão**: cookie httpOnly, `SameSite=Lax`, `Secure` quando `APP_URL` é https; 30 dias,
  renovada 1×/dia; `freshAge` 10 min. **`cookieCache` está DESLIGADO de propósito**: a sessão é
  conferida no banco a cada requisição para que logout, banimento, "desconectar dispositivos" e
  senha temporária valham na hora. Não religue sem resolver isso.
- **Rate limit** (Better Auth, memória): sign-in 5/min, sign-up 5/h, reset 5/h etc. IP vem do
  header `x-real-ip`, que o **nginx sobrescreve** (`proxy_set_header X-Real-IP $remote_addr`).
- **CSRF**: checagem de Origin do Better Auth; `trustedOrigins` = `APP_URL` + `CORS_ORIGINS`.
- `GET /api/auth-config` (público) informa ao front os provedores, se há verificação de e-mail e se
  o cadastro está aberto (`SIGNUP_ENABLED`).
- Mensagens de erro do Better Auth chegam em inglês com `code`; traduza em `authClient.js` (`MESSAGES`).

## Admin e senhas temporárias

- Plugin `admin` do Better Auth: colunas `role`, `banned`, `banReason`, `banExpires` em `user` e
  `impersonatedBy` em `session`. Endpoints em `/api/auth/admin/*` (listar, banir, setRole,
  revokeUserSessions, removeUser).
- Campo extra `user.mustChangePassword` (`input: false` → usuário não altera por conta própria).
- Fluxo: admin cria usuário (`POST /api/admin/users`) ou gera nova senha
  (`POST /api/admin/users/:id/temp-password`) → hash scrypt em `account.password` +
  **cópia criptografada (AES-256-GCM, chave HKDF do `BETTER_AUTH_SECRET`)** em `temp_password`
  + `mustChangePassword = true` + sessões apagadas. O admin consulta com
  `GET /api/admin/users/:id/temp-password` até o usuário trocar.
- A troca (`/change-password`, hook `after` em `auth.js`) ou o reset por e-mail (`onPasswordReset`)
  chamam `clearTemporaryPassword` → flag `false` e linha de `temp_password` apagada. O admin
  **nunca** vê a senha definitiva.
- Funções `ctx.internalAdapter.*` do Better Auth exigem contexto de requisição e **falham em
  scripts** ("No auth context found"). Em scripts/rotas próprias use SQL direto + `hashPassword`
  de `better-auth/crypto` (como em `lib/tempPassword.js`).
- Recuperar acesso de admin: `docker compose exec server node scripts/create-admin.js <email> "<nome>"`
  (o e-mail do admin real não fica neste arquivo; está na memória local da sessão).

## Banco de dados

- Tabelas do Better Auth (camelCase, aspas obrigatórias: `"user"`, `"userId"`, `"createdAt"`…):
  `user`, `session`, `account`, `verification`, `passkey`.
- Tabelas do app (snake_case): `playlist (id, user_id → user ON DELETE CASCADE, name 1..60, tracks jsonb, original_order jsonb NULL, …)`
  e `temp_password (user_id PK → user CASCADE, ciphertext, created_at)`,
  `playlist_share (id, sender_id/recipient_id → user CASCADE, playlist_id → playlist SET NULL, playlist_name, status pending|accepted|declined, sender_seen, created_at, responded_at)`,
  `track_share (id, sender_id/recipient_id → user CASCADE, track jsonb, status, created_at, responded_at)` (música enviada; a linha some quando o remetente vê a resposta),
  `lyrics_cache` e `translation_cache (key PK, data jsonb, created_at)` (letras e traduções já encontradas; podem ser apagadas, são só cache).
- Migrações rodam automaticamente na subida do servidor; o log "Database schema mismatch" no
  primeiro boot é esperado (aparece antes da migração).
- Ao adicionar plugin/campo no Better Auth, a migração automática cria as colunas — mas ela
  **recusa** coluna obrigatória sem default em tabela com dados: use `required: false`/`defaultValue`.

## Invariantes de segurança (não quebrar)

1. **Toda** query de playlist filtra por `user_id = req.user.id`; playlist alheia ⇒ **404**
   (indistinguível de inexistente). Usuário não vê playlist de outro — nem admin, por enquanto.
2. Faixas vindas do cliente passam por `cleanTrack` (whitelist de campos; `streamUrl` precisa
   começar com `/api/stream/`; thumbnails só `http(s)`). Limites: 200 playlists/usuário, 1000 faixas/playlist.
3. Mutação de faixas é feita em transação com `SELECT … FOR UPDATE` (`mutateTracks`).
   Reordenação recebe a lista completa de ids (`PUT /:id/order`) e valida que é uma permutação.
   Embaralhar (`POST /:id/shuffle`, no servidor) guarda em `playlist.original_order` a ordem de antes
   do 1º embaralhamento; `POST /:id/restore-order` volta a ela (faixas novas no fim) e zera a coluna.
   O JSON da playlist expõe `shuffled` (botão "Ordem original").
4. Busca e stream exigem sessão. Rotas novas: monte atrás de `requireAuth`. Única exceção: o
   `/api/stream` também aceita o bilhete assinado da TV (`?cast=`), preso a um caminho, a 24 h e à
   sessão de quem mandou. Não o aceite em nenhuma outra rota.
5. Rotas de admin novas: dentro de `routes/admin.js` (já checa o papel) ou endpoints do plugin.
6. Nunca guarde token/sessão em `localStorage`. Respostas com senha usam `Cache-Control: no-store`.
7. Não exponha a porta do app direto no VPS: `CLIENT_BIND=127.0.0.1` com Caddy na frente
   (senão `X-Forwarded-For` pode ser forjado, pois o nginx confia em redes privadas do Docker).
8. Não troque `BETTER_AUTH_SECRET` em produção: derruba todas as sessões e torna ilegíveis as
   senhas temporárias pendentes.
9. A CSP está escrita em **dois** lugares do `client/nginx.conf.template` (server e `location /`):
   mude nos dois. O único script de fora é o SDK do Google Cast, limitado às três pastas dele no
   `www.gstatic.com`, sem esquema (o SDK carrega os scripts com o esquema da página).

## Ambiente

- `.env` (não versionado) precisa de `BETTER_AUTH_SECRET` e `POSTGRES_PASSWORD`; o compose
  falha sem eles. Ver `.env.example` para o resto (`APP_URL`, `DOMAIN`, `CLIENT_BIND`, `SMTP_URL`,
  OAuth, `SIGNUP_ENABLED`, chaves de música).
- **Local do usuário**: stack de produção rodando em **http://localhost:8088** (`CLIENT_PORT=8088`,
  `APP_URL=http://localhost:8088` no `.env`). Depois de mudar código: `docker compose up -d --build`.
- **Portas ocupadas na máquina** por outros projetos: 5173 (outro Vite), 55432 e 5432 (outros
  Postgres), 8080, 80 etc. Para testes isolados use outro nome de projeto
  (`docker compose -p soundtest …` com outra `CLIENT_PORT`) e **não derrube o stack `sound`**.
- Dev com hot reload: `docker compose -f docker-compose.dev.yml up` (inclui Postgres; `APP_URL`
  `http://localhost:5173`).
- **Produção**: num subcaminho, atrás de um nginx já existente no servidor (ver README), com
  `SIGNUP_ENABLED=false` (contas novas só pelo painel Admin). Os detalhes operacionais (servidor,
  caminhos, portas) ficam **fora do repositório**, na memória local da sessão.
- **CI/CD** (`.github/workflows/deploy.yml`): push na `main` → job `build` (vite build com
  `BASE_PATH`, `node --check` do servidor) → job `deploy` (SSH com chave exclusiva, presa por
  `restrict,command=` ao `scripts/deploy.sh` do clone no servidor). O script só aceita SHA que
  esteja em `origin/main`, nunca volta versão, usa lock, roda `docker compose up -d --build --wait`
  e confere `{base}/api/health` pelo nginx. **O log do Actions é público**: o script não imprime
  caminhos nem `docker compose logs`. Host/usuário/chave/known_hosts ficam em secrets `DEPLOY_*`.
- **Este repositório é PÚBLICO.** Nunca versione IP/host de servidor, caminhos ou portas internas
  de produção, e-mails ou outros dados pessoais, nem segredos. Confira o diff antes de commitar.
- O servidor de produção hospeda outros sistemas: não mexa em nada que não seja do Sound.
- **YouTube bloqueia IPs de datacenter** ("Sign in to confirm you're not a bot"), inclusive para
  o yt-dlp: em servidor, o stream só funciona com cookies de uma conta Google secundária,
  arquivo Netscape em `./secrets/youtube-cookies.txt` (montado gravável em `/secrets`, porque o
  yt-dlp regrava os cookies renovados; legível só pelo uid 1000) + `YTDLP_COOKIES_FILE` no `.env`.

## Como testar uma mudança

1. `cd client && npx vite build` (pega erro de sintaxe/import) e `cd server && npm test`.
2. `docker compose up -d --build` e `docker compose logs server`.
3. Fluxos via `curl` precisam do header `Origin: http://localhost:8088` (CSRF) e de cookie jar.
4. Para testar admin sem mexer na conta real, crie um admin descartável com o script
   (`teste-admin@test.dev`), teste e apague-o depois (`DELETE FROM "user" WHERE email = …`).
   Nunca altere a senha/conta do admin real em testes.
5. O rate limit de login (5/min por IP) afeta testes repetidos: espere 1 min ou use outra conta.
6. **TV**: abra o app por `http://sound.localhost:<porta>` (com o `APP_URL` igual): é contexto seguro,
   como `localhost`, mas passa pela trava que recusa mandar para a TV um endereço que ela não alcança.
   Para uma TV de verdade tocar, o endereço tem que abrir a partir dela. Sem TV, dá para testar com o
   SDK real trocando `navigator.presentation` por uma TV simulada que responda às mensagens
   `v2_message` (foi assim em dez/2026).

## Regras de trabalho com o usuário

- **Nunca** faça `git commit`/`git push` sem autorização explícita a cada vez; **sem** trailer
  `Co-Authored-By` (regra global dele).
- Histórico de commits é direto na `main`.
- Ao terminar testes no navegador interno, pare a reprodução de áudio e feche a aba.
