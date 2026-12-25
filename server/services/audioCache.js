/**
 * Cópias das músicas no disco do servidor.
 *
 * Tocar um vídeo do YouTube custa uns 8 s na primeira vez (resolver o endereço e esperar o tempo do
 * anúncio que o YouTube mostraria), e o endereço só vale por algumas horas: a mesma música pagava
 * tudo de novo no dia seguinte (em 4 semanas de log, 348 resoluções para ~80 músicas). Aqui o
 * arquivo inteiro fica guardado (~4 MB cada) e, da segunda vez em diante, nada depende do YouTube.
 *
 *  - pasta AUDIO_CACHE_DIR (volume `audio`), limite AUDIO_CACHE_MB (padrão 4096; 0 desliga);
 *  - passou do limite, saem as que não tocam há mais tempo (a data do arquivo é a do último uso);
 *  - nunca deixa o disco com menos de MIN_FREE_BYTES livres (o servidor pode ter outros sistemas);
 *  - é só cache: a pasta pode ser apagada, e nenhuma falha daqui impede a música de tocar.
 */
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const axios = require('axios');

const fsp = fs.promises;
const MB = 1024 * 1024;

const MIN_FREE_BYTES = 2048 * MB;
const MAX_FILE_BYTES = 64 * MB; // a busca só traz vídeos de até 20 min (~25 MB)
const CHUNK_BYTES = 10 * MB; // o YouTube limita a velocidade de pedidos maiores que isso
const MAX_DOWNLOADS = 2;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const TOUCH_EVERY_MS = 60 * 60_000;
const SPARE = 0.8; // a preparação em segundo plano só usa até aqui; a folga é de quem toca de fato

const EXT = { 'audio/webm': 'webm', 'audio/mp4': 'm4a' };
const MIME = { webm: 'audio/webm', m4a: 'audio/mp4' };
const FILE_NAME = /^([\w-]{11})\.(webm|m4a)$/;

const toMB = (bytes) => (bytes / MB).toFixed(1);

function createAudioCache({ dir, maxBytes, minFreeBytes = MIN_FREE_BYTES }) {
  const files = new Map(); // videoId → { path, size, mime, usedAt, touchedAt }
  const inflight = new Map(); // videoId → download em andamento
  const waiting = []; // downloads esperando a vez
  let downloading = 0;
  let total = 0;
  let ready = false;

  /** Lê o que já está na pasta e apaga downloads interrompidos. Pasta não gravável = desligado. */
  async function init() {
    if (!(maxBytes > 0)) {
      console.log('[audio] cópias no disco desligadas (AUDIO_CACHE_MB=0).');
      return;
    }
    try {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.access(dir, fs.constants.W_OK);
      for (const name of await fsp.readdir(dir)) {
        const full = path.join(dir, name);
        const [, id, ext] = FILE_NAME.exec(name) || [];
        if (!id) {
          if (name.endsWith('.part')) await fsp.rm(full, { force: true });
          continue;
        }
        const { size, mtimeMs } = await fsp.stat(full);
        if (files.has(id)) forget(id); // dois formatos da mesma música: vale um só
        files.set(id, { path: full, size, mime: MIME[ext], usedAt: mtimeMs, touchedAt: mtimeMs });
        total += size;
      }
      ready = true;
      makeRoom(0); // o limite pode ter diminuído
      console.log(`[audio] ${files.size} músicas no disco (${toMB(total)} de ${toMB(maxBytes)} MB).`);
    } catch (err) {
      console.warn(`[audio] cópias no disco desligadas: ${err.message}`);
    }
  }

  const has = (id) => files.has(id);

  /** Ligado e com espaço sobrando para guardar músicas que ninguém pediu ainda. */
  const hasSpareRoom = () => ready && total < maxBytes * SPARE;

  /** { size, mime } da cópia, sem contar como uso; null se não houver. */
  function info(id) {
    const f = files.get(id);
    return f ? { size: f.size, mime: f.mime } : null;
  }

  /** Abre a cópia para tocar: { handle, size, mime }, ou null (não tem, ou sumiu do disco). */
  async function open(id) {
    const f = files.get(id);
    if (!f) return null;
    let handle;
    try {
      handle = await fsp.open(f.path);
      const { size } = await handle.stat();
      if (size !== f.size) throw new Error('tamanho diferente do esperado');
    } catch (err) {
      await handle?.close().catch(() => {});
      console.warn(`[audio] cópia de ${id} descartada: ${err.message}`);
      forget(id);
      return null;
    }
    const now = Date.now();
    f.usedAt = now;
    if (now - f.touchedAt > TOUCH_EVERY_MS) {
      f.touchedAt = now;
      handle.utimes(new Date(now), new Date(now)).catch(() => {}); // o último uso sobrevive a um reinício
    }
    return { handle, size: f.size, mime: f.mime };
  }

  /** Tira do índice e do disco (quem está tocando o arquivo aberto continua até o fim). */
  function forget(id) {
    const f = files.get(id);
    if (!f) return;
    files.delete(id);
    total -= f.size;
    fsp.rm(f.path, { force: true }).catch(() => {});
  }

  /** Apaga as que não tocam há mais tempo até caberem `bytes`. */
  function makeRoom(bytes) {
    if (total + bytes <= maxBytes) return;
    const oldest = [...files].sort(([, a], [, b]) => a.usedAt - b.usedAt);
    let removed = 0;
    for (const [id] of oldest) {
      if (total + bytes <= maxBytes) break;
      forget(id);
      removed++;
    }
    if (removed) console.log(`[audio] limite de ${toMB(maxBytes)} MB: ${removed} música(s) antiga(s) apagada(s).`);
  }

  async function diskHasSpace(bytes) {
    const { bavail, bsize } = await fsp.statfs(dir);
    return bavail * bsize - bytes >= minFreeBytes;
  }

  /**
   * Baixa e guarda a música inteira. `source`: o que o streamService resolveu ({ url, headers, size,
   * mime }). `evict: false` (pré-carga em segundo plano): só usa espaço sobrando, sem apagar outras.
   * Devolve true se a cópia existe no fim; nunca rejeita.
   */
  function store(id, source, { evict = true } = {}) {
    if (!ready || files.has(id)) return Promise.resolve(files.has(id));
    if (!inflight.has(id)) {
      const job = download(id, source, evict)
        .catch((err) => {
          console.warn(`[audio] não deu para guardar ${id}: ${err.message}`);
          return false;
        })
        .finally(() => inflight.delete(id));
      inflight.set(id, job);
    }
    return inflight.get(id);
  }

  async function download(id, { url, headers, size, mime }, evict) {
    const ext = EXT[mime];
    if (!ext || !size || size > Math.min(MAX_FILE_BYTES, maxBytes)) return false;
    if (downloading >= MAX_DOWNLOADS) await new Promise((next) => waiting.push(next));
    downloading++;
    const file = path.join(dir, `${id}.${ext}`);
    const part = `${file}.part`;
    try {
      if (!evict && total + size > maxBytes * SPARE) return false;
      if (!(await diskHasSpace(size))) throw new Error('pouco espaço livre no disco');
      const started = Date.now();
      const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
      for (let start = 0; start < size; start += CHUNK_BYTES) {
        const end = Math.min(start + CHUNK_BYTES, size) - 1;
        const res = await axios.get(url, {
          responseType: 'stream',
          timeout: 15_000,
          signal,
          headers: { ...headers, Range: `bytes=${start}-${end}` },
        });
        await pipeline(res.data, fs.createWriteStream(part, { flags: start ? 'a' : 'w' }), { signal });
      }
      const saved = (await fsp.stat(part)).size;
      if (saved !== size) throw new Error(`download incompleto (${saved} de ${size} bytes)`);
      makeRoom(size);
      await fsp.rename(part, file);
      const now = Date.now();
      files.set(id, { path: file, size, mime, usedAt: now, touchedAt: now });
      total += size;
      console.log(`[audio] ${id} guardada: ${toMB(size)} MB em ${((now - started) / 1000).toFixed(1)} s (${files.size} músicas, ${toMB(total)} MB)`);
      return true;
    } catch (err) {
      await fsp.rm(part, { force: true }).catch(() => {});
      throw err;
    } finally {
      downloading--;
      waiting.shift()?.();
    }
  }

  return { init, has, hasSpareRoom, info, open, store, forget };
}

const mbEnv = Number(process.env.AUDIO_CACHE_MB);
const audioCache = createAudioCache({
  dir: process.env.AUDIO_CACHE_DIR || '/data/audio',
  maxBytes: (process.env.AUDIO_CACHE_MB && Number.isFinite(mbEnv) ? mbEnv : 4096) * MB,
});

module.exports = { audioCache, createAudioCache };
