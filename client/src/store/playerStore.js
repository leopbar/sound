import { create } from 'zustand';
import { engine } from '../lib/audioEngine';
import { streamUrl, probeStream, warmStream } from '../lib/api';
import { logEvent, clearPlayerLog } from '../lib/playerLog';
import { cachedUrl, dropCached, prefetchTrack } from '../lib/trackCache';

const VOLUME_KEY = 'sound:volume';
const LOCK_SKIP_KEY = 'sound:lockSkip';

function readJSON(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* armazenamento indisponível/cheio: vale só nesta visita */
  }
}

/**
 * Celular/tablet (toque): sem controle de volume na tela; quem manda é o botão do aparelho (o iOS
 * nem deixa o site mudar o volume). Um volume baixo salvo ali (a barra aparece com o celular
 * deitado) deixava a música tocando muda sem ter como ver ou desfazer.
 */
export const HAS_VOLUME_CONTROL = !window.matchMedia?.('(pointer: coarse)').matches;

/** Volume salvo no aparelho, como texto (para o diário). */
function savedVolume() {
  try {
    return localStorage.getItem(VOLUME_KEY);
  } catch {
    return null;
  }
}

function loadVolume() {
  if (!HAS_VOLUME_CONTROL) return 1;
  const v = parseFloat(savedVolume());
  return Number.isFinite(v) ? v : 0.8;
}

function readLockSkip() {
  try {
    return localStorage.getItem(LOCK_SKIP_KEY) === '1';
  } catch {
    return false;
  }
}

/* ------------- fila e posição salvas (sobrevivem a fechar o app) ------------- */

let userId = null;
const queueKey = (id = userId) => `sound:player:${id}`;
const posKey = (id = userId) => `sound:player:${id}:pos`;
const MAX_SAVED_TRACKS = 1000;
const POSITION_SAVE_MS = 5000;
let lastPositionSave = 0;

/** Ao sair da conta: apaga fila, posição e diário deste usuário do aparelho. */
export function forgetPlayerState(id) {
  try {
    localStorage.removeItem(queueKey(id));
    localStorage.removeItem(posKey(id));
  } catch {
    /* nada a fazer */
  }
  clearPlayerLog();
}

/* -------------------- música restaurada ao abrir o app -------------------- */

/** Dados móveis ou economia de dados. O iPhone não informa a rede: na dúvida, conta como móvel. */
function onMeteredNetwork() {
  const c = navigator.connection;
  if (c?.saveData) return true;
  if (c?.type) return c.type === 'cellular';
  return !HAS_VOLUME_CONTROL;
}

/**
 * O primeiro ▶ depois de abrir o app era dos mais demorados. No Wi-Fi, a música que ficou na fila
 * já desce inteira para o aparelho; nos dados móveis, só o servidor se prepara.
 */
function getReady(track) {
  if (onMeteredNetwork()) warmStream(track);
  else prefetchTrack(track);
}

/* ------------------------- recuperação de rede ------------------------- */

// Espera entre tentativas com rede (~1 min no total). Sem rede, não conta tentativa: espera o
// evento `online` (ou confere a cada 30 s) indefinidamente, como os apps de música.
const RETRY_DELAYS = [1000, 2000, 4000, 8000, 15_000, 30_000];
const OFFLINE_CHECK_MS = 30_000;
// Carregando sem sair do lugar por este tempo (primeira carga ou travada no meio): recarrega.
// Folgado: com o servidor ocupado, o yt-dlp pode levar ~20 s só para achar o áudio.
const STALL_MS = 45_000;
// Baixa a próxima faixa para a memória quando a atual já está toda baixada ou falta pouco.
const PREFETCH_REMAINING_S = 90;

let recovery = null; // { id, attempts, since, timer, onOnline }
let stallTimer = null;
let handling = null; // evita tratar duas vezes a mesma falha (rejeição do play() + evento 'error')
let pauseIntent = null; // quem pediu a pausa em curso ('user' | 'lockscreen'); sem isso foi o sistema
let generation = 0; // muda quando o usuário pausa ou troca de faixa: invalida tratamentos em andamento
// Carga em andamento, para medir quanto demora até sair som (evento 'start' do diário).
let pendingStart = null; // { id, at, src, pos, retry }
const warmed = new Set();
// Erros "fonte/formato" (code 4) com a faixa boa no servidor, seguidos e com a tela acesa.
// Um só não basta: um pedido que ficou travado com a tela apagada também termina em code 4.
let formatErrors = { id: null, n: 0 };

/* ------------------------------- TV ------------------------------- */

// Música na TV (store/castStore.js): { load(index, startAt), play(), pause(), seek(s) }. As ações
// daqui vão para ela e o <audio> deste aparelho fica solto. null = tocando aqui.
let remote = null;

/** A música está na TV? (os eventos do <audio> não dizem nada sobre ela) */
export const isRemote = () => Boolean(remote);

function clearRecovery() {
  if (!recovery) return;
  clearTimeout(recovery.timer);
  window.removeEventListener('online', recovery.onOnline);
  recovery = null;
}

/** Vigia a carga: se ficar "carregando" por STALL_MS, recarrega do ponto onde parou. */
export function watchStall(restart = false) {
  if (stallTimer && !restart) return;
  clearTimeout(stallTimer);
  stallTimer = setTimeout(() => {
    stallTimer = null;
    const s = usePlayerStore.getState();
    if (s.status !== 'loading') return;
    logEvent('stall', { id: s.queue[s.index]?.id, pos: Math.round(s.currentTime) });
    s.recover('stall');
  }, STALL_MS);
}

export function stopStallWatch() {
  clearTimeout(stallTimer);
  stallTimer = null;
}

/** Pausa pedida pelo usuário/tela de bloqueio (consumida no evento 'pause'); null = sistema. */
export function takePauseIntent() {
  const v = pauseIntent;
  pauseIntent = null;
  return v;
}

export const usePlayerStore = create((set, get) => {
  const current = () => get().queue[get().index] || null;
  const position = () => Math.round(get().currentTime);
  // O <audio> pode estar adiantado em relação ao último timeupdate (ou ainda em 0, recarregando).
  const latestPosition = () =>
    Math.max(get().resumeAt, get().currentTime, engine.trackId === current()?.id ? engine.audio.currentTime || 0 : 0);
  const saveQueue = () => {
    if (userId) writeJSON(queueKey(), { queue: get().queue.slice(0, MAX_SAVED_TRACKS), index: get().index });
  };

  return {
    // Fila (playlist) atual: snapshot dos resultados no momento em que o usuário deu play.
    queue: [],
    index: -1,
    status: 'idle', // idle | loading | offline | playing | paused | error
    currentTime: 0,
    duration: 0,
    buffered: 0,
    resumeAt: 0, // de onde retomar quando o <audio> precisar recarregar (queda de rede, app reaberto)
    volume: loadVolume(),
    muted: false,
    failed: {}, // id -> mensagem de erro
    notice: null,
    lockSkip: readLockSkip(), // pular faixa pela tela de bloqueio / fone (desligado por padrão)

    /* --------------------------- sessão --------------------------- */

    /** Na entrada do usuário: restaura a fila e a posição salvas (pausado, sem tocar sozinho). */
    init(id) {
      userId = id;
      if (get().queue.length) return;
      const saved = readJSON(queueKey());
      if (!Array.isArray(saved?.queue) || !saved.queue.length) return;
      const index = Math.min(Math.max(0, saved.index | 0), saved.queue.length - 1);
      const track = saved.queue[index];
      if (!track?.id || !track.streamUrl) return;
      const pos = readJSON(posKey());
      const t = pos?.id === track.id && Number.isFinite(pos.t) && pos.t > 0 ? pos.t : 0;
      set({ queue: saved.queue, index, status: 'paused', currentTime: t, resumeAt: t, duration: track.duration || 0 });
      logEvent('boot', { id: track.id, pos: Math.round(t), was: pos?.playing ? 'playing' : 'paused', vol: savedVolume() ?? 'none' });
      getReady(track);
    },

    /** Guarda a posição (no máximo a cada 5 s, ou já com `force`). */
    savePosition(force = false) {
      const track = current();
      if (!userId || !track) return;
      const now = Date.now();
      if (!force && now - lastPositionSave < POSITION_SAVE_MS) return;
      lastPositionSave = now;
      const { status, currentTime, resumeAt } = get();
      // Recarregando, o <audio> volta a 0 por um instante: vale o ponto de retomada.
      const t = status === 'loading' || status === 'offline' ? Math.max(resumeAt, currentTime) : currentTime;
      writeJSON(posKey(), { id: track.id, t: Math.round(t * 10) / 10, playing: status === 'playing' });
    },

    /* ----------------------------- fila ----------------------------- */

    playQueue(queue, index) {
      set({ queue, failed: {} });
      get().playIndex(index);
    },

    /** Toca já estas faixas; elas entram logo depois da atual e a fila segue quando acabarem. */
    playNow(tracks) {
      const { queue, index } = get();
      get().playQueue([...queue.slice(0, index + 1), ...tracks, ...queue.slice(index + 1)], index + 1);
    },

    /** Toca a faixa `index`; `startAt` retoma do meio; `retry` = nova tentativa da recuperação. */
    playIndex(index, { startAt = 0, retry = false } = {}) {
      const track = get().queue[index];
      if (!track) return;
      if (!retry) {
        clearRecovery();
        generation++;
      }
      const { [track.id]: _retry, ...failed } = get().failed; // nova tentativa explícita
      set({
        index,
        failed,
        status: 'loading',
        currentTime: startAt,
        resumeAt: startAt,
        duration: retry ? get().duration : track.duration || 0,
        buffered: 0,
      });
      saveQueue();
      get().savePosition(true);
      if (remote) {
        remote.load(index, startAt);
        return;
      }
      // Cópia local (baixada durante a faixa anterior): toca sem rede, mesmo com a tela apagada.
      const local = cachedUrl(track.id);
      engine.load(local || streamUrl(track), startAt, track.id);
      pendingStart = { id: track.id, at: performance.now(), src: local ? 'local' : 'net', pos: Math.round(startAt), retry };
      watchStall(true);
      engine.play().catch((err) => get().handleError(err));
    },

    play() {
      const { index, queue } = get();
      const track = queue[index];
      if (!track) {
        if (queue.length) get().playIndex(0);
        return;
      }
      if (remote) {
        remote.play();
        return;
      }
      // App reaberto, erro ou desistência depois de quedas de rede: recarrega do ponto onde parou.
      if (!engine.isReady(track.id)) {
        get().playIndex(index, { startAt: get().resumeAt || get().currentTime });
        return;
      }
      engine.play().catch((err) => get().handleError(err));
    },

    /** `via`: 'user' (botão no app) ou 'lockscreen' (tela de bloqueio, fone, teclas de mídia). */
    pause(via = 'user') {
      generation++;
      pendingStart = null; // pausou antes de tocar: o tempo não diz nada sobre a carga
      // Pausou no meio de uma recuperação: o próximo play recarrega do ponto salvo.
      if (recovery) engine.trackId = null;
      clearRecovery();
      stopStallWatch();
      logEvent('pause', { reason: via, id: current()?.id, pos: position() });
      remote?.pause();
      if (remote || engine.audio.paused) {
        // Na TV, carregando, sem rede ou com erro: o <audio> não vai emitir 'pause'.
        set({ status: get().index >= 0 ? 'paused' : 'idle' });
      } else {
        pauseIntent = via;
        engine.pause();
      }
    },

    toggle(via = 'user') {
      const { status } = get();
      if (status === 'playing' || status === 'loading' || status === 'offline') get().pause(via);
      else get().play();
    },

    next(via = 'user') {
      const { queue, index } = get();
      if (index >= queue.length - 1) return;
      logEvent('next', { via, id: current()?.id, pos: position() });
      get().playIndex(index + 1);
    },

    prev(via = 'user') {
      const { index, currentTime } = get();
      logEvent('prev', { via, id: current()?.id, pos: position() });
      // Comportamento padrão de players: após 3s, "anterior" reinicia a faixa.
      if (currentTime > 3 || index <= 0) get().seek(0);
      else get().playIndex(index - 1);
    },

    onEnded() {
      const { index, queue } = get();
      logEvent('ended', { id: current()?.id });
      if (index < queue.length - 1) get().playIndex(index + 1);
      else set({ status: 'idle' });
    },

    seek(seconds) {
      if (!Number.isFinite(seconds)) return;
      const track = current();
      set({ currentTime: seconds, resumeAt: seconds });
      if (remote) remote.seek(seconds);
      // Sem o <audio> pronto (app reaberto, recuperando): vale para quando ele recarregar.
      else if (track && engine.isReady(track.id)) engine.seek(seconds);
    },

    setVolume(volume) {
      engine.setVolume(volume);
      try {
        localStorage.setItem(VOLUME_KEY, String(volume));
      } catch {
        /* armazenamento indisponível */
      }
      // Mexer no volume desfaz o mudo, como em qualquer player.
      engine.setMuted(false);
      set({ volume, muted: false });
    },

    toggleMute() {
      const muted = !get().muted;
      engine.setMuted(muted);
      set({ muted });
    },

    setLockSkip(on) {
      try {
        localStorage.setItem(LOCK_SKIP_KEY, on ? '1' : '0');
      } catch {
        /* vale só nesta visita */
      }
      set({ lockSkip: on });
    },

    /** O <audio> começou a sair som. */
    onPlaying() {
      stopStallWatch();
      formatErrors = { id: null, n: 0 };
      set({ status: 'playing' });
      const track = current();
      if (pendingStart && pendingStart.id === track?.id) {
        const { at, src, pos, retry } = pendingStart;
        // vol/ctx: diagnóstico de "toca mas não sai som" (volume do app, estado do AudioContext).
        logEvent('start', {
          id: track.id,
          ms: Math.round(performance.now() - at),
          src,
          ...(pos && { pos }),
          ...(retry && { retry: 1 }),
          vol: engine.effectiveVolume,
          ctx: engine.graphState,
        });
      }
      pendingStart = null;
      if (recovery && track && recovery.id === track.id) {
        logEvent('resumed', { id: track.id, pos: position(), after: Math.round((Date.now() - recovery.since) / 1000) });
        clearRecovery();
        set({ notice: { id: Date.now(), text: 'Conexão de volta: reprodução retomada.' } });
      }
      // Servidor já resolve a próxima faixa: a troca fica imediata (e funciona melhor em 2º plano).
      const nextTrack = get().queue[get().index + 1];
      if (nextTrack && !warmed.has(nextTrack.id)) {
        if (warmed.size > 500) warmed.clear();
        warmed.add(nextTrack.id);
        warmStream(nextTrack);
      }
      get().maybePrefetchNext();
    },

    /**
     * Durante a faixa (chamado no progress/timeupdate, que continuam com a tela apagada): baixa a
     * próxima para a memória quando a atual já está toda baixada ou falta pouco para acabar.
     */
    maybePrefetchNext() {
      const { queue, index, status } = get();
      const nextTrack = queue[index + 1];
      if (!nextTrack || status !== 'playing' || cachedUrl(nextTrack.id)) return;
      const a = engine.audio;
      if (!(a.duration > 0)) return;
      const loaded = a.buffered.length > 0 && a.buffered.end(a.buffered.length - 1) >= a.duration - 1;
      if (loaded || a.duration - a.currentTime < PREFETCH_REMAINING_S) prefetchTrack(nextTrack);
    },

    /** Tela acendeu: se está recuperando, tenta agora em vez de esperar o próximo intervalo. */
    retryNow() {
      recovery?.onOnline?.();
    },

    /* ------------------------------- TV ------------------------------- */

    /** A música passa para a TV: solta o <audio> daqui e devolve o ponto de onde ela deve seguir. */
    attachRemote(target) {
      const at = latestPosition();
      generation++;
      pendingStart = null;
      clearRecovery();
      stopStallWatch();
      remote = target;
      engine.unload();
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none'; // o Chrome mostra os controles da TV
      set({ currentTime: at, resumeAt: at, buffered: 0 });
      return at;
    },

    /** A TV saiu: a música fica pausada aqui, no ponto em que estava lá. */
    detachRemote() {
      remote = null;
      set({ status: get().index >= 0 ? 'paused' : 'idle', resumeAt: get().currentTime });
      get().savePosition(true);
    },

    /** Notícias da TV: { index, status, currentTime, duration } (só o que tiver mudado). */
    onRemote({ index = get().index, duration, ...state }) {
      const moved = index !== get().index;
      set({
        ...state,
        index,
        duration: duration || (moved ? get().queue[index]?.duration : get().duration) || 0,
        ...(state.currentTime !== undefined && { resumeAt: state.currentTime }),
      });
      if (moved) saveQueue();
      get().savePosition('status' in state);
    },

    /* ------------------------ erros / recuperação ------------------------ */

    /**
     * Falha de reprodução. Queda de rede ou conexão instável: tenta de novo e retoma do ponto
     * onde parou (sem pular a faixa). Só pula quando o servidor confirma que a faixa não toca
     * (vídeo privado, removido, bloqueado...) ou o navegador não sabe tocar o formato.
     */
    async handleError(err) {
      const track = current();
      if (!track || handling === track.id || get().failed[track.id]) return;
      if (err?.name === 'NotAllowedError') {
        // Autoplay bloqueado: não é falha da faixa.
        logEvent('blocked', { id: track.id });
        set({ status: 'paused' });
        return;
      }

      stopStallWatch();
      dropCached(track.id); // se era a cópia local, a próxima tentativa vai pela rede
      const code = engine.audio.error?.code || 0; // 2 = rede, 3 = decodificação, 4 = fonte/formato
      const gen = generation;
      handling = track.id;
      let probe;
      try {
        probe = navigator.onLine === false ? { kind: 'network' } : await probeStream(track);
      } finally {
        handling = null;
      }
      if (gen !== generation || current()?.id !== track.id) return; // usuário pausou ou trocou de faixa
      logEvent('error', { id: track.id, code, probe: probe.kind, pos: position() });

      if (probe.kind === 'auth') {
        set({ status: 'paused' });
        return;
      }
      // Faixa boa no servidor, mas o navegador recusou o formato duas vezes seguidas: pula.
      if (probe.kind === 'ok' && code === 4 && document.visibilityState === 'visible') {
        formatErrors = formatErrors.id === track.id ? { id: track.id, n: formatErrors.n + 1 } : { id: track.id, n: 1 };
      }
      const formatRefused = formatErrors.id === track.id && formatErrors.n >= 2;
      if ((probe.kind === 'network' || probe.kind === 'ok') && !formatRefused) {
        get().recover(probe.kind === 'network' ? 'network' : `media${code}`);
        return;
      }

      clearRecovery();
      get().skipFailed(probe.message || 'Não foi possível reproduzir esta faixa.');
    },

    /** Marca a faixa atual como com defeito e vai para a próxima que não falhou (`stop`: para nela). */
    skipFailed(message, { stop = false } = {}) {
      const track = current();
      if (!track) return;
      const { queue, index } = get();
      const failed = { ...get().failed, [track.id]: message };
      const nextIndex = stop ? -1 : queue.findIndex((t, i) => i > index && !failed[t.id]);
      logEvent('skip', { id: track.id });
      set({ failed });
      notify(`“${track.title}”: ${message}${nextIndex >= 0 ? ' Pulando…' : ''}`);
      if (nextIndex >= 0) get().playIndex(nextIndex);
      else set({ status: 'error' });
    },

    /** Agenda uma nova tentativa da faixa atual a partir do ponto onde parou. */
    recover(why) {
      const track = current();
      if (!track) return;
      stopStallWatch();
      const fresh = !recovery || recovery.id !== track.id;
      if (fresh) {
        clearRecovery();
        recovery = { id: track.id, attempts: 0, since: Date.now(), timer: null, onOnline: null };
      } else {
        clearTimeout(recovery.timer);
        window.removeEventListener('online', recovery.onOnline);
      }
      const t = latestPosition();
      const offline = navigator.onLine === false;
      // Tela apagada: o Android pode estar segurando a rede até ela acender. Não desiste (fica no
      // último intervalo) e tenta na hora em que a tela acende (retryNow).
      const hidden = document.visibilityState === 'hidden';
      const last = RETRY_DELAYS.length - 1;
      const delay = offline ? OFFLINE_CHECK_MS : RETRY_DELAYS[hidden ? Math.min(recovery.attempts, last) : recovery.attempts];

      if (delay === undefined) {
        logEvent('gaveup', { id: track.id, pos: Math.round(t), why });
        clearRecovery();
        engine.pause();
        engine.trackId = null; // o próximo play recarrega do ponto salvo
        set({ status: 'paused', resumeAt: t, notice: { id: Date.now(), text: 'Sem conexão estável. Toque ▶ para continuar de onde parou.' } });
        return;
      }
      if (!offline && !(hidden && recovery.attempts > last)) recovery.attempts++;
      logEvent('retry', { id: track.id, why, n: recovery.attempts, pos: Math.round(t) });
      set({
        status: offline ? 'offline' : 'loading',
        resumeAt: t,
        currentTime: t,
        ...(fresh && {
          notice: {
            id: Date.now(),
            text: offline ? 'Sem conexão: a música continua quando a rede voltar.' : 'Conexão instável: retomando…',
          },
        }),
      });

      const attempt = () => {
        if (!recovery || recovery.id !== track.id) return;
        clearTimeout(recovery.timer);
        window.removeEventListener('online', recovery.onOnline);
        if (navigator.onLine === false) {
          get().recover(why); // continua esperando a rede
          return;
        }
        get().playIndex(get().index, { startAt: get().resumeAt, retry: true });
      };
      recovery.onOnline = attempt;
      window.addEventListener('online', attempt);
      recovery.timer = setTimeout(attempt, delay);
    },

    dismissNotice() {
      set({ notice: null });
    },
  };
});

export const selectCurrentTrack = (s) => s.queue[s.index] || null;

/** Aviso passageiro sobre a barra do player. */
export const notify = (text) => usePlayerStore.setState({ notice: { id: Date.now(), text } });
