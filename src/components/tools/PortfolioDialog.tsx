/**
 * ポートフォリオ（複数のファイルをまとめた PDF）の中身の一覧。PDF は開いて読んだり書き換えたりでき、ほかのファイルは取り出せる。
 * 表紙のページ（「Acrobat で開いてください」）しか表示されない PDF を開いたときに出す。
 */
import { useMemo, useState } from "react";
import { displayName } from "@/lib/fileName";
import { useT } from "@/lib/i18n";
import type { PortfolioEntry } from "@/lib/portfolio";
import { downloadBlob } from "@/lib/zip";
import { Dialog } from "../Dialog";
import { Icon } from "../Icon";
import { formatBytes } from "./CompressDialog";

export function PortfolioDialog({ name, entries, onOpen, onClose }: { name: string; entries: PortfolioEntry[]; onOpen: (picked: PortfolioEntry[]) => void; onClose: () => void }) {
  const t = useT();
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const groups = useMemo(() => {
    const m = new Map<string, number[]>();
    entries.forEach((e, i) => m.set(e.folder, [...(m.get(e.folder) ?? []), i]));
    return [...m];
  }, [entries]);
  const toggle = (i: number) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(i)) n.delete(i);
      else n.add(i);
      return n;
    });
  const pdfCount = entries.filter((e) => e.isPdf).length;
  return (
    <Dialog
      title={t("portfolio.title")}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>
            {t("common.close")}
          </button>
          <button
            className="btn primary"
            disabled={!picked.size}
            onClick={() => {
              onOpen([...picked].sort((a, b) => a - b).map((i) => entries[i]));
              onClose();
            }}
          >
            {t("portfolio.openSelected", { n: picked.size })}
          </button>
        </>
      }
    >
      <p className="note">{t("portfolio.lead", { name: displayName(name), n: entries.length, pdf: pdfCount })}</p>
      <div className="attach-list portfolio-list">
        {groups.map(([folder, idx]) => (
          <div key={folder} className="portfolio-folder">
            <h4>
              <Icon name="folder" /> {folder || t("portfolio.root")}
            </h4>
            {idx.map((i) => {
              const e = entries[i];
              return (
                <div key={i} className="attach-row">
                  {e.isPdf ? <input type="checkbox" checked={picked.has(i)} onChange={() => toggle(i)} aria-label={displayName(e.name)} /> : <Icon name="paperclip" />}
                  <div className="attach-body">
                    <b>{displayName(e.name)}</b>
                    <small>{formatBytes(e.bytes.length)}</small>
                  </div>
                  {e.isPdf && (
                    <button
                      className="btn small"
                      onClick={() => {
                        onOpen([e]);
                        onClose();
                      }}
                    >
                      {t("portfolio.open")}
                    </button>
                  )}
                  {/* 中身の種類は信用しない：必ず中身の分からないファイルとして取り出す（名前は downloadBlob が無害化する） */}
                  <button className="icon-btn" title={t("attach.download")} onClick={() => downloadBlob(new Blob([e.bytes as BlobPart], { type: "application/octet-stream" }), e.name)}>
                    <Icon name="download" />
                  </button>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {entries.some((e) => !e.isPdf) && <p className="note">{t("portfolio.notPdf")}</p>}
    </Dialog>
  );
}
