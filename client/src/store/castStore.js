import { create } from 'zustand';
import { castApi, streamUrl } from '../lib/api';
import { engine } from '../lib/audioEngine';
import { castSupported, loadCastSdk } from '../lib/castSdk';
import { logEvent } from '../lib/playerLog';
import { usePlayerStore, notify } from './playerStore';

/**
 * Música na TV (Google Cast: Chromecast, Google TV e TVs com Cast embutido).
 *
 * A TV toca sozinha, num player pronto do Google: recebe a fila com endereços assinados (ela não
 * tem o login) e busca o áudio direto no servidor, então segue tocando com o celular apagado. O app
 * vira o controle: as ações do playerStore vêm para `remote` e o que a TV informa volta por
 * `onRemote`. Sem Cast (iPhone/Safari), o botão abre a lista do AirPlay.
 */
const SAVED_KEY = 'sound:cast'; // havia uma TV tocando: ao reabrir o app, procura por ela
const FIND_MS = 10_000;
// O SDK recusa mensagens acima de 32.768 caracteres: a fila vai em partes.
const MAX_MESSAGE = 28_000;
const MAX_ITEMS = 60;
const TOP_UP_AT = 5; // faltando estas na TV, manda as seguintes
const PRELOAD_S = 30; // a TV começa a baixar a próxima faltando isto
const TICK_MS = 250;
const GRACE_MS = 1500; // entre uma faixa e outra a TV passa por "parada"
const LOAD_MS = 60_000; // faixa nunca tocada: o servidor pode levar ~20 s para começar a mandar
const ANSWER_MS = 8000; // prazo da TV para responder a um comando (o do SDK é de 10 min)
const MAX_FAILS = 3; // seguidas: o problema não é da faixa

const HOW_TO = 'Ela precisa ter Google Cast (Chromecast, Google TV…), estar ligada e no mesmo Wi-Fi.';

let context = null; // cast.framework.CastContext
let session = null; // CastSession em uso
let requested = false; // conexão pedida pelo botão agora (e não retomada)
let leaving = false; // saída pedida por aqui: não é queda
let pending = null; // { index, paused, acked }: faixa pedida à TV e ainda não confirmada por ela
let sent = null; // { queue, to }: o que está na TV, da lista `queue` até a posição `to` (exclusive)
let toppingUp = false;
let watched = null; // chrome.cast.media.Media acompanhado
let onAir = false; // a TV está com uma faixa nossa carregada
let seekUntil = 0; // seek em andamento: o tempo que a TV informa ainda é o de antes
let fails = 0;
let idleTimer = null;
let ticker = null;
let volumeTimer = null;

const player = () => usePlayerStore.getState();

/** Erro do SDK (`code` em texto), do navegador (`name`) ou nosso (`message`), para o diário. */
const errorCode = (err) => String((typeof err?.code === 'string' && err.code) || (err?.name !== 'Error' && err?.name) || err?.message || err);

/**
 * Pedido à TV. Falha com o código dela (`session_error`: recusou ou não conseguiu), com 'timeout'
 * ou, se a conexão já caiu, com o erro que o SDK deixa estourar.
 */
const ask = (target, method, arg, ms = ANSWER_MS) =>
  new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('timeout')), ms);
    target[method](arg, resolve, reject);
  });

/** O que está carregado na TV. (O getMediaSession() do SDK some com ele entre uma faixa e outra.) */
const media = () => session?.getSessionObj().media.at(-1) || null;

/* ------------------------------ faixas ------------------------------ */

const hrefOf = (track) => new URL(streamUrl(track), window.location.href).href;

/** Endereço na TV (com o bilhete) é desta faixa? */
const isTrack = (info, track) => Boolean(track && info?.contentId?.startsWith(`${hrefOf(track)}?`));

/** Posição, na fila do app, da faixa que está na TV; -1 se não for nossa. */
function indexOnTv(info) {
  const { queue, index } = player();
  // Primeiro as prováveis: a fila pode ter a mesma música duas vezes.
  const likely = [pending?.index, index, index + 1].find((i) => isTrack(info, queue[i]));
  return likely ?? queue.findIndex((t) => isTrack(info, t));
}

/** Faixas da fila a partir de `from` no formato da TV, quantas couberem numa mensagem. */
async function buildItems(queue, from) {
  const tracks = queue.slice(from, from + MAX_ITEMS);
  const tickets = await castApi.tickets(tracks);
  const items = [];
  let size = 0;
  for (const [i, track] of tracks.entries()) {
    const { ticket, contentType, cover } = tickets[i];
    const image = cover || track.thumbnail || track.fallbackThumbnail;
    // Objetos simples: as classes do SDK mandam dezenas de campos nulos por faixa.
    const item = {
      autoplay: true,
      preloadTime: PRELOAD_S,
      startTime: 0,
      media: {
        contentId: `${hrefOf(track)}?cast=${ticket}`,
        contentType,
        streamType: 'BUFFERED',
        metadata: {
          metadataType: window.chrome.cast.media.MetadataType.MUSIC_TRACK,
          title: String(track.title || '').slice(0, 120),
          artist: String(track.artist || '').slice(0, 120),
          images: image ? [{ url: image }] : [],
        },
      },
    };
    size += JSON.stringify(item).length;
    if (size > MAX_MESSAGE) break;
    items.push(item);
  }
  return items;
}

/* ------------------------- app → TV (remote) ------------------------- */

/** Toca a faixa `index` da fila na TV: pula para ela se já estiver lá; senão, manda a fila dali. */
async function load(index, startAt = 0) {
  const { queue } = player();
  const mine = { index, paused: false, acked: false };
  pending = mine;
  clearTimeout(idleTimer);
  const current = () => pending === mine && session;

  // Item que entrou com ponto de partida (música mandada no meio) voltaria a ele: vai de novo.
  const item = startAt < 1 && sent?.queue === queue && media()?.items?.find((it) => isTrack(it.media, queue[index]) && !it.startTime);
  if (item) {
    try {
      await ask(media(), 'queueJumpToItem', item.itemId);
      if (!current()) return;
      mine.acked = true;
      onIdle('LOADING');
      onStatus(watched);
      return;
    } catch {
      if (!(await askStatus()) || !current()) return;
    }
  }

  let items;
  try {
    items = await buildItems(queue, index);
  } catch (err) {
    if (!current()) return;
    pending = null;
    player().onRemote({ status: 'paused' });
    notify(err.status ? err.message : 'Sem conexão para mandar a música para a TV.');
    // A TV continua com a música de antes: o app volta para ela (e a pausa pedida na espera é dela).
    const m = media();
    if (!onAir || !m || m.playerState === 'IDLE') return;
    onStatus(m);
    if (mine.paused) command('pause');
    return;
  }
  if (!current()) return;
  if (startAt >= 1) items[0].startTime = startAt;
  const request = new window.chrome.cast.media.QueueLoadRequest(items);
  onAir = false;
  sent = null;
  // A faixa pode demorar, mas a TV responde enquanto carrega: em silêncio, ela sumiu.
  const checkUp = setTimeout(askStatus, ANSWER_MS, 2);
  try {
    await ask(session.getSessionObj(), 'queueLoad', request, LOAD_MS);
  } catch (err) {
    if (!current()) return;
    if (err?.code !== 'session_error' && !(await askStatus())) return; // não foi a faixa: a TV sumiu
    if (current()) failed(err);
    return;
  } finally {
    clearTimeout(checkUp);
  }
  if (!session) return;
  // Uma fila mais nova pode ter saído enquanto esta carregava: aí vale a dela.
  if (current() || !pending) sent = { queue, to: index + items.length };
  if (current()) {
    mine.acked = true;
    tick();
  }
}

/** A TV está chegando ao fim do que recebeu: manda as faixas seguintes. */
async function topUp() {
  const { queue, index } = player();
  if (toppingUp || sent?.queue !== queue || sent.to >= queue.length || sent.to - index > TOP_UP_AT) return;
  toppingUp = true;
  const mine = sent;
  try {
    const items = await buildItems(queue, mine.to);
    if (sent !== mine || !media()) return;
    await ask(media(), 'queueInsertItems', new window.chrome.cast.media.QueueInsertItemsRequest(items));
    if (sent === mine) sent = { queue, to: mine.to + items.length };
  } catch {
    /* tenta de novo na próxima troca de faixa */
  } finally {
    toppingUp = false;
  }
}

/** Comando para a faixa que está na TV. Recusado ou sem resposta, confere o estado e a conexão. */
const command = (method, request = null) =>
  ask(media(), method, request).catch((err) => {
    logEvent('cast', { st: 'refused', cmd: method, code: errorCode(err) });
    askStatus();
  });

const remote = {
  load,
  play() {
    if (pending) {
      pending.paused = false;
      player().onRemote({ status: 'loading' });
    } else if (onAir && media()) command('play');
    else player().playIndex(player().index, { startAt: player().currentTime });
  },
  pause() {
    if (pending) pending.paused = true; // ainda carregando: pausa assim que ela começar
    else if (onAir && media()) command('pause');
  },
  seek(seconds) {
    if (pending) {
      load(pending.index, seconds);
      return;
    }
    if (!onAir || !media()) return; // vale para o próximo ▶
    const request = new window.chrome.cast.media.SeekRequest();
    request.currentTime = seconds;
    seekUntil = Date.now() + 3000;
    command('seek', request).then(() => (seekUntil = 0));
  },
};

/** A TV não tocou a faixa: pula para a próxima; depois de várias seguidas, para. */
function failed(err) {
  pending = null;
  onAir = false;
  fails++;
  logEvent('cast', { st: 'error', id: player().queue[player().index]?.id, n: fails, code: errorCode(err) });
  player().skipFailed('a TV não conseguiu tocar.', { stop: fails >= MAX_FAILS });
}

/* ------------------------------ TV → app ------------------------------ */

function onStatus(m) {
  const { playerState } = m;
  if (playerState === 'IDLE') {
    const loading = m.loadingItemId != null || m.extendedStatus?.playerState === 'LOADING';
    onIdle(loading ? 'LOADING' : m.idleReason);
    return;
  }

  const index = m.media ? indexOnTv(m.media) : player().index;
  if (pending && index !== pending.index) return; // ainda é a faixa de antes
  clearTimeout(idleTimer);
  onAir = index >= 0;
  if (!onAir) {
    // Outro aparelho pôs a música dele na mesma TV.
    player().onRemote({ status: 'paused' });
    return;
  }
  const pauseNow = pending?.paused && playerState !== 'PAUSED';
  pending = null;
  if (pauseNow) {
    command('pause');
    return;
  }
  if (playerState === 'PLAYING') fails = 0;
  player().onRemote({
    index,
    status: { PLAYING: 'playing', PAUSED: 'paused' }[playerState] || 'loading',
    duration: m.media?.duration,
    ...(Date.now() > seekUntil && { currentTime: m.getEstimatedTime() }),
  });
  topUp();
}

/** TV sem som: `reason` = LOADING (carregando a faixa) ou por que parou. */
function onIdle(reason) {
  if (pending && !pending.acked) return; // a resposta do pedido dirá se deu certo
  onAir = false;
  clearTimeout(idleTimer);
  const { queue, index, playIndex, onRemote } = player();
  const last = index >= queue.length - 1;
  if (reason === 'FINISHED' && last && !pending) {
    onRemote({ status: 'idle', currentTime: 0 });
    return;
  }
  if (['LOADING', 'FINISHED', 'ERROR'].includes(reason) && !pending?.paused) onRemote({ status: 'loading' });
  // Entre uma faixa e outra ela também passa por aqui: só conclui se não vier mais nada.
  idleTimer = setTimeout(
    () => {
      pending = null;
      if (reason === 'LOADING' || reason === 'ERROR') failed({ code: reason });
      else if (reason === 'FINISHED' && !last) playIndex(index + 1);
      else onRemote({ status: 'paused' });
    },
    reason === 'LOADING' ? LOAD_MS : GRACE_MS,
  );
}

function tick() {
  const m = media();
  if (m && m !== watched) {
    watched = m;
    m.addUpdateListener(() => watched === m && onStatus(m));
    onStatus(m);
  } else if (onAir && !pending && m?.playerState === 'PLAYING' && Date.now() > seekUntil) {
    player().onRemote({ currentTime: m.getEstimatedTime() });
  }
}

/**
 * Pergunta à TV o que ela está tocando (app reaberto, tela acesa, comando sem resposta). Devolve se
 * ela respondeu; em silêncio depois de `attempts` tentativas, dá a conexão por encerrada.
 */
async function askStatus(attempts = 1) {
  const asked = session;
  for (let attempt = 1; asked && session === asked; attempt++) {
    try {
      // Sem o número da mídia, a TV responde sobre o que houver nela.
      await ask(new window.chrome.cast.media.Media(asked.getSessionId()), 'getStatus', null);
      if (session !== asked) break;
      tick();
      return true;
    } catch (err) {
      if (session !== asked) break;
      if (err?.code === 'session_error') {
        // Respondeu: não há nada tocando nela.
        onAir = false;
        if (!pending && player().status !== 'idle') player().onRemote({ status: 'paused' });
        return true;
      }
      if (err?.message === 'timeout' && attempt < attempts) continue;
      logEvent('cast', { st: 'lost', code: errorCode(err) });
      endSession(false);
      disconnect();
    }
  }
  return false;
}

/* ------------------------------ conexão ------------------------------ */

const showVolume = () => {
  if (session && !volumeTimer) useCastStore.setState({ volume: session.getVolume() ?? 1, muted: Boolean(session.isMute()) });
};

// Tela acabou de acender: o Wi-Fi do celular pode levar alguns segundos para voltar.
const onVisible = () => document.visibilityState === 'visible' && askStatus(2);

async function connect(newSession, fresh) {
  if (session) cleanUp();
  session = newSession;
  const tv = session.getCastDevice();
  const wasPlaying = ['playing', 'loading', 'offline'].includes(player().status);
  useCastStore.setState({ status: 'on', device: tv?.friendlyName || 'TV', hasVolume: tv?.volume?.controlType !== 'fixed' });
  showVolume();
  session.addEventListener(window.cast.framework.SessionEventType.VOLUME_CHANGED, showVolume);
  try {
    localStorage.setItem(SAVED_KEY, '1');
  } catch {
    /* sem armazenamento: ao reabrir o app, não procura a TV sozinho */
  }

  engine.clock = () => watched?.getEstimatedTime() ?? 0;
  const startAt = player().attachRemote(remote);
  ticker = setInterval(tick, TICK_MS);
  document.addEventListener('visibilitychange', onVisible);
  logEvent('cast', { st: fresh ? 'start' : 'resume', pos: Math.round(startAt) });

  const send = () => player().index >= 0 && player().playIndex(player().index, { startAt });
  if (fresh && wasPlaying) {
    send();
    return;
  }
  // Nada tocando aqui: a TV pode já estar com a nossa fila (app reaberto, conexão que caiu).
  if ((await askStatus(2)) && fresh && !onAir && !pending) send();
}

function cleanUp() {
  clearInterval(ticker);
  clearTimeout(idleTimer);
  clearTimeout(volumeTimer);
  document.removeEventListener('visibilitychange', onVisible);
  session = pending = sent = watched = volumeTimer = engine.clock = null;
  onAir = false;
  seekUntil = fails = 0;
}

function endSession(stopTv) {
  try {
    context.endCurrentSession(stopTv);
  } catch {
    /* a conexão já tinha caído */
  }
}

/** Fim da conexão: a música fica pausada neste aparelho, no ponto em que estava na TV. */
function disconnect() {
  if (!session) return;
  cleanUp();
  try {
    localStorage.removeItem(SAVED_KEY);
  } catch {
    /* nada a fazer */
  }
  player().detachRemote();
  useCastStore.setState({ status: 'off', device: '', dialog: false });
  logEvent('cast', { st: 'end', by: leaving ? 'user' : 'tv' });
  if (!leaving) notify('A TV desconectou. Toque ▶ para continuar aqui.');
  leaving = false;
}

let setup = null;

/** SDK carregado e pronto; também retoma sozinho uma conexão que ainda exista. */
function ready() {
  setup ||= loadCastSdk()
    .then(() => {
      const { framework } = window.cast;
      context = framework.CastContext.getInstance();
      context.addEventListener(framework.CastContextEventType.SESSION_STATE_CHANGED, (e) => {
        const { SESSION_STARTED, SESSION_RESUMED, SESSION_ENDED } = framework.SessionState;
        // O SDK nem sempre distingue conexão nova de retomada: vale também quem pediu.
        if (e.sessionState === SESSION_STARTED) connect(e.session, true);
        else if (e.sessionState === SESSION_RESUMED) connect(e.session, requested);
        else if (e.sessionState === SESSION_ENDED && (!e.session || e.session === session)) disconnect();
      });
      context.setOptions({
        receiverApplicationId: window.chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
        autoJoinPolicy: window.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
        resumeSavedSession: true,
        language: 'pt-BR',
      });
    })
    .catch((err) => {
      setup = null;
      throw err;
    });
  return setup;
}

/** Abre a lista de TVs do navegador e espera a escolha. */
async function chooseTv() {
  if (['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) {
    notify('A TV não alcança “localhost”: abra o Sound pelo endereço da internet.');
    return;
  }
  try {
    await ready();
  } catch (err) {
    logEvent('cast', { st: 'nosdk', code: err.message });
    notify(
      err.message === 'unsupported'
        ? 'Este navegador não manda música para a TV. Abra o Sound pelo Chrome.'
        : 'Não foi possível procurar TVs. Confira a internet e tente de novo.',
    );
    return;
  }
  if (session) return; // o SDK retomou sozinho a conexão que havia
  // A lista só abre logo depois de um toque, e baixar o SDK pode ter demorado.
  if (navigator.userActivation?.isActive === false) {
    notify('Pronto! Toque de novo no botão da TV.');
    return;
  }
  requested = true;
  try {
    await context.requestSession();
    // O SDK não avisa quando a conexão nova cai no mesmo estado da anterior (que tinha caído).
    const chosen = context.getCurrentSession();
    if (chosen && chosen !== session) connect(chosen, true);
  } catch (code) {
    const empty = context.getCastState() === window.cast.framework.CastState.NO_DEVICES_AVAILABLE;
    logEvent('cast', { st: 'none', code: errorCode(code), found: empty ? 0 : 1 });
    if (empty) notify(`Nenhuma TV encontrada. ${HOW_TO}`);
    else if (code !== 'cancel') notify(`Não foi possível conectar à TV. ${HOW_TO}`);
  } finally {
    requested = false;
  }
}

export const useCastStore = create((set, get) => ({
  status: 'off', // off | connecting | on
  device: '', // nome da TV
  volume: 1, // volume da TV
  muted: false,
  hasVolume: true, // há TVs que não deixam mudar o volume daqui
  dialog: false, // janela com as opções da TV

  /** Botão da TV: conectado, abre as opções; senão, a lista de TVs do navegador. */
  async open() {
    const { status } = get();
    if (status === 'on') set({ dialog: true });
    if (status !== 'off') return;
    if (castSupported()) {
      set({ status: 'connecting' });
      await chooseTv();
      if (!session) set({ status: 'off' });
    } else if (engine.audio.webkitShowPlaybackTargetPicker) {
      engine.audio.webkitShowPlaybackTargetPicker(); // AirPlay (Safari): o som sai na TV, a fila fica aqui
    } else {
      notify('Este navegador não manda música para a TV. Abra o Sound pelo Chrome.');
    }
  },

  closeDialog() {
    set({ dialog: false });
  },

  /** Tira a música da TV; com `keepPlaying`, ela continua neste aparelho, do mesmo ponto. */
  leave({ keepPlaying = false } = {}) {
    if (!session) return;
    leaving = true;
    endSession(true);
    disconnect();
    if (keepPlaying) player().play();
  },

  setVolume(volume) {
    set({ volume, muted: false });
    // Arrastando a barra, manda só quando ela para (e ignora os valores de antes que a TV devolver).
    clearTimeout(volumeTimer);
    const mine = setTimeout(async () => {
      if (session?.isMute()) await session.setMute(false).catch(() => {});
      await session?.setVolume(volume).catch(() => {});
      if (volumeTimer === mine) volumeTimer = null;
    }, 120);
    volumeTimer = mine;
  },

  toggleMute() {
    const muted = !get().muted;
    set({ muted });
    session?.setMute(muted).catch(showVolume);
  },

  /** Ao abrir o app: se havia uma TV tocando, procura por ela (sem perguntar nada). */
  async resume() {
    try {
      if (session || !castSupported() || !localStorage.getItem(SAVED_KEY)) return;
      await ready();
      await new Promise((r) => setTimeout(r, FIND_MS));
      if (!session) localStorage.removeItem(SAVED_KEY); // a TV já não está tocando
    } catch {
      /* sem armazenamento ou sem rede: fica para a próxima */
    }
  },
}));
