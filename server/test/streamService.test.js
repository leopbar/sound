const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

// Lidas ao carregar o módulo.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sound-stream-'));
process.env.AUDIO_CACHE_DIR = dir;
delete process.env.AUDIO_CACHE_MB;

const { audioCache } = require('../services/audioCache');
const streamService = require('../services/streamService');

const ID = 'video-00001'; // 11 caracteres, como no YouTube
const SIZE = 8 * 1024 * 1024; // não cabe nos buffers: o envio depende de o cliente ler

const opened = []; // arquivos abertos pelo serviço
let server;
let hold = null; // segura o pedido antes de chegar ao serviço
let served = null; // fim do último pedido

before(async () => {
  console.log = () => {};
  fs.writeFileSync(path.join(dir, `${ID}.webm`), Buffer.alloc(SIZE, 7));
  await audioCache.init();
  const { open } = fs.promises;
  fs.promises.open = async (...args) => {
    const handle = await open(...args);
    opened.push(handle);
    return handle;
  };

  const app = express();
  app.get('/:id', (req, res, next) => {
    served = (async () => {
      await hold?.(res);
      await streamService.streamYouTube(req.params.id, req, res);
    })();
    served.catch(next);
  });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const get = (headers = {}) => http.get({ host: '127.0.0.1', port: server.address().port, path: `/${ID}`, headers });
const allClosed = () => opened.length > 0 && opened.splice(0).every((handle) => handle.fd === -1);

test('serves a range of the copy on disk', async () => {
  const [res] = await once(get({ Range: 'bytes=100-199' }), 'response');
  let bytes = 0;
  for await (const chunk of res) bytes += chunk.length;
  await served;
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-range'], `bytes 100-199/${SIZE}`);
  assert.equal(res.headers['content-type'], 'audio/webm');
  assert.equal(bytes, 100);
  assert.ok(allClosed());
});

test('closes the file when the listener leaves in the middle', async () => {
  const req = get();
  const [res] = await once(req, 'response');
  await once(res, 'readable');
  req.destroy();
  await served;
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(allClosed());
});

test('closes the file when the listener gave up before the song started', async () => {
  const arrived = new Promise((resolve) => {
    hold = async (res) => {
      resolve();
      await once(res, 'close');
    };
  });
  const req = get();
  req.on('error', () => {});
  await arrived;
  req.destroy();
  await served;
  hold = null;
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(allClosed());
});
