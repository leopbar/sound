import { authClient } from './authClient';
import { API_BASE as BASE } from './base';

/** Sessão expirou/foi revogada em outro dispositivo: o useSession refaz a consulta e volta ao login. */
function checkAuth(res) {
  if (res.status === 401 || res.status === 403) authClient.$store.notify('$sessionSignal');
}

async function request(path, { method = 'GET', body, signal } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    signal,
    credentials: 'include',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  checkAuth(res);
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || `Erro ${res.status}`), { status: res.status, code: data.error });
  return data;
}

async function getResults(path, query, signal) {
  const body = await request(`${path}?q=${encodeURIComponent(query)}`, { signal });
  return body.results || [];
}

/** Busca: vídeos do YouTube, na ordem do próprio YouTube. */
export const searchVideos = (query, { signal } = {}) => getResults('/api/search', query, signal);

/** Mais tocadas no mundo (Top 50 - Global do Spotify, com vídeo do YouTube): { updatedAt, tracks }. */
export const getTopChart = ({ signal } = {}) => request('/api/charts/top', { signal });

/** Letra (LRCLIB) da faixa: { found, instrumental, synced: [{ time, text }] | null, plain }. */
export function getLyrics(track, { signal } = {}) {
  const params = new URLSearchParams({ title: track.title || '', artist: track.artist || '' });
  if (track.album) params.set('album', track.album);
  if (track.duration) params.set('duration', String(Math.round(track.duration)));
  if (track.kind === 'video') params.set('kind', 'video');
  return request(`/api/lyrics?${params}`, { signal });
}

/** Tradução (pt-BR) das linhas da letra: { lang, same, translations: string[] }. */
export function translateLyrics(lines, { signal } = {}) {
  return request('/api/lyrics/translation', { method: 'POST', body: { lines }, signal });
}

/* ---------------------------- playlists ---------------------------- */

const pl = (id) => `/api/playlists/${encodeURIComponent(id)}`;

export const playlistsApi = {
  list: () => request('/api/playlists').then((r) => r.playlists),
  create: (name, track) => request('/api/playlists', { method: 'POST', body: { name, track } }),
  import: (playlists) => request('/api/playlists/import', { method: 'POST', body: { playlists } }).then((r) => r.playlists),
  rename: (id, name) => request(pl(id), { method: 'PATCH', body: { name } }),
  remove: (id) => request(pl(id), { method: 'DELETE' }),
  addTrack: (id, track) => request(`${pl(id)}/tracks`, { method: 'POST', body: { track } }),
  removeTrack: (id, trackId) => request(`${pl(id)}/tracks/${encodeURIComponent(trackId)}`, { method: 'DELETE' }),
  reorder: (id, ids) => request(`${pl(id)}/order`, { method: 'PUT', body: { ids } }),
  shuffle: (id) => request(`${pl(id)}/shuffle`, { method: 'POST', body: {} }),
  restoreOrder: (id) => request(`${pl(id)}/restore-order`, { method: 'POST', body: {} }),
};

/** Compartilhamento entre usuários: playlists (quem aceita recebe uma cópia) e músicas avulsas. */
const share = (id) => `/api/shares/${encodeURIComponent(id)}`;

export const sharesApi = {
  users: () => request('/api/shares/users').then((r) => r.users),
  send: (playlistId, userId) => request('/api/shares', { method: 'POST', body: { playlistId, userId } }),
  inbox: () => request('/api/shares/inbox'),
  accept: (id) => request(`${share(id)}/accept`, { method: 'POST', body: {} }).then((r) => r.playlist),
  decline: (id) => request(`${share(id)}/decline`, { method: 'POST', body: {} }),
  seen: (id) => request(`${share(id)}/seen`, { method: 'POST', body: {} }),
  sendTrack: (track, userId) => request('/api/shares/tracks', { method: 'POST', body: { track, userId } }),
  respondTracks: (ids, accept) => request('/api/shares/tracks/respond', { method: 'POST', body: { ids, accept } }),
  seenTracks: (ids) => request('/api/shares/tracks/seen', { method: 'POST', body: { ids } }),
};

/** Envio para a TV: { ticket, contentType, cover } de cada faixa, na mesma ordem (a TV não tem o login). */
export const castApi = {
  tickets: (tracks) =>
    request('/api/cast/tickets', {
      method: 'POST',
      body: { paths: tracks.map((t) => t.streamUrl) },
      signal: AbortSignal.timeout(15_000),
    }).then((r) => r.tracks),
};

/** Admin: cadastro de usuários e senhas temporárias (troca obrigatória no próximo login). */
const adminUser = (id) => `/api/admin/users/${encodeURIComponent(id)}`;

export const adminApi = {
  createUser: ({ name, email, role }) => request('/api/admin/users', { method: 'POST', body: { name, email, role } }),
  getTempPassword: (userId) => request(`${adminUser(userId)}/temp-password`),
  resetTempPassword: (userId) => request(`${adminUser(userId)}/temp-password`, { method: 'POST', body: {} }),
};

export function streamUrl(track) {
  return `${BASE}${track.streamUrl}`;
}

/**
 * O <audio> não diz por que falhou. Sondamos a rota para separar "sem rede / instável" (a faixa
 * está boa: tentar de novo e retomar) de "faixa com defeito" (o backend explica num JSON 502).
 * Devolve { kind: 'ok' | 'network' | 'auth' | 'failed', message? }.
 */
export async function probeStream(track) {
  let res;
  try {
    res = await fetch(streamUrl(track), {
      headers: { Range: 'bytes=0-1' },
      credentials: 'include',
      signal: AbortSignal.timeout(45_000), // o servidor pode levar ~20 s para resolver um vídeo novo
    });
  } catch {
    return { kind: 'network' };
  }
  checkAuth(res);
  if (res.ok) {
    res.body?.cancel();
    return { kind: 'ok' };
  }
  if (res.status === 401 || res.status === 403) return { kind: 'auth' };
  const body = res.status === 429 ? null : await res.json().catch(() => null);
  // Sem JSON nosso (gateway, limite de requisições): problema passageiro, não da faixa.
  if (!body?.error) return { kind: 'network' };
  return { kind: 'failed', message: body.message || `Erro ${res.status}` };
}

/** Faz o servidor resolver a fonte da faixa com antecedência (fica em cache por horas). */
export function warmStream(track) {
  fetch(streamUrl(track), { headers: { Range: 'bytes=0-1' }, credentials: 'include', signal: AbortSignal.timeout(60_000) })
    .then((res) => res.body?.cancel())
    .catch(() => {});
}
