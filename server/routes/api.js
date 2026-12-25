const express = require('express');
const musicService = require('../services/musicService');
const streamService = require('../services/streamService');
const prepare = require('../services/prepare');
const lyricsService = require('../services/lyrics');
const translateService = require('../services/translate');
const chartsService = require('../services/charts');
const { rateLimit } = require('../middleware/throttle');
const { requireAuth, requireAuthOrTicket } = require('../middleware/requireAuth');
const { HttpError } = require('../lib/errors');

const router = express.Router();

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get('/health', (req, res) => res.json({ ok: true, uptime: process.uptime() }));

// Áudio: única rota que também aceita o endereço assinado da TV, por isso vem antes do requireAuth.
const streamLimit = rateLimit({ windowMs: 60_000, max: 240 }); // seeks geram várias requisições
router.use('/stream', streamLimit, requireAuthOrTicket);

// Rotas específicas antes da rota genérica do YouTube.
router.get('/stream/jamendo/:trackId', wrap((req, res) =>
  streamService.streamJamendo(req.params.trackId, req, res)
));

router.get('/stream/archive/:identifier/*', wrap((req, res) =>
  streamService.streamArchive(req.params.identifier, req.params[0], req, res)
));

router.get('/stream/:videoId', wrap((req, res) =>
  streamService.streamYouTube(req.params.videoId, req, res)
));

// Daqui para baixo, só usuários logados.
router.use(requireAuth);

function readQuery(req) {
  const q = String(req.query.q || '').trim();
  if (!q) throw new HttpError(400, 'MISSING_QUERY', 'Informe o parâmetro "q".');
  if (q.length > 200) throw new HttpError(400, 'QUERY_TOO_LONG', 'Consulta muito longa.');
  return q;
}

/** Busca e já prepara o stream das primeiras faixas, para o primeiro play ser imediato. */
function searchRoute(searchFn) {
  return wrap(async (req, res) => {
    const q = readQuery(req);
    const results = await searchFn(q);
    streamService.prefetch(results.filter((t) => t.source === 'youtube').slice(0, 4).map((t) => t.sourceId));
    res.set('Cache-Control', 'public, max-age=300').json({ query: q, count: results.length, results });
  });
}

// Vídeos na ordem do próprio YouTube.
// '/search/youtube' é o caminho antigo (apps com a versão anterior ainda em cache).
router.get(['/search', '/search/youtube'], rateLimit({ windowMs: 60_000, max: 30 }), searchRoute(musicService.searchYouTube));

// Mais tocadas no mundo (parada semanal global do YouTube), mostradas na tela inicial.
router.get('/charts/top', rateLimit({ windowMs: 60_000, max: 30 }), wrap(async (req, res) => {
  const chart = await chartsService.getGlobalTop();
  streamService.prefetch(chart.tracks.slice(0, 2).map((t) => t.sourceId));
  prepare.later(chart.tracks);
  // Sem cache no navegador: o servidor já guarda a lista, e uma troca de fonte vale na hora.
  res.set('Cache-Control', 'no-store').json(chart);
}));

// Letra da faixa que está tocando (LRCLIB).
router.get('/lyrics', rateLimit({ windowMs: 60_000, max: 60 }), wrap(async (req, res) => {
  const str = (v, max) => String(v || '').trim().slice(0, max);
  const title = str(req.query.title, 300);
  const artist = str(req.query.artist, 200);
  if (!title || !artist) throw new HttpError(400, 'MISSING_TRACK', 'Informe "title" e "artist".');
  const duration = Number(req.query.duration);
  const lyrics = await lyricsService.getLyrics({
    title,
    artist,
    album: str(req.query.album, 300) || null,
    duration: Number.isFinite(duration) && duration > 0 && duration < 7200 ? duration : null,
    kind: req.query.kind === 'video' ? 'video' : null,
  });
  // "Não encontrada" não fica no navegador: o "Tentar de novo" e a próxima vez vão ao servidor.
  res.set('Cache-Control', lyrics.found ? 'private, max-age=3600' : 'no-store').json(lyrics);
}));

// Tradução da letra (pt-BR). Recebe as linhas que o cliente já tem: { lines: string[] }.
router.post(
  '/lyrics/translation',
  rateLimit({ windowMs: 60_000, max: 20 }),
  express.json({ limit: '64kb' }),
  wrap(async (req, res) => {
    const lines = req.body?.lines;
    if (!Array.isArray(lines) || !lines.length || lines.length > 500 || !lines.every((l) => typeof l === 'string')) {
      throw new HttpError(400, 'INVALID_LINES', 'Envie "lines" (lista de até 500 linhas).');
    }
    const clean = lines.map((l) => l.slice(0, 500));
    if (clean.reduce((n, l) => n + l.length, 0) > 30_000) {
      throw new HttpError(400, 'LYRICS_TOO_LONG', 'Letra muito longa para traduzir.');
    }
    res.set('Cache-Control', 'no-store').json(await translateService.translateLines(clean));
  })
);

// Diário do player no aparelho (pausas e o motivo, erros, quedas de rede, retomadas, demora para
// começar a tocar). Só vai para o log do servidor (`[client]`), para diagnosticar o celular.
const CLIENT_EVENTS = new Set([
  'boot', 'pause', 'error', 'retry', 'resumed', 'gaveup', 'skip', 'stall',
  'offline', 'online', 'hidden', 'visible', 'next', 'prev', 'ended', 'blocked', 'seek', 'prefetch', 'start', 'audio', 'cast',
]);
const logValue = (v) => String(v).replace(/[^\w.:-]/g, '_').slice(0, 40);
// O aparelho reenvia quando a resposta se perde (queda de rede, página fechando): descarta repetidos.
const seenClientEvents = new Set();

router.post(
  '/client-log',
  rateLimit({ windowMs: 60_000, max: 20 }),
  express.json({ limit: '32kb' }),
  (req, res) => {
    const events = req.body?.events;
    if (!Array.isArray(events) || events.length > 100) {
      throw new HttpError(400, 'INVALID_EVENTS', 'Envie "events" (lista de até 100 eventos).');
    }
    const user = req.user.id.slice(0, 8);
    for (const e of events) {
      if (!e || typeof e !== 'object' || !CLIENT_EVENTS.has(e.type)) continue;
      const key = `${req.user.id}:${e.at}:${e.type}`;
      if (seenClientEvents.has(key)) continue;
      seenClientEvents.add(key);
      if (seenClientEvents.size > 5000) seenClientEvents.delete(seenClientEvents.values().next().value);
      const at = Number.isFinite(e.at) && Math.abs(Date.now() - e.at) < 30 * 86_400_000 ? new Date(e.at).toISOString() : '?';
      const fields = Object.entries(e)
        .filter(([k, v]) => k !== 'type' && k !== 'at' && /^[a-z]{1,10}$/i.test(k) && ['string', 'number'].includes(typeof v))
        .slice(0, 10)
        .map(([k, v]) => `${k}=${logValue(v)}`);
      console.log(`[client] u=${user} ${at} ${e.type} ${fields.join(' ')}`);
    }
    res.status(204).end();
  }
);

module.exports = router;
