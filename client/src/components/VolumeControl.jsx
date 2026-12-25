import { VolumeIcon } from './Icons';

/**
 * Botão de mudo + barra de volume. `store` diz de quem: `usePlayerStore` (este aparelho) ou
 * `useCastStore` (a TV). Ao alternar entre os dois, use `key`.
 */
export default function VolumeControl({ store: useStore, label = 'Volume', className = 'w-20' }) {
  const volume = useStore((s) => s.volume);
  const muted = useStore((s) => s.muted);
  const { setVolume, toggleMute } = useStore.getState();
  const shown = muted ? 0 : volume;
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={toggleMute}
        className="shrink-0 text-zinc-400 transition hover:text-white"
        aria-label={muted ? 'Ativar som' : 'Silenciar'}
      >
        <VolumeIcon level={volume} muted={muted} />
      </button>
      <input
        type="range"
        className={`range ${className}`}
        min={0}
        max={1}
        step={0.01}
        value={shown}
        style={{ '--pct': `${shown * 100}%` }}
        onChange={(e) => setVolume(Number(e.target.value))}
        aria-label={label}
        title={label}
      />
    </div>
  );
}
