"use client";

// Slack-style text snippet card: title, "Plain Text · N lines", line-numbered
// monospace body (first 10 lines, Expand for the rest), copy + download.
// Content is fetched once the card is on screen and cached per URL.

import { memo, useEffect, useRef, useState } from "react";
import { Check, Copy, Download } from "lucide-react";

import type { FileInfo } from "@/lib/backend/types";

const PREVIEW_LINES = 10;
const MAX_BYTES = 256 * 1024;
const textCache = new Map<string, string>();

const kindLabel = (f: FileInfo) =>
  f.contentType === "application/json" ? "JSON" : /\.md$/i.test(f.name) ? "Markdown" : "Plain Text";

export const SnippetCard = memo(({ file }: { file: FileInfo }) => {
  const box = useRef<HTMLDivElement>(null);
  const [text, setText] = useState<string | null>(() => textCache.get(file.url) ?? null);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (text !== null || !box.current) return;
    let live = true;
    const io = new IntersectionObserver(([e]) => {
      if (!e.isIntersecting) return;
      io.disconnect();
      fetch(file.url, { credentials: "include" })
        .then((r) => (r.ok ? r.text() : Promise.reject()))
        .then((t) => {
          textCache.set(file.url, t);
          if (live) setText(t);
        })
        .catch(() => live && setText(""));
    });
    io.observe(box.current);
    return () => {
      live = false;
      io.disconnect();
    };
  }, [file.url, text]);

  const lines = (text ?? "").replace(/\n$/, "").split("\n");
  const shown = open ? lines : lines.slice(0, PREVIEW_LINES);
  const more = lines.length - PREVIEW_LINES;
  const title = file.name.replace(/\.txt$/i, "");

  return (
    <div
      ref={box}
      data-snippet
      className="group/snip mt-1 w-full max-w-[600px] overflow-hidden rounded-lg border border-[#dddddd] bg-white"
    >
      <div className="flex items-center gap-2 px-3 pb-1.5 pt-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-bold text-[#1d1c1d]">{title}</div>
          <div className="text-[12px] text-[#616061]">
            {kindLabel(file)}
            {text !== null && ` · ${lines.length} ${lines.length === 1 ? "line" : "lines"}`}
          </div>
        </div>
        <button
          type="button"
          aria-label="Copy snippet"
          title="Copy"
          disabled={!text}
          onClick={() => {
            void navigator.clipboard.writeText(text ?? "").then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
          className="flex size-7 items-center justify-center rounded text-[#616061] opacity-0 hover:bg-[#f8f8f8] group-hover/snip:opacity-100"
        >
          {copied ? <Check className="size-4 text-[#007a5a]" /> : <Copy className="size-4" />}
        </button>
        <a
          href={file.url}
          download={file.name}
          aria-label="Download snippet"
          title="Download"
          className="flex size-7 items-center justify-center rounded text-[#616061] opacity-0 hover:bg-[#f8f8f8] group-hover/snip:opacity-100"
        >
          <Download className="size-4" />
        </a>
      </div>
      <div className="max-h-[480px] overflow-auto border-t border-[#dddddd] bg-[#f8f8f8] py-2 font-mono text-[12px] leading-[18px] text-[#1d1c1d]">
        {text === null ? (
          <div className="px-3 text-[#616061]">Loading…</div>
        ) : file.size > MAX_BYTES && !open ? null : (
          <table className="border-collapse">
            <tbody>
              {shown.map((l, i) => (
                <tr key={i}>
                  <td className="select-none pl-3 pr-3 text-right align-top text-[#1d1c1d]/40">{i + 1}</td>
                  <td className="whitespace-pre pr-3">{l || " "}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {more > 0 && (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="w-full border-t border-[#dddddd] py-1.5 text-[13px] font-bold text-[#1264a3] hover:bg-[#f8f8f8]"
        >
          {open ? "Collapse" : `Expand (${more} more ${more === 1 ? "line" : "lines"})`}
        </button>
      )}
    </div>
  );
});
SnippetCard.displayName = "SnippetCard";
