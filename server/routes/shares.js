const express = require('express');
const { pool, transaction } = require('../db');
const { HttpError } = require('../lib/errors');
const prepare = require('../services/prepare');
const { insertPlaylist, cleanTrack } = require('./playlists');

/**
 * Compartilhamento entre usuários: uma playlist inteira ou uma música só. O remetente convida; o
 * destinatário aceita (da playlist, recebe uma CÓPIA, como playlist nova dele; a música, o app toca
 * na hora) ou recusa; o remetente vê a resposta.
 * Cada rota só enxerga convites em que o usuário logado é remetente ou destinatário.
 */
const router = express.Router();
router.use(express.json({ limit: '10kb' }));
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

const MAX_PENDING_PER_SENDER = 100; // de cada tipo

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const shareNotFound = () => new HttpError(404, 'SHARE_NOT_FOUND', 'Convite não encontrado.');

/** "Rock (De João)", cortando o nome da lista para caber nos 60 caracteres. */
function copyName(name, senderName) {
  const suffix = ` (De ${String(senderName || 'outro usuário').trim().slice(0, 30)})`;
  return `${name.slice(0, 60 - suffix.length).trim()}${suffix}`;
}

/** Destinatário pedido em `userId`: outro usuário, não suspenso. */
async function findRecipient(req) {
  const userId = String(req.body?.userId ?? '');
  if (userId === req.user.id) throw new HttpError(400, 'INVALID_RECIPIENT', 'Escolha outro usuário.');
  const { rows: [recipient] } = await pool.query('SELECT id, name FROM "user" WHERE id = $1 AND banned IS NOT TRUE', [userId]);
  if (!recipient) throw new HttpError(404, 'USER_NOT_FOUND', 'Usuário não encontrado.');
  return recipient;
}

/** Convites sem resposta têm limite por remetente (cada um abre uma janela na tela do outro). */
async function checkPendingLimit(table, senderId) {
  const { rows: [{ count }] } = await pool.query(
    `SELECT count(*)::int AS count FROM ${table} WHERE sender_id = $1 AND status = 'pending'`,
    [senderId],
  );
  if (count >= MAX_PENDING_PER_SENDER) {
    throw new HttpError(429, 'TOO_MANY_SHARES', 'Muitos convites aguardando resposta. Espere alguns serem respondidos.');
  }
}

/** Usuários para quem dá para compartilhar: todos menos você e os suspensos. Só o nome. */
router.get('/users', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name FROM "user" WHERE id <> $1 AND banned IS NOT TRUE ORDER BY lower(name), id`,
    [req.user.id],
  );
  res.json({ users: rows });
}));

/** Envia uma playlist: body { playlistId, userId }. */
router.post('/', wrap(async (req, res) => {
  const recipient = await findRecipient(req);
  const { rows: [playlist] } = await pool.query('SELECT id, name FROM playlist WHERE id = $1 AND user_id = $2', [
    String(req.body.playlistId ?? ''),
    req.user.id,
  ]);
  if (!playlist) throw new HttpError(404, 'PLAYLIST_NOT_FOUND', 'Playlist não encontrada.');
  await checkPendingLimit('playlist_share', req.user.id);

  const { rows } = await pool.query(
    `INSERT INTO playlist_share (sender_id, recipient_id, playlist_id, playlist_name)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id`,
    [req.user.id, recipient.id, playlist.id, playlist.name],
  );
  if (!rows.length) {
    throw new HttpError(409, 'SHARE_PENDING', `${recipient.name} ainda não respondeu ao convite desta lista.`);
  }
  res.status(201).json({ id: rows[0].id, recipient });
}));

/**
 * O que o usuário precisa ver: convites recebidos aguardando resposta e respostas
 * (aceito/recusado) aos convites que ele enviou e ainda não viu. As músicas vêm em listas à parte:
 * um app aberto numa versão antiga ignora o que não conhece.
 */
router.get('/inbox', wrap(async (req, res) => {
  const [incoming, outcomes, incomingTracks, trackOutcomes] = await Promise.all([
    pool.query(
      `SELECT s.id, s.playlist_name, s.created_at, u.name AS sender_name, jsonb_array_length(p.tracks) AS track_count
         FROM playlist_share s
         JOIN "user" u ON u.id = s.sender_id
         JOIN playlist p ON p.id = s.playlist_id
        WHERE s.recipient_id = $1 AND s.status = 'pending'
        ORDER BY s.created_at, s.id`,
      [req.user.id],
    ),
    pool.query(
      `SELECT s.id, s.playlist_name, s.status, s.responded_at, u.name AS recipient_name
         FROM playlist_share s
         JOIN "user" u ON u.id = s.recipient_id
        WHERE s.sender_id = $1 AND s.status <> 'pending' AND NOT s.sender_seen
        ORDER BY s.responded_at, s.id`,
      [req.user.id],
    ),
    pool.query(
      `SELECT s.id, s.sender_id AS "senderId", u.name AS "senderName", s.track
         FROM track_share s
         JOIN "user" u ON u.id = s.sender_id
        WHERE s.recipient_id = $1 AND s.status = 'pending'
        ORDER BY s.created_at, s.id
        LIMIT 100`,
      [req.user.id],
    ),
    pool.query(
      `SELECT s.id, s.recipient_id AS "recipientId", u.name AS "recipientName", s.status, s.track->>'title' AS title
         FROM track_share s
         JOIN "user" u ON u.id = s.recipient_id
        WHERE s.sender_id = $1 AND s.status <> 'pending'
        ORDER BY s.responded_at, s.created_at, s.id
        LIMIT 100`,
      [req.user.id],
    ),
  ]);
  res.json({
    incoming: incoming.rows.map((r) => ({
      id: r.id,
      playlistName: r.playlist_name,
      senderName: r.sender_name,
      trackCount: r.track_count,
      createdAt: r.created_at,
    })),
    outcomes: outcomes.rows.map((r) => ({
      id: r.id,
      playlistName: r.playlist_name,
      recipientName: r.recipient_name,
      status: r.status,
      respondedAt: r.responded_at,
    })),
    incomingTracks: incomingTracks.rows,
    trackOutcomes: trackOutcomes.rows,
  });
}));

/* As rotas de música vêm antes das de playlist: "/tracks/seen" também casaria com "/:id/seen". */

/** Envia uma música: body { track, userId }. */
router.post('/tracks', wrap(async (req, res) => {
  const track = cleanTrack(req.body?.track);
  const recipient = await findRecipient(req);
  await checkPendingLimit('track_share', req.user.id);
  const { rows } = await pool.query(
    'INSERT INTO track_share (sender_id, recipient_id, track) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id',
    [req.user.id, recipient.id, JSON.stringify(track)],
  );
  if (!rows.length) {
    throw new HttpError(409, 'SHARE_PENDING', `${recipient.name} ainda não respondeu ao envio desta música.`);
  }
  res.status(201).json({ id: rows[0].id, recipient });
  prepare.soon([track]); // quem recebe toca sem esperar pelo YouTube
}));

/** Ids do corpo { ids }: as músicas aparecem agrupadas por pessoa e são respondidas juntas. */
function cleanIds(body) {
  const ids = Array.isArray(body?.ids) ? body.ids.filter((id) => typeof id === 'string').slice(0, 100) : [];
  if (!ids.length) throw new HttpError(400, 'INVALID_IDS', 'Envie "ids" (lista de até 100 convites).');
  return ids;
}

/** Responde às músicas recebidas: body { ids, accept }. */
router.post('/tracks/respond', wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    `UPDATE track_share SET status = $3, responded_at = now()
      WHERE id = ANY($1::text[]) AND recipient_id = $2 AND status = 'pending'`,
    [cleanIds(req.body), req.user.id, req.body.accept === true ? 'accepted' : 'declined'],
  );
  if (!rowCount) throw shareNotFound();
  res.status(204).end();
}));

/** O remetente viu as respostas: body { ids }. */
router.post('/tracks/seen', wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    `DELETE FROM track_share WHERE id = ANY($1::text[]) AND sender_id = $2 AND status <> 'pending'`,
    [cleanIds(req.body), req.user.id],
  );
  if (!rowCount) throw shareNotFound();
  res.status(204).end();
}));

/** Aceita: copia as faixas atuais da playlist do remetente para uma playlist nova do destinatário. */
router.post('/:id/accept', wrap(async (req, res) => {
  const playlist = await transaction(async (db) => {
    const { rows: [share] } = await db.query(
      `SELECT s.id, s.playlist_id, p.name, p.tracks, u.name AS sender_name
         FROM playlist_share s
         JOIN "user" u ON u.id = s.sender_id
         LEFT JOIN playlist p ON p.id = s.playlist_id
        WHERE s.id = $1 AND s.recipient_id = $2 AND s.status = 'pending'
        FOR UPDATE OF s`,
      [req.params.id, req.user.id],
    );
    if (!share) throw shareNotFound();
    if (!share.playlist_id) {
      await db.query('DELETE FROM playlist_share WHERE id = $1', [share.id]);
      throw new HttpError(410, 'PLAYLIST_GONE', 'Essa lista não existe mais.');
    }
    const created = await insertPlaylist(db, req.user.id, copyName(share.name, share.sender_name), share.tracks);
    await db.query(`UPDATE playlist_share SET status = 'accepted', responded_at = now() WHERE id = $1`, [share.id]);
    return created;
  });
  res.json({ playlist });
}));

router.post('/:id/decline', wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    `UPDATE playlist_share SET status = 'declined', responded_at = now()
      WHERE id = $1 AND recipient_id = $2 AND status = 'pending'`,
    [req.params.id, req.user.id],
  );
  if (!rowCount) throw shareNotFound();
  res.status(204).end();
}));

/** O remetente viu a resposta: some da caixa dele. */
router.post('/:id/seen', wrap(async (req, res) => {
  const { rowCount } = await pool.query(
    `UPDATE playlist_share SET sender_seen = true WHERE id = $1 AND sender_id = $2 AND status <> 'pending'`,
    [req.params.id, req.user.id],
  );
  if (!rowCount) throw shareNotFound();
  res.status(204).end();
}));

module.exports = router;
