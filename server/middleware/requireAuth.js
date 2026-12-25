const { fromNodeHeaders } = require('better-auth/node');
const { auth } = require('../auth');
const config = require('../config');
const { pool } = require('../db');
const { HttpError } = require('../lib/errors');
const { streamPath, readTicket } = require('../lib/castTicket');

/**
 * Exige sessão válida e senha definitiva; expõe req.user e req.session para as rotas seguintes.
 * Quem ainda está com senha temporária só acessa /api/auth/* (para trocá-la).
 */
async function requireAuth(req, res, next) {
  try {
    const result = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!result) throw new HttpError(401, 'UNAUTHORIZED', 'Faça login para continuar.');
    if (result.user.mustChangePassword) {
      throw new HttpError(403, 'PASSWORD_CHANGE_REQUIRED', 'Troque sua senha temporária para continuar.');
    }
    req.user = result.user;
    req.session = result.session;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Áudio: sessão (cookie) ou, para a TV, o bilhete assinado do endereço (`?cast=`, ver
 * lib/castTicket.js). O bilhete só vale com a sessão de quem mandou ainda de pé: sair da conta,
 * "desconectar dispositivos", suspensão ou senha temporária calam a TV já no pedido seguinte.
 */
async function requireAuthOrTicket(req, res, next) {
  if (req.query.cast === undefined) return requireAuth(req, res, next);
  try {
    const sessionId = readTicket(req.query.cast, streamPath(req.originalUrl.slice(config.basePath.length)));
    const { rows } = sessionId
      ? await pool.query(
          `SELECT 1 FROM session s JOIN "user" u ON u.id = s."userId"
            WHERE s.id = $1 AND s."expiresAt" > now() AND u.banned IS NOT TRUE AND u."mustChangePassword" IS NOT TRUE`,
          [sessionId],
        )
      : { rows: [] };
    if (!rows.length) throw new HttpError(401, 'INVALID_TICKET', 'Endereço vencido. Mande a música para a TV de novo.');
    req.tv = true;
    // A TV toca a partir de uma página do Google: outra origem, sem credenciais.
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = { requireAuth, requireAuthOrTicket };
