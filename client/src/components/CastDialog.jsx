import { useCastStore } from '../store/castStore';
import Modal, { btnPrimary, btnSecondary } from './Modal';
import VolumeControl from './VolumeControl';
import { CloseIcon } from './Icons';

/** Opções da TV que está tocando: volume, parar ou trazer a música de volta para este aparelho. */
export default function CastDialog() {
  const open = useCastStore((s) => s.dialog);
  const device = useCastStore((s) => s.device);
  const hasVolume = useCastStore((s) => s.hasVolume);
  const { closeDialog, leave } = useCastStore.getState();
  if (!open) return null;

  return (
    <Modal onClose={closeDialog} labelledBy="cast-dialog-title">
      <div className="mb-3 flex items-start justify-between gap-3">
        <h2 id="cast-dialog-title" className="min-w-0 break-words text-lg font-semibold text-white">
          Tocando em {device}
        </h2>
        <button type="button" onClick={closeDialog} aria-label="Fechar" className="-m-1 shrink-0 p-1 text-zinc-400 transition hover:text-white">
          <CloseIcon />
        </button>
      </div>
      <p>A TV segue a fila sozinha: pode bloquear a tela ou sair do app.</p>
      {hasVolume && (
        <div className="mt-5">
          <VolumeControl store={useCastStore} label="Volume da TV" className="flex-1" />
        </div>
      )}
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={() => leave()} className={btnSecondary}>
          Parar na TV
        </button>
        <button type="button" data-autofocus onClick={() => leave({ keepPlaying: true })} className={btnPrimary}>
          Continuar neste aparelho
        </button>
      </div>
    </Modal>
  );
}
