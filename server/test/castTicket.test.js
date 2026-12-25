const { test } = require('node:test');
const assert = require('node:assert/strict');
const { streamPath, createTicket, readTicket } = require('../lib/castTicket');

const PATH = '/api/stream/dQw4w9WgXcQ';
const HOUR = 60 * 60_000;

test('only stream paths, in a single form', () => {
  assert.equal(streamPath(PATH), PATH);
  assert.equal(streamPath(`${PATH}?cast=abc#t=1`), PATH);
  assert.equal(streamPath('/api/stream/archive/disco/lado a.mp3'), '/api/stream/archive/disco/lado%20a.mp3');
  assert.equal(streamPath('/api/stream/archive/disco/lado%20a.mp3'), '/api/stream/archive/disco/lado%20a.mp3');
  for (const bad of ['/api/playlists', '/api/stream/../admin/users', '/api/stream/%2e%2e/admin', '//evil.test/api/stream/x/', 'https://[', '', null]) {
    const path = streamPath(bad);
    assert.ok(path === null || path.startsWith('/api/stream/'), `${bad} -> ${path}`);
  }
  assert.equal(streamPath('/api/stream/../admin/users'), null);
  assert.equal(streamPath('/api/stream/%2e%2e/admin'), null);
});

test('a ticket opens its own path until it expires', () => {
  const now = 1_800_000_000_000;
  const ticket = createTicket(PATH, 'sessao1', now);
  assert.equal(readTicket(ticket, PATH, now), 'sessao1');
  assert.equal(readTicket(ticket, PATH, now + 23 * HOUR), 'sessao1');
  assert.equal(readTicket(ticket, PATH, now + 25 * HOUR), null);
  assert.equal(readTicket(ticket, '/api/stream/jNQXAC9IVRw', now), null);
  assert.equal(readTicket(ticket, null, now), null);
});

test('changing any part of the ticket breaks it', () => {
  const now = Date.now();
  const [expires, session, signature] = createTicket(PATH, 'sessao1', now).split('.');
  const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
  for (const forged of [
    `${Number(expires) + 3600}.${session}.${signature}`,
    `${expires}.sessao2.${signature}`,
    `${expires}.${session}.${flipped}`,
    `${expires}.${session}.`,
    `${expires}.${session}`,
    `${expires}.${session}.${signature}.x`,
    `Infinity.${session}.${signature}`,
    '..',
    '',
    undefined,
    ['a', 'b'],
  ]) {
    assert.equal(readTicket(forged, PATH, now), null, String(forged));
  }
});
