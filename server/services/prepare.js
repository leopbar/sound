/**
 * Prepara músicas em segundo plano: resolve e guarda no disco (audioCache.js) o que tem boa chance
 * de tocar, para o clique não esperar pelo YouTube.
 *
 *  - soon(ids):  alguém acabou de pedir (música enviada a outra pessoa, adicionada a uma playlist,
 *                fila mandada para a TV);
 *  - later(ids): as playlists de quem abriu o app e as mais tocadas do dia.
 *
 * Uma música por vez e com intervalo: não disputa a CPU com quem está ouvindo nem faz rajada de
 * pedidos ao YouTube. Se ele reclamar (anti-bot, excesso de pedidos), para por um bom tempo.
 */
const { audioCache } = require('./audioCache');
const streamService = require('./streamService');

const GAP_SOON_MS = 2000;
const GAP_LATER_MS = 45_000;
const QUIET_MS = 20_000; // alguém esperando uma música que não estava no disco (ou abrindo o app)
const PUSHBACK_PAUSE_MS = 60 * 60_000;
const RETRY_AFTER_MS = 6 * 60 * 60_000; // vídeo que falhou (privado, bloqueado, rede...)
const MAX_QUEUED = 2000;

const PUSHBACK = new Set(['BOT_CHECK', 'UPSTREAM_RATE_LIMITED']);

const queues = { soon: new Set(), later: new Set() };
const failedAt = new Map(); // videoId → quando falhou
let timer = null;
let running = false;
let lastEndAt = 0; // fim da última preparação
let laterAskedAt = 0; // último pedido de `later` (alguém abriu o app: primeiro o que ele fizer)
let pausedUntil = 0; // o YouTube recusou pedidos

function markFailed(id) {
  if (failedAt.size >= MAX_QUEUED) failedAt.delete(failedAt.keys().next().value);
  failedAt.set(id, Date.now());
}

function enqueue(queue, ids) {
  const now = Date.now();
  for (const id of ids) {
    if (audioCache.has(id) || now - (failedAt.get(id) || 0) < RETRY_AFTER_MS) continue;
    if (queue.size >= MAX_QUEUED) break;
    queue.add(id);
  }
  schedule();
}

/** (Re)agenda a próxima música conforme o que há na fila. */
function schedule() {
  clearTimeout(timer);
  if (running || !(queues.soon.size || queues.later.size)) return;
  const now = Date.now();
  const at = queues.soon.size
    ? lastEndAt + GAP_SOON_MS
    : Math.max(lastEndAt + GAP_LATER_MS, laterAskedAt + QUIET_MS);
  const quietAt = now - streamService.sinceSlowPlay() + QUIET_MS;
  timer = setTimeout(run, Math.max(at, quietAt, pausedUntil) - now);
  timer.unref();
}

/** Tira a próxima da fila: { id, queue }, ou null se não há o que preparar. */
function take() {
  if (!audioCache.hasSpareRoom()) queues.later.clear();
  for (const queue of [queues.soon, queues.later]) {
    for (const id of queue) {
      queue.delete(id);
      if (!audioCache.has(id)) return { id, queue };
    }
  }
  return null;
}

async function run() {
  if (streamService.sinceSlowPlay() < QUIET_MS) return schedule();
  const next = take();
  if (!next) return;
  const { id, queue } = next;
  running = true;
  try {
    const source = await streamService.getAudioSource(id, 'low');
    await streamService.waitUntilAvailable(source);
    // As de "later" só ocupam espaço sobrando: não tiram do disco o que alguém já tocou.
    if (!(await audioCache.store(id, source, { evict: queue === queues.soon }))) markFailed(id);
  } catch (err) {
    if (err.unavailable) queue.add(id); // sem processo livre agora: volta para o fim da fila
    else markFailed(id);
    if (PUSHBACK.has(err.code)) {
      pausedUntil = Date.now() + PUSHBACK_PAUSE_MS;
      console.warn(`[prepare] o YouTube recusou (${err.code}); próxima tentativa em ${PUSHBACK_PAUSE_MS / 60_000} min.`);
    }
  } finally {
    running = false;
    lastEndAt = Date.now();
    schedule();
  }
}

const videoIds = (tracks) => tracks.map(streamService.videoIdOf).filter(Boolean);

function soon(tracks) {
  enqueue(queues.soon, videoIds(tracks));
}

function later(tracks) {
  laterAskedAt = Date.now();
  enqueue(queues.later, videoIds(tracks));
}

module.exports = { soon, later };
