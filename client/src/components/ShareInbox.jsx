import { useEffect } from 'react';
import { useShareStore } from '../store/shareStore';
import { formatTime } from '../lib/format';
import Artwork from './Artwork';
import Modal, { btnPrimary } from './Modal';

const btn = 'rounded-full px-5 py-2 text-sm font-semibold text-white transition disabled:opacity-40';
const btnAccept = `${btn} bg-green-600 hover:bg-green-500`;
const btnDecline = `${btn} bg-red-600 hover:bg-red-500`;

/** Agora não / Quero ouvir. */
function Answer({ onAnswer, disabled }) {
  return (
    <div className="mt-5 flex flex-wrap justify-center gap-2">
      <button type="button" disabled={disabled} onClick={() => onAnswer(false)} className={btnDecline}>
        🙅 Agora não
      </button>
      <button type="button" data-autofocus disabled={disabled} onClick={() => onAnswer(true)} className={btnAccept}>
        🎶 Quero ouvir!
      </button>
    </div>
  );
}

function PlaylistInvite({ share }) {
  const busy = useShareStore((s) => s.busy);
  const { respond } = useShareStore.getState();
  return (
    <Modal labelledBy="share-invite-title">
      <div className="text-center">
        <div aria-hidden="true" className="mb-3 text-3xl tracking-[0.3em]">
          🎸🥁🎤🎹🎺
        </div>
        <h2 id="share-invite-title" className="mb-2 text-lg font-semibold text-white">
          Bora ouvir junto?
        </h2>
        <p>
          O usuário <strong className="text-white">{share.senderName}</strong> quer compartilhar a lista dele com você.
        </p>
        <p className="mt-1 text-zinc-400">
          “{share.playlistName}” · {share.trackCount} {share.trackCount === 1 ? 'faixa' : 'faixas'}
        </p>
        <Answer disabled={busy} onAnswer={(accept) => respond(share, accept)} />
      </div>
    </Modal>
  );
}

/** Músicas avulsas: todas as que a mesma pessoa mandou, numa janela só. */
function TrackInvite({ shares }) {
  const { respondTracks } = useShareStore.getState();
  const [{ senderName, track }] = shares;
  const one = shares.length === 1;
  return (
    <Modal labelledBy="share-track-title">
      <div className="text-center">
        <h2 id="share-track-title" className="mb-4 text-base font-normal">
          <span aria-hidden="true">🎧 </span>
          <strong className="text-white">{senderName}</strong> te mandou {one ? 'uma música' : `${shares.length} músicas`}!
        </h2>
        {one ? (
          <>
            <Artwork track={track} className="mx-auto aspect-video w-48 rounded-lg" />
            <p className="mt-3 break-words font-semibold text-white">{track.title}</p>
            <p className="mt-0.5 text-zinc-400">
              {[track.artist, track.duration && formatTime(track.duration)].filter(Boolean).join(' · ')}
            </p>
          </>
        ) : (
          <ul className="max-h-60 space-y-2 overflow-y-auto text-left">
            {shares.map((s) => (
              <li key={s.id} className="flex items-center gap-3">
                <Artwork track={s.track} className="h-9 w-16 shrink-0 rounded" />
                <span className="min-w-0">
                  <span className="block truncate font-semibold text-white">{s.track.title}</span>
                  <span className="block truncate text-xs text-zinc-400">{s.track.artist}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
        <Answer onAnswer={(accept) => respondTracks(shares, accept)} />
        <p className="mt-4 text-xs text-zinc-500">Gostou? O “+” da barra do player guarda numa playlist.</p>
      </div>
    </Modal>
  );
}

/** Resposta a um envio, para quem enviou. `what`: "sua Lista", "sua música"... */
function Outcome({ accepted, name, what, title, onClose }) {
  return (
    <Modal labelledBy="share-outcome-title">
      <div className="text-center">
        <div aria-hidden="true" className="mb-2 text-5xl">
          {accepted ? '🤩' : '🤷'}
        </div>
        <h2 id="share-outcome-title" className="mb-1 text-base font-normal">
          {accepted ? 'Oba, ' : ''}
          <strong className="text-white">{name}</strong> {accepted ? `aceitou ${what}!` : `recusou ${what}.`}
        </h2>
        <p className="mb-5 break-words text-zinc-400">{title}</p>
        <button type="button" data-autofocus onClick={onClose} className={btnPrimary}>
          OK
        </button>
      </div>
    </Modal>
  );
}

/**
 * Avisos de compartilhamento que ficam na tela até o usuário responder (sem Esc nem clique
 * fora): primeiro os convites recebidos (Quero ouvir/Agora não), depois as respostas aos enviados (OK).
 */
export default function ShareInbox() {
  const { incoming, outcomes, incomingTracks, trackOutcomes } = useShareStore();
  const { acknowledge, acknowledgeTracks } = useShareStore.getState();

  useEffect(() => {
    useShareStore.getState().start();
    return () => useShareStore.getState().stop();
  }, []);

  if (incoming.length) return <PlaylistInvite key={incoming[0].id} share={incoming[0]} />;

  if (incomingTracks.length) {
    const { senderId } = incomingTracks[0];
    return <TrackInvite key={senderId} shares={incomingTracks.filter((s) => s.senderId === senderId)} />;
  }

  if (outcomes.length) {
    const [outcome] = outcomes;
    return (
      <Outcome
        key={outcome.id}
        accepted={outcome.status === 'accepted'}
        name={outcome.recipientName}
        what="sua Lista"
        title={`“${outcome.playlistName}”`}
        onClose={() => acknowledge(outcome)}
      />
    );
  }

  if (trackOutcomes.length) {
    const { recipientId, recipientName, status } = trackOutcomes[0];
    const same = trackOutcomes.filter((o) => o.recipientId === recipientId && o.status === status);
    return (
      <Outcome
        key={`${recipientId}:${status}`}
        accepted={status === 'accepted'}
        name={recipientName}
        what={same.length === 1 ? 'sua música' : `${same.length} músicas suas`}
        title={same.map((o) => `“${o.title}”`).join(', ')}
        onClose={() => acknowledgeTracks(same)}
      />
    );
  }

  return null;
}
