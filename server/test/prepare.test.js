const { test } = require('node:test');
const assert = require('node:assert/strict');

const track = (id) => ({ streamUrl: `/api/stream/${id}` });
const V = (c) => c.repeat(11);

/** Carrega o prepare.js com o yt-dlp e o disco de mentira. `resolve(id)` imita a resolução. */
function setup(t, { resolve = async () => ({ availableAt: 0 }), spare = () => true, sinceSlowPlay = () => Infinity } = {}) {
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const stored = new Map();
  const asked = [];
  const stub = (file, exports) => {
    const p = require.resolve(file);
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
    t.after(() => delete require.cache[p]);
  };
  stub('../services/audioCache', {
    audioCache: {
      has: (id) => stored.has(id),
      hasSpareRoom: spare,
      store: async (id, source, opts) => stored.set(id, opts.evict) && true,
    },
  });
  stub('../services/streamService', {
    videoIdOf: (x) => /^\/api\/stream\/([\w-]{11})$/.exec(x.streamUrl)?.[1] || null,
    getAudioSource: (id) => asked.push(id) && resolve(id),
    waitUntilAvailable: async () => {},
    sinceSlowPlay,
  });
  const file = require.resolve('../services/prepare');
  delete require.cache[file];
  t.after(() => delete require.cache[file]);
  /** Passa o tempo em passos de 1 s, deixando as promessas andarem. */
  const pass = async (seconds) => {
    for (let i = 0; i < seconds; i++) {
      t.mock.timers.tick(1000);
      for (let j = 0; j < 10; j++) await Promise.resolve();
    }
  };
  return { prepare: require('../services/prepare'), stored, asked, pass };
}

test('urgent songs first and quickly; the rest one at a time, spaced out', async (t) => {
  const { prepare, stored, asked, pass } = setup(t);
  prepare.later([track(V('a')), track(V('b')), { streamUrl: '/api/stream/jamendo/123' }]);
  await pass(10);
  assert.deepEqual(asked, []); // quem acabou de abrir o app vem primeiro
  prepare.soon([track(V('c')), track(V('a'))]);
  await pass(15);
  assert.deepEqual(asked, [V('c'), V('a')]);
  await pass(20);
  assert.equal(asked.length, 2);
  await pass(30);
  assert.deepEqual(asked, [V('c'), V('a'), V('b')]);
  assert.deepEqual([...stored], [[V('c'), true], [V('a'), true], [V('b'), false]]);
});

test('a long queue sent to the TV: the first songs do not wait for the rest', async (t) => {
  const { prepare, asked, pass } = setup(t);
  prepare.soon([track(V('a')), track(V('b'))]);
  prepare.later([track(V('c'))]);
  await pass(5);
  assert.deepEqual(asked, [V('a'), V('b')]);
});

test('waits while someone is waiting for a song', async (t) => {
  let slowPlayAt = 0;
  const { prepare, asked, pass } = setup(t, { sinceSlowPlay: () => Date.now() - slowPlayAt });
  slowPlayAt = Date.now() - 5000;
  prepare.soon([track(V('a'))]);
  await pass(10);
  slowPlayAt = Date.now(); // outro clique no meio da espera: começa de novo
  await pass(19);
  assert.deepEqual(asked, []);
  await pass(2);
  assert.deepEqual(asked, [V('a')]);
});

test('stops for an hour when YouTube pushes back, and does not insist on broken videos', async (t) => {
  const { prepare, asked, pass } = setup(t, {
    resolve: async (id) => {
      if (id === V('a')) throw Object.assign(new Error('bot'), { code: 'BOT_CHECK' });
      return {};
    },
  });
  prepare.soon([track(V('a')), track(V('b'))]);
  await pass(59 * 60);
  assert.deepEqual(asked, [V('a')]);
  prepare.soon([track(V('a'))]);
  await pass(2 * 60);
  assert.deepEqual(asked, [V('a'), V('b')]);
});

test('no free worker: the song goes back to the queue', async (t) => {
  let free = false;
  const { prepare, stored, pass } = setup(t, {
    resolve: async () => {
      if (!free) throw Object.assign(new Error('fila cheia'), { unavailable: true });
      return {};
    },
  });
  prepare.soon([track(V('a'))]);
  await pass(1);
  free = true;
  await pass(5);
  assert.equal(stored.has(V('a')), true);
});

test('without spare room, only what someone asked for', async (t) => {
  const { prepare, asked, pass } = setup(t, { spare: () => false });
  prepare.later([track(V('a'))]);
  prepare.soon([track(V('b'))]);
  await pass(300);
  assert.deepEqual(asked, [V('b')]);
});
