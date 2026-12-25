const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createAudioCache } = require('../services/audioCache');

const MB = 1024 * 1024;
const id = (n) => `video-${String(n).padStart(5, '0')}`; // 11 caracteres, como no YouTube

/** Origem falsa: entrega `size` bytes com Range, como o googlevideo. */
async function origin(t, { size, reply } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.headers.range);
    if (reply) return reply(req, res);
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(req.headers.range).map(Number);
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}` });
    return res.end(Buffer.alloc(end - start + 1, start ? 2 : 1));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { requests, source: (over) => ({ url: `http://127.0.0.1:${server.address().port}/`, headers: {}, size, mime: 'audio/webm', ...over }) };
}

async function setup(t, { maxBytes = 100 * MB, minFreeBytes = 0, before } = {}) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sound-audio-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  before?.(dir);
  const cache = createAudioCache({ dir, maxBytes, minFreeBytes });
  await cache.init();
  return { cache, dir };
}

const list = (dir) => fs.readdirSync(dir).sort();

test('stores the whole file in chunks and opens it again', async (t) => {
  const size = 25 * MB;
  const { cache, dir } = await setup(t);
  const { source, requests } = await origin(t, { size });
  assert.equal(await cache.open(id(1)), null);
  // Dois pedidos ao mesmo tempo: um download só.
  assert.deepEqual(await Promise.all([cache.store(id(1), source()), cache.store(id(1), source())]), [true, true]);
  assert.deepEqual(requests, [`bytes=0-${10 * MB - 1}`, `bytes=${10 * MB}-${20 * MB - 1}`, `bytes=${20 * MB}-${size - 1}`]);
  assert.deepEqual(list(dir), [`${id(1)}.webm`]);

  const { handle, ...meta } = await cache.open(id(1));
  assert.deepEqual(meta, { size, mime: 'audio/webm' });
  const { buffer } = await handle.read(Buffer.alloc(2), 0, 2, 10 * MB - 1);
  assert.deepEqual([...buffer], [1, 2]); // emenda dos pedaços no lugar certo
  await handle.close();
});

test('a failed or truncated download leaves nothing behind', async (t) => {
  const { cache, dir } = await setup(t);
  const denied = await origin(t, { size: 1000, reply: (req, res) => res.writeHead(403).end() });
  assert.equal(await cache.store(id(1), denied.source()), false);
  const short = await origin(t, { size: 1000, reply: (req, res) => res.writeHead(206).end('metade') });
  assert.equal(await cache.store(id(2), short.source()), false);
  assert.equal(await cache.store(id(3), short.source({ mime: 'audio/mp3' })), false);
  assert.equal(await cache.store(id(4), short.source({ size: 0 })), false);
  assert.deepEqual(list(dir), []);
  assert.equal(cache.has(id(1)), false);
});

test('over the limit, drops the least recently played first', async (t) => {
  const size = 3 * MB;
  const { cache, dir } = await setup(t, { maxBytes: 10 * MB });
  const { source } = await origin(t, { size });
  for (const n of [1, 2, 3]) {
    await cache.store(id(n), source());
    await new Promise((r) => setTimeout(r, 5));
  }
  await (await cache.open(id(1))).handle.close(); // a mais antiga tocou de novo: agora a 2 é a da vez
  await cache.store(id(4), source());
  await new Promise((r) => setTimeout(r, 50)); // a exclusão do arquivo é em segundo plano
  assert.deepEqual([1, 2, 3, 4].map((n) => cache.has(id(n))), [true, false, true, true]);
  assert.deepEqual(list(dir), [1, 3, 4].map((n) => `${id(n)}.webm`));
});

test('background copies only use spare room', async (t) => {
  const { cache } = await setup(t, { maxBytes: 10 * MB });
  const { source } = await origin(t, { size: 3 * MB });
  await cache.store(id(1), source());
  await cache.store(id(2), source());
  assert.equal(cache.hasSpareRoom(), true);
  assert.equal(await cache.store(id(3), source(), { evict: false }), false); // passaria de 80%
  assert.equal(await cache.store(id(3), source()), true);
  assert.equal(cache.hasSpareRoom(), false);
  assert.equal(cache.has(id(1)), true);
});

test('restart: keeps the files and their order, removes interrupted downloads', async (t) => {
  const { cache, dir } = await setup(t, {
    maxBytes: 250,
    before(d) {
      fs.writeFileSync(path.join(d, `${id(1)}.webm`), Buffer.alloc(100));
      fs.writeFileSync(path.join(d, `${id(2)}.m4a`), Buffer.alloc(100));
      fs.writeFileSync(path.join(d, `${id(3)}.webm`), Buffer.alloc(100));
      fs.writeFileSync(path.join(d, `${id(4)}.webm.part`), 'x');
      fs.utimesSync(path.join(d, `${id(2)}.m4a`), new Date(1000), new Date(1000)); // a que não toca há mais tempo
    },
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(list(dir), [`${id(1)}.webm`, `${id(3)}.webm`]);
  assert.deepEqual(cache.info(id(1)), { size: 100, mime: 'audio/webm' });
  assert.equal(cache.info(id(2)), null);
});

test('a file that vanished or changed on disk is not served', async (t) => {
  const { cache, dir } = await setup(t);
  const { source } = await origin(t, { size: 1000 });
  await cache.store(id(1), source());
  await cache.store(id(2), source());
  fs.rmSync(path.join(dir, `${id(1)}.webm`));
  fs.truncateSync(path.join(dir, `${id(2)}.webm`), 10);
  assert.equal(await cache.open(id(1)), null);
  assert.equal(await cache.open(id(2)), null);
  assert.equal(cache.has(id(1)) || cache.has(id(2)), false);
});

test('off (limit 0), or without free disk space: never stores', async (t) => {
  const { source } = await origin(t, { size: 1000 });
  const off = await setup(t, { maxBytes: 0 });
  assert.equal(await off.cache.store(id(1), source()), false);
  assert.equal(off.cache.hasSpareRoom(), false);
  const full = await setup(t, { minFreeBytes: Number.MAX_SAFE_INTEGER });
  assert.equal(await full.cache.store(id(1), source()), false);
  assert.deepEqual(list(full.dir), []);
});
