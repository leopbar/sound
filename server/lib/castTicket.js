const crypto = require('crypto');
const config = require('../config');

/**
 * Endereço assinado para a TV (Google Cast) buscar o áudio: ela não tem o cookie da sessão.
 *
 * O bilhete vai em `?cast=<validade>.<sessão>.<assinatura>` e vale para UM caminho de stream, por
 * TTL_MS, e só enquanto a sessão de quem mandou existir (conferida no banco a cada pedido, em
 * middleware/requireAuth.js). O id da sessão não dá acesso à conta: o login usa o token, que é
 * outro valor e não sai do cookie.
 */
const TTL_MS = 24 * 60 * 60_000;
const KEY = Buffer.from(crypto.hkdfSync('sha256', config.auth.secret, Buffer.alloc(0), 'sound:cast-ticket:v1', 32));

/** Caminho de stream em forma única (codificação de URL, `..`), ou null se não for um. */
function streamPath(value) {
  let path;
  try {
    path = new URL(String(value), 'http://localhost').pathname;
  } catch {
    return null;
  }
  return path.startsWith('/api/stream/') ? path : null;
}

const sign = (path, expires, sessionId) =>
  crypto.createHmac('sha256', KEY).update(`${path}\n${expires}\n${sessionId}`).digest();

/** `path`: resultado de streamPath(). */
function createTicket(path, sessionId, now = Date.now()) {
  const expires = Math.floor((now + TTL_MS) / 1000);
  return `${expires}.${sessionId}.${sign(path, expires, sessionId).toString('base64url')}`;
}

/** Id da sessão de quem mandou para a TV, ou null (assinatura errada, vencido, outro caminho). */
function readTicket(ticket, path, now = Date.now()) {
  const [expires, sessionId, signature, ...rest] = String(ticket).split('.');
  if (!path || !signature || rest.length || !(Number(expires) * 1000 > now)) return null;
  const given = Buffer.from(signature, 'base64url');
  const good = sign(path, expires, sessionId);
  return given.length === good.length && crypto.timingSafeEqual(given, good) ? sessionId : null;
}

module.exports = { streamPath, createTicket, readTicket };
