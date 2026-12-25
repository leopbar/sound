import { create } from 'zustand';
import { sharesApi } from '../lib/api';
import { usePlaylistStore } from './playlistStore';
import { usePlayerStore, notify } from './playerStore';

const POLL_MS = 20_000;

let timer = null;
let inflight = null;

const EMPTY = {
  incoming: [], // convites de playlist recebidos, aguardando resposta
  outcomes: [], // respostas aos convites de playlist enviados
  incomingTracks: [], // músicas recebidas, aguardando resposta
  trackOutcomes: [], // respostas às músicas enviadas
};

// Músicas já respondidas (ou respostas já vistas) aqui: uma consulta em andamento ainda as traria.
const done = new Set();
const notDone = (list = []) => list.filter((s) => !done.has(s.id));

/** Avisa o servidor; se não der, elas voltam a aparecer na próxima consulta. */
async function settle(ids, tell) {
  ids.forEach((id) => done.add(id));
  await tell(ids).catch(() => ids.forEach((id) => done.delete(id)));
}

/**
 * Compartilhamento: a janela de envio e a caixa de entrada (convites recebidos e respostas aos
 * enviados). Consulta o servidor a cada 20 s com a tela visível e quando ela volta a aparecer.
 */
export const useShareStore = create((set, get) => ({
  ...EMPTY,
  busy: false,
  compose: null, // janela de envio aberta: { playlist } ou { track }

  openCompose(compose) {
    set({ compose });
  },

  closeCompose() {
    set({ compose: null });
  },

  refresh() {
    if (inflight) return inflight;
    inflight = sharesApi
      .inbox()
      .then(({ incoming, outcomes, incomingTracks, trackOutcomes }) => {
        if (timer) set({ incoming, outcomes, incomingTracks: notDone(incomingTracks), trackOutcomes: notDone(trackOutcomes) });
      })
      .catch(() => {}) // sem rede: tenta na próxima rodada
      .finally(() => {
        inflight = null;
      });
    return inflight;
  },

  start() {
    get().stop();
    const tick = () => document.visibilityState === 'visible' && get().refresh();
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('online', tick);
    timer = { id: setInterval(tick, POLL_MS), tick };
    tick();
  },

  stop() {
    if (timer) {
      clearInterval(timer.id);
      document.removeEventListener('visibilitychange', timer.tick);
      window.removeEventListener('online', timer.tick);
      timer = null;
    }
    set({ ...EMPTY, busy: false, compose: null });
  },

  async respond(share, accept) {
    if (get().busy) return;
    set({ busy: true });
    try {
      if (accept) {
        const playlist = await sharesApi.accept(share.id);
        const { playlists } = usePlaylistStore.getState();
        if (!playlists.some((p) => p.id === playlist.id)) usePlaylistStore.setState({ playlists: [...playlists, playlist] });
        notify(`“${playlist.name}” foi adicionada às suas playlists.`);
      } else {
        await sharesApi.decline(share.id);
      }
      set({ incoming: get().incoming.filter((s) => s.id !== share.id) });
    } catch (err) {
      notify(err.message || 'Não foi possível responder ao convite.');
      // Convite que já não vale (lista apagada, respondido em outro aparelho): sai da tela.
      if (err.status === 404 || err.status === 410) set({ incoming: get().incoming.filter((s) => s.id !== share.id) });
    } finally {
      set({ busy: false });
    }
  },

  async acknowledge(outcome) {
    set({ outcomes: get().outcomes.filter((o) => o.id !== outcome.id) });
    await sharesApi.seen(outcome.id).catch(() => {});
  },

  /** Responde às músicas recebidas de uma pessoa (`shares`); aceitas, tocam na hora. */
  respondTracks(shares, accept) {
    // Antes de falar com o servidor: o navegador só deixa tocar logo depois do toque.
    if (accept) usePlayerStore.getState().playNow(shares.map((s) => s.track));
    settle(shares.map((s) => s.id), (ids) => sharesApi.respondTracks(ids, accept));
    set({ incomingTracks: notDone(get().incomingTracks) });
  },

  /** O remetente viu as respostas de uma pessoa. */
  acknowledgeTracks(outcomes) {
    settle(outcomes.map((o) => o.id), sharesApi.seenTracks);
    set({ trackOutcomes: notDone(get().trackOutcomes) });
  },
}));
