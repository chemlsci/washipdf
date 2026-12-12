import { useSyncExternalStore } from "react";

/**
 * 画面の倍率（devicePixelRatio）。変わったら描き直せるよう、値が変わるたびに知らせる。
 * PWA の窓は、開いたあとで別の倍率の画面に置かれたり、OS の表示の拡大率が遅れて当たったりして、
 * 最初に描いたときの倍率のままだと文字がぼやける。ブラウザーの拡大・縮小（Ctrl ＋ ホイール）でも変わる。
 * 見張りはアプリ全体で 1 つにまとめる（サムネイルが何百あっても増えない）
 */
const listeners = new Set<() => void>();
let current = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
let stop: (() => void) | null = null;

function start() {
  let mq: MediaQueryList | null = null;
  const check = () => {
    const now = window.devicePixelRatio || 1;
    if (mq && now === current) return;
    current = now;
    mq?.removeEventListener("change", check);
    // いまの倍率から外れたら知らせる問い合わせを、倍率が変わるたびに作り直す
    mq = window.matchMedia(`(resolution: ${now}dppx)`);
    mq.addEventListener("change", check);
    for (const l of listeners) l();
  };
  check();
  // 窓の大きさや表示の切り替え（別の画面へ移した直後など）でも確かめ直す。
  // 倍率の変化を知らせないブラウザーもあるので、ときどきも確かめる（値を読むだけで軽い）
  window.addEventListener("resize", check);
  document.addEventListener("visibilitychange", check);
  const tick = setInterval(check, 1500);
  stop = () => {
    clearInterval(tick);
    mq?.removeEventListener("change", check);
    window.removeEventListener("resize", check);
    document.removeEventListener("visibilitychange", check);
    stop = null;
  };
}

function subscribe(l: () => void) {
  listeners.add(l);
  if (!stop) start();
  return () => {
    listeners.delete(l);
    if (!listeners.size) stop?.();
  };
}

export function useDpr(): number {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => 1,
  );
}
