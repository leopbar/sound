/**
 * SDK do Google Cast: acha a TV no Wi-Fi e conversa com ela. É um script do Google (liberado na CSP
 * do nginx), baixado só quando faz falta: no primeiro toque no botão da TV ou, se havia uma TV
 * tocando, ao reabrir o app.
 */
const SDK_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
const TIMEOUT_MS = 15_000;

/** O Cast usa a Presentation API: Chrome, Edge e parentes, em página https (ou localhost). */
export const castSupported = () => 'presentation' in navigator;

let loading = null;

/** Falha com a mensagem 'unsupported' se o SDK disser que este navegador não serve. */
export function loadCastSdk() {
  loading ||= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const finish = (fn, arg) => {
      clearInterval(poll);
      clearTimeout(timer);
      fn(arg);
    };
    // O SDK avisa por aqui, mas às vezes antes de o `cast.framework` existir: vale a conferência.
    const poll = setInterval(() => window.cast?.framework && window.chrome?.cast?.isAvailable && finish(resolve), 50);
    const timer = setTimeout(() => finish(reject, new Error('timeout')), TIMEOUT_MS);
    window.__onGCastApiAvailable = (ok) => !ok && finish(reject, new Error('unsupported'));
    script.src = SDK_URL;
    script.onerror = () => finish(reject, new Error('network'));
    document.head.append(script);
  }).catch((err) => {
    loading = null; // o próximo toque tenta de novo
    throw err;
  });
  return loading;
}
