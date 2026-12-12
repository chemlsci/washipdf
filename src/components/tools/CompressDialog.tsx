/**
 * 圧縮の設定。保存時に適用される。
 * 何を残したいかは人によって違うので、圧縮のしかたを並べ、それぞれで保存したときの大きさの見積もりを横に出して選んでもらう。
 */
import { useEffect, useRef, useState } from "react";
import type { CompressSettings, CompressStats } from "@/lib/compress";
import { useT } from "@/lib/i18n";
import { Dialog } from "../Dialog";
import { PreviewPane } from "./PreviewPane";

export const formatBytes = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export type CompressMode = "keep" | "near" | "images" | "mrc" | "bilevel" | "raster";
export const COMPRESS_MODES: CompressMode[] = ["keep", "near", "images", "mrc", "bilevel", "raster"];

export function modeOf(c: CompressSettings): CompressMode {
  if (c.rasterize) return "raster";
  if (c.keepImages) return "keep";
  if (c.bilevel) return "bilevel";
  if (c.mrc) return "mrc";
  if (c.near) return "near";
  return "images";
}

export function withMode(c: CompressSettings, m: CompressMode): CompressSettings {
  return { ...c, keepImages: m === "keep", near: m === "near", bilevel: m === "bilevel", mrc: m === "mrc", rasterize: m === "raster" };
}

export function CompressDialog({
  compress,
  sourceBytes,
  estimate,
  previewPage,
  pageCount = 0,
  onApply,
  onClose,
}: {
  compress: CompressSettings;
  sourceBytes: number;
  estimate?: (c: CompressSettings) => Promise<{ after: number; stats: CompressStats }>;
  /** 設定 c で pageIndex のページだけを組み立てる（適用前に見た目を確かめる） */
  previewPage?: (c: CompressSettings, pageIndex: number) => Promise<Uint8Array>;
  pageCount?: number;
  onApply: (c: CompressSettings) => void;
  onClose: () => void;
}) {
  const t = useT();
  // この画面を開くのは圧縮したいとき：開いたら「保存時に圧縮する」をオンにしておく（オフのまま［適用］を押しても何も起きないため）
  const [v, setV] = useState<CompressSettings>({ ...compress, enabled: true });
  const mode = modeOf(v);
  // それぞれのしかたで保存したときの大きさ（選んでいるものから順に、1 つずつ試算する）
  const [sizes, setSizes] = useState<Partial<Record<CompressMode, number | "busy">>>({});
  const run = useRef(0);
  useEffect(() => {
    if (!estimate || !v.enabled) {
      setSizes({});
      return;
    }
    const id = ++run.current;
    setSizes(Object.fromEntries(COMPRESS_MODES.map((m) => [m, "busy"])));
    const order = [mode, ...COMPRESS_MODES.filter((m) => m !== mode)];
    const tm = setTimeout(async () => {
      for (const m of order) {
        if (run.current !== id) return;
        try {
          const r = await estimate(withMode(v, m));
          if (run.current !== id) return;
          setSizes((s) => ({ ...s, [m]: r.after }));
        } catch {
          if (run.current === id) setSizes((s) => ({ ...s, [m]: undefined }));
        }
      }
    }, 400);
    // 画面を閉じたとき・指定を変えたときは、残りの試算をやめる（閉じたあとに裏で重い計算を続けない）
    return () => {
      clearTimeout(tm);
      if (run.current === id) run.current++;
    };
    // 大きさが変わるのは、解像度・品質・灰色の指定を変えたときだけ（選ぶしかたを変えても、試算はやり直さない）
  }, [estimate, v.enabled, v.dpi, v.quality, v.grayscale, v.rasterDpi, v.rasterQuality]);
  // どのしかたでも、適用する前に見た目を確かめられるようにする
  const showPreview = !!previewPage && pageCount > 0 && v.enabled;
  const sizeText = (m: CompressMode) => {
    const s = sizes[m];
    if (s === "busy") return t("compress.size.busy");
    if (typeof s !== "number") return "";
    const pct = Math.round((1 - s / sourceBytes) * 100);
    return pct > 0 ? t("compress.size.saved", { size: formatBytes(s), percent: pct }) : formatBytes(s);
  };
  return (
    <Dialog
      title={t("tool.compress")}
      onClose={onClose}
      wide={showPreview}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            className="btn primary"
            onClick={() => {
              onApply(v);
              onClose();
            }}
          >
            {t("stamp.apply")}
          </button>
        </>
      }
    >
      <div className={showPreview ? "with-preview" : undefined}>
        <div className="with-preview-form">
          <p className="note">{t("compress.sourceSize", { size: formatBytes(sourceBytes) })}</p>
          <label className="checkbox">
            <input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> {t("compress.enable")}
          </label>
          <fieldset className="group compress-modes" disabled={!v.enabled}>
            <legend>{t("compress.how")}</legend>
            {COMPRESS_MODES.map((m) => (
              <label key={m} className={`compress-mode ${mode === m ? "on" : ""}`} data-mode={m}>
                <input type="radio" name="compress-mode" checked={mode === m} onChange={() => setV(withMode(v, m))} />
                <span className="compress-mode-text">
                  <b>{t(`compress.mode.${m}`)}</b>
                  <span>{t(`compress.mode.${m}.desc`)}</span>
                </span>
                <span className="compress-mode-size" aria-live="polite">
                  {sizeText(m)}
                </span>
              </label>
            ))}
          </fieldset>
          <fieldset className="group" disabled={!v.enabled || mode === "keep" || mode === "bilevel"}>
            {mode === "images" && (
              <>
                <label className="field">
                  <span>{t("compress.dpi")}</span>
                  <select value={v.dpi} onChange={(e) => setV({ ...v, dpi: parseInt(e.target.value, 10) })}>
                    {[72, 96, 150, 200, 300].map((d) => (
                      <option key={d} value={d}>
                        {d} dpi{d === 150 ? ` (${t("compress.recommended")})` : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>
                    {t("compress.quality")} {Math.round(v.quality * 100)}
                  </span>
                  <input type="range" min={30} max={95} step={5} value={Math.round(v.quality * 100)} onChange={(e) => setV({ ...v, quality: parseInt(e.target.value, 10) / 100 })} />
                </label>
              </>
            )}
            {mode === "raster" && (
              <>
                <label className="field">
                  <span>{t("compress.pageDpi")}</span>
                  <select value={v.rasterDpi ?? 150} onChange={(e) => setV({ ...v, rasterDpi: parseInt(e.target.value, 10) })}>
                    {[72, 96, 150, 200, 300].map((d) => (
                      <option key={d} value={d}>
                        {d} dpi{d === 150 ? ` (${t("compress.recommended")})` : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>
                    {t("compress.quality")} {Math.round((v.rasterQuality ?? 0.8) * 100)}
                  </span>
                  <input type="range" min={30} max={95} step={5} value={Math.round((v.rasterQuality ?? 0.8) * 100)} onChange={(e) => setV({ ...v, rasterQuality: parseInt(e.target.value, 10) / 100 })} />
                </label>
              </>
            )}
            {mode !== "keep" && mode !== "bilevel" && (
              <label className="checkbox">
                <input type="checkbox" checked={v.grayscale} onChange={(e) => setV({ ...v, grayscale: e.target.checked })} /> {t("compress.grayscale")}
              </label>
            )}
          </fieldset>
          <p className="note">{t("compress.note")}</p>
        </div>
        {showPreview && <PreviewPane build={(n) => previewPage(v, n)} pageCount={pageCount} deps={[v.dpi, v.quality, v.grayscale, mode, v.rasterDpi, v.rasterQuality]} zoomable />}
      </div>
    </Dialog>
  );
}
