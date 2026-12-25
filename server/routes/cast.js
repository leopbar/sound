const https = require('https');
const express = require('express');
const axios = require('axios');
const { HttpError } = require('../lib/errors');
const { remember } = require('../lib/cache');
const { rateLimit } = require('../middleware/throttle');
const { streamPath, createTicket } = require('../lib/castTicket');
const streamService = require('../services/streamService');
const prepare = require('../services/prepare');

/** Envio para a TV (Google Cast): endereços que ela consegue abrir sem o login. */
const router = express.Router();
router.use(express.json({ limit: '128kb' }));

const MAX_TRACKS = 100;
const READY_FIRST = 8; // as próximas da fila ficam prontas já; o resto, aos poucos
const COVER_TTL_S = 7 * 24 * 60 * 60;
const COVER_WAIT_MS = 700; // a música não espera pela capa: passou disso, vai a pequena
// Uma fila comprida pede dezenas de capas de uma vez: poucas conexões, reaproveitadas.
const coverAgent = new https.Agent({ keepAlive: true, maxSockets: 6 });

/** Formato do áudio, para a TV: o real se já for conhecido; senão, o que o YouTube costuma dar. */
function contentType(path, videoId) {
  if (videoId) return streamService.mimeOf(videoId) || 'audio/webm';
  const ext = /\.(\w+)$/.exec(path)?.[1]?.toLowerCase();
  return { ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', wav: 'audio/wav' }[ext] || 'audio/mpeg';
}

/** Capa grande do vídeo (a TV é grande; a do app tem 320 px), ou null se ele não tiver. */
function bigCover(videoId) {
  return remember(`cover:${videoId}`, COVER_TTL_S, async () => {
    const url = `https://i.ytimg.com/vi/${videoId}/hq720.jpg`;
    // `signal` e não `timeout`: o do axios não conta o tempo de conexão.
    const { status } = await axios.head(url, { httpsAgent: coverAgent, signal: AbortSignal.timeout(5000), validateStatus: () => true });
    return { url: status === 200 ? url : null };
  }).then((cover) => cover.url, () => null);
}

/**
 * Body { paths }: os `streamUrl` das faixas, a partir da que vai tocar. Devolve `tracks` na mesma
 * ordem: { path, ticket, contentType, cover }.
 */
router.post('/tickets', rateLimit({ windowMs: 60_000, max: 60 }), async (req, res, next) => {
  try {
    const { paths } = req.body || {};
    if (!Array.isArray(paths) || !paths.length || paths.length > MAX_TRACKS || !paths.every((p) => typeof p === 'string' && p.length <= 1000)) {
      throw new HttpError(400, 'INVALID_PATHS', `Envie "paths" (lista de até ${MAX_TRACKS} faixas).`);
    }
    const coverDeadline = new Promise((resolve) => setTimeout(resolve, COVER_WAIT_MS, null));
    const tracks = await Promise.all(paths.map(async (given) => {
      const path = streamPath(given);
      if (!path) throw new HttpError(400, 'INVALID_PATHS', 'Faixa inválida.');
      const videoId = streamService.videoIdOf({ streamUrl: path });
      return {
        path,
        ticket: createTicket(path, req.session.id),
        contentType: contentType(path, videoId),
        cover: videoId && (await Promise.race([bigCover(videoId), coverDeadline])),
      };
    }));
    res.set('Cache-Control', 'private, no-store').json({ tracks });

    const queue = tracks.map((t) => ({ streamUrl: t.path }));
    prepare.soon(queue.slice(0, READY_FIRST));
    prepare.later(queue.slice(READY_FIRST));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
