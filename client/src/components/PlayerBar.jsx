import { useEffect, useState } from 'react';
import { usePlayerStore, selectCurrentTrack, HAS_VOLUME_CONTROL } from '../store/playerStore';
import { useLyricsStore } from '../store/lyricsStore';
import { useDancerStore } from '../store/dancerStore';
import { useCastStore } from '../store/castStore';
import { useShareStore } from '../store/shareStore';
import { formatTime, SOURCE_LABEL } from '../lib/format';
import Artwork from './Artwork';
import Visualizer from './Visualizer';
import LyricsPanel from './LyricsPanel';
import AddToPlaylist from './AddToPlaylist';
import LoadingNotice from './LoadingNotice';
import CastDialog from './CastDialog';
import VolumeControl from './VolumeControl';
import { PlayIcon, PauseIcon, NextIcon, PrevIcon, SendIcon, CastIcon, LyricsIcon, DancerIcon, Spinner } from './Icons';

function Seekbar() {
  const currentTime = usePlayerStore((s) => s.currentTime);
  const duration = usePlayerStore((s) => s.duration);
  const buffered = usePlayerStore((s) => s.buffered);
  const seek = usePlayerStore((s) => s.seek);
  // Enquanto arrasta, mostramos o valor local e só fazemos seek ao soltar (evita dezenas de requests Range).
  const [drag, setDrag] = useState(null);

  const value = drag ?? currentTime;
  const pct = duration ? (value / duration) * 100 : 0;
  const bufPct = duration ? Math.min(100, (buffered / duration) * 100) : 0;
  const commit = () => {
    if (drag != null) seek(drag);
    setDrag(null);
  };

  return (
    <div className="flex w-full items-center gap-2 text-[11px] tabular-nums text-zinc-400">
      <span className="w-10 text-right">{formatTime(value)}</span>
      <div className="relative flex flex-1 items-center">
        <div className="pointer-events-none absolute inset-x-0 h-1 rounded-full bg-zinc-600/40" style={{ clipPath: `inset(0 ${100 - bufPct}% 0 0)` }} />
        <input
          type="range"
          className="range relative"
          min={0}
          max={duration || 0}
          step={0.1}
          value={value}
          disabled={!duration}
          style={{ '--pct': `${pct}%` }}
          onChange={(e) => setDrag(Number(e.target.value))}
          onPointerUp={commit}
          onKeyUp={commit}
          onBlur={commit}
          aria-label="Progresso"
          aria-valuetext={`${formatTime(value)} de ${formatTime(duration)}`}
        />
      </div>
      <span className="w-10">{formatTime(duration)}</span>
    </div>
  );
}

/** Volume deste aparelho ou, com a música na TV, o dela. */
function Volume() {
  const onTv = useCastStore((s) => s.status === 'on');
  const tvHasVolume = useCastStore((s) => s.hasVolume);
  if (onTv) return tvHasVolume && <VolumeControl key="tv" store={useCastStore} label="Volume da TV" />;
  return <VolumeControl key="here" store={usePlayerStore} />;
}

function Notice() {
  const notice = usePlayerStore((s) => s.notice);
  const dismiss = usePlayerStore((s) => s.dismissNotice);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(dismiss, Math.max(5000, notice.text.length * 80));
    return () => clearTimeout(t);
  }, [notice, dismiss]);
  if (!notice) return <LoadingNotice />;
  return (
    <div
      role="status"
      className="absolute bottom-full left-1/2 mb-3 w-max max-w-[90vw] -translate-x-1/2 rounded-lg bg-zinc-100 px-4 py-2 text-center text-sm text-zinc-900 shadow-xl sm:max-w-xl"
    >
      {notice.text}
    </div>
  );
}

/** Botão de ícone da barra (`on`: recurso ligado). No celular, divide a linha em partes iguais. */
function ToolButton({ on = false, label, title = label, className = '', children, ...props }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      className={`flex h-10 flex-1 items-center justify-center transition disabled:opacity-30 md:h-auto md:flex-none ${
        on ? 'text-accent' : 'text-zinc-400 hover:text-white'
      } ${className}`}
      {...props}
    >
      {children}
    </button>
  );
}

function SendButton({ track }) {
  return (
    <ToolButton label="Enviar esta música para um usuário" disabled={!track} onClick={() => useShareStore.getState().openCompose({ track })}>
      <SendIcon />
    </ToolButton>
  );
}

function CastButton() {
  const status = useCastStore((s) => s.status);
  const device = useCastStore((s) => s.device);
  const label = { off: 'Tocar na TV', connecting: 'Procurando TVs…', on: `Tocando em ${device}` }[status];
  return (
    <ToolButton
      on={status === 'on'}
      label={label}
      className={status === 'connecting' ? 'animate-pulse' : ''}
      onClick={() => useCastStore.getState().open()}
    >
      <CastIcon />
    </ToolButton>
  );
}

function LyricsButton({ track }) {
  const open = useLyricsStore((s) => s.open);
  const setOpen = useLyricsStore((s) => s.setOpen);
  return (
    <ToolButton on={open} aria-pressed={open} label={open ? 'Fechar letra' : 'Mostrar letra'} title="Letra" disabled={!track} onClick={() => setOpen(!open)}>
      <LyricsIcon />
    </ToolButton>
  );
}

function DancerButton({ track }) {
  const on = useDancerStore((s) => s.on);
  const setOn = useDancerStore((s) => s.setOn);
  return (
    <ToolButton on={on} aria-pressed={on} label={on ? 'Esconder dançarino' : 'Mostrar dançarino'} title="Dançarino" disabled={!track} onClick={() => setOn(!on)}>
      <DancerIcon />
    </ToolButton>
  );
}

/** De onde vem a faixa ou, com a música na TV, onde ela está tocando. */
function Origin({ track }) {
  const tv = useCastStore((s) => s.status === 'on' && s.device);
  return (
    <p className={`truncate text-[10px] uppercase tracking-wide ${tv ? 'text-accent' : 'text-zinc-500'}`}>
      {tv ? `Na TV: ${tv}` : `via ${SOURCE_LABEL[track.source] || track.source}`}
    </p>
  );
}

/**
 * Barra do player. Celular: três linhas (faixa e controles, progresso, botões); a partir de `md`,
 * três colunas (faixa, controles sobre o progresso, botões e volume).
 */
export default function PlayerBar() {
  const track = usePlayerStore(selectCurrentTrack);
  const status = usePlayerStore((s) => s.status);
  const index = usePlayerStore((s) => s.index);
  const queueLength = usePlayerStore((s) => s.queue.length);
  const { toggle, next, prev } = usePlayerStore.getState();

  const playing = status === 'playing';
  const hasNext = index >= 0 && index < queueLength - 1;

  // A letra é buscada quando a faixa de fato começa a tocar (não a cada troca rápida de faixa).
  useEffect(() => {
    if (playing && track) useLyricsStore.getState().load(track);
  }, [playing, track]);

  // App reaberto com a música ainda na TV: volta a controlá-la.
  useEffect(() => {
    useCastStore.getState().resume();
  }, []);

  return (
    <>
      <LyricsPanel />
      <CastDialog />
      <footer data-player-bar className="fixed inset-x-0 bottom-0 z-20 border-t border-surface-600 bg-surface-800/95 backdrop-blur">
        <Notice />
        <div className="mx-auto grid max-w-screen-2xl grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-4 md:h-20 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] md:grid-rows-[auto_auto] md:content-center xl:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,1fr)]">
          {/* Faixa atual */}
          <div className="flex h-16 min-w-0 items-center gap-3 md:row-span-2">
            {track ? (
              <>
                <Artwork track={track} className="h-12 w-12 shrink-0 rounded md:h-14 md:w-14" />
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold">{track.title}</p>
                  <p className="truncate text-xs text-zinc-400">{track.artist}</p>
                  <Origin track={track} />
                </div>
                <span className="hidden shrink-0 md:block">
                  <AddToPlaylist track={track} variant="bar" />
                </span>
              </>
            ) : (
              <p className="text-sm text-zinc-500">Nada tocando</p>
            )}
          </div>

          {/* Controles */}
          <div className="flex items-center justify-center gap-5">
            <button type="button" onClick={() => prev()} disabled={!track} className="text-zinc-400 transition hover:text-white disabled:opacity-30" aria-label="Anterior">
              <PrevIcon />
            </button>
            <button
              type="button"
              onClick={() => toggle()}
              disabled={!track && !queueLength}
              className="flex h-10 w-10 items-center justify-center rounded-full bg-white text-black transition hover:scale-105 disabled:opacity-30"
              aria-label={playing ? 'Pausar' : 'Tocar'}
            >
              {status === 'loading' || status === 'offline' ? <Spinner /> : playing ? <PauseIcon /> : <PlayIcon className="translate-x-px" />}
            </button>
            <button type="button" onClick={() => next()} disabled={!hasNext} className="text-zinc-400 transition hover:text-white disabled:opacity-30" aria-label="Próxima">
              <NextIcon />
            </button>
          </div>

          <div className="col-span-2 md:col-span-1 md:col-start-2 md:mt-1">
            <Seekbar />
          </div>

          {/* Botões da faixa + volume */}
          <div className="col-span-2 flex h-12 items-center md:col-span-1 md:col-start-3 md:row-span-2 md:row-start-1 md:h-auto md:justify-end md:gap-3">
            <Visualizer className="hidden h-10 w-24 xl:block" />
            {track && (
              <span className="flex flex-1 justify-center md:hidden">
                <AddToPlaylist track={track} variant="bar" />
              </span>
            )}
            <SendButton track={track} />
            <CastButton />
            <LyricsButton track={track} />
            <DancerButton track={track} />
            {HAS_VOLUME_CONTROL && (
              <span className="hidden md:block">
                <Volume />
              </span>
            )}
          </div>
        </div>
      </footer>
    </>
  );
}
