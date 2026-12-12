import { Download, FileArchive, FileAudio, FileSpreadsheet, FileText, FileVideo, Presentation, File as FileIcon } from "lucide-react";
import { AudioClip, VideoClip } from "./media-clip";
import { SnippetCard } from "./snippet-card";
import type { FileInfo } from "@/lib/backend/types";

// Slack-style attachment card: coloured type icon, name, "PDF · 1.2 MB", download.
const KINDS: { test: (ct: string, name: string) => boolean; label: string; color: string; Icon: typeof FileIcon }[] = [
  { test: (ct) => ct.startsWith("audio/"), label: "Audio clip", color: "#4a154b", Icon: FileAudio },
  { test: (ct) => ct.startsWith("video/"), label: "Video clip", color: "#4a154b", Icon: FileVideo },
  { test: (ct) => ct === "application/pdf", label: "PDF", color: "#e01e5a", Icon: FileText },
  { test: (ct, n) => /word|opendocument\.text|rtf/.test(ct) || /\.docx?$/i.test(n), label: "Word Document", color: "#1264a3", Icon: FileText },
  { test: (ct, n) => /sheet|excel|csv/.test(ct) || /\.(xlsx?|csv|ods)$/i.test(n), label: "Spreadsheet", color: "#2bac76", Icon: FileSpreadsheet },
  { test: (ct) => /presentation|powerpoint/.test(ct), label: "Presentation", color: "#e8912d", Icon: Presentation },
  { test: (ct) => ct === "application/zip", label: "Zip", color: "#616061", Icon: FileArchive },
  { test: (ct) => ct.startsWith("text/") || ct === "application/json", label: "Plain Text", color: "#616061", Icon: FileText },
];

export const formatSize = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

export const fileKind = (f: Pick<FileInfo, "contentType" | "name">) =>
  KINDS.find((k) => k.test(f.contentType, f.name)) ?? { label: "File", color: "#616061", Icon: FileIcon };

export const FileCard = ({ file }: { file: FileInfo }) => {
  if (file.contentType.startsWith("audio/")) return <AudioClip file={file} />;
  if (file.contentType.startsWith("video/")) return <VideoClip file={file} />;
  // text snippets (and pasted .txt/.md/.json files) read inline, like Slack
  if ((file.contentType === "text/plain" || file.contentType === "application/json") && file.size <= 256 * 1024)
    return <SnippetCard file={file} />;
  const kind = fileKind(file);
  return (
    <a
      href={file.url}
      download={file.name}
      className="group/file mt-1 flex w-full max-w-[360px] items-center gap-3 rounded-lg border border-[#dddddd] bg-white p-3 hover:border-[#c0c0c0] hover:shadow-sm"
      title={`Download ${file.name}`}
    >
      <span className="flex size-10 shrink-0 items-center justify-center rounded-md text-white" style={{ backgroundColor: kind.color }}>
        <kind.Icon className="size-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-bold text-[#1d1c1d]">{file.name}</span>
        <span className="block text-[13px] text-[#616061]">
          {kind.label} · {formatSize(file.size)}
        </span>
      </span>
      <Download className="size-4 shrink-0 text-[#616061] opacity-0 group-hover/file:opacity-100" />
    </a>
  );
};
