"use client";

// Slack's Files browser: search by name, filter by type, images as thumbnails,
// everything else as a coloured type tile.

import { useState } from "react";
import Link from "next/link";
import { FileImage, Search } from "lucide-react";

import { EmptyState } from "@/components/feed/page-shell";
import { formatWhen, messageHref } from "@/components/feed/message-card";
import { fileKind, formatSize } from "@/components/file-card";
import { useFiles } from "@/features/extra/api";
import type { Id } from "@/lib/backend/types";
import { smallPicture } from "@/lib/picture";
import { cn } from "@/lib/utils";

type Item = { name: string; contentType: string; isImage?: boolean };

const isImage = (f: Item) => f.isImage ?? f.contentType.startsWith("image/");

const FILTERS: { key: string; label: string; test: (f: Item) => boolean }[] = [
  { key: "all", label: "All files", test: () => true },
  { key: "images", label: "Images", test: isImage },
  { key: "pdf", label: "PDFs", test: (f) => fileKind(f).label === "PDF" },
  {
    key: "docs",
    label: "Documents",
    test: (f) => ["Word Document", "Plain Text"].includes(fileKind(f).label),
  },
  { key: "sheets", label: "Spreadsheets", test: (f) => fileKind(f).label === "Spreadsheet" },
  { key: "slides", label: "Presentations", test: (f) => fileKind(f).label === "Presentation" },
  {
    key: "other",
    label: "Other",
    test: (f) => !isImage(f) && ["File", "Zip"].includes(fileKind(f).label),
  },
];

export const FilesGrid = ({ workspaceId, channelId }: { workspaceId: Id<"workspaces">; channelId?: Id<"channels"> }) => {
  const { data, isLoading } = useFiles({ workspaceId, channelId });
  const [filter, setFilter] = useState("all");
  const [term, setTerm] = useState("");

  if (!isLoading && (data?.length ?? 0) === 0) {
    return (
      <EmptyState
        icon={<FileImage className="size-8" />}
        title="No files yet"
        text="Files and images shared in messages will appear here."
      />
    );
  }

  const active = FILTERS.find((f) => f.key === filter) ?? FILTERS[0];
  const q = term.trim().toLowerCase();
  const shown = (data ?? []).filter(
    (f) =>
      active.test(f) &&
      (!q || f.name.toLowerCase().includes(q) || (f.author?.name ?? "").toLowerCase().includes(q))
  );
  // only offer filters that match something (plus "All")
  const filters = FILTERS.filter((f) => f.key === "all" || (data ?? []).some(f.test));

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 px-5 pt-4">
        <label className="flex h-8 w-60 items-center gap-1.5 rounded-md border border-[#868686]/50 px-2 focus-within:border-[#1264a3]">
          <Search className="size-3.5 text-[#616061]" />
          <input
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            placeholder="Search files"
            aria-label="Search files"
            className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
          />
        </label>
        {filters.map((f) => (
          <button
            key={f.key}
            onClick={() => setFilter(f.key)}
            aria-pressed={filter === f.key}
            className={cn(
              "h-8 rounded-full border px-3 text-[13px] font-semibold",
              filter === f.key
                ? "border-[#1264a3] bg-[#e8f5fa] text-[#1264a3]"
                : "border-[#dddddd] bg-white text-[#1d1c1d] hover:bg-[#f8f8f8]"
            )}
          >
            {f.label}
          </button>
        ))}
      </div>
      {shown.length === 0 && !isLoading ? (
        <p className="px-5 py-10 text-center text-[15px] text-[#616061]">
          No {active.key === "all" ? "files" : active.label.toLowerCase()} {q ? `matching “${term.trim()}”` : "here"}.
        </p>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-4 p-5">
          {shown.map((f) => {
            const kind = fileKind(f);
            return (
              <Link
                key={f.messageId}
                href={messageHref(workspaceId, f.location, { _id: f.messageId })}
                data-file-kind={isImage(f) ? "image" : kind.label}
                className="overflow-hidden rounded-lg border bg-white transition hover:shadow-md"
              >
                {isImage(f) ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={smallPicture(f.url, 720)} alt={f.name} loading="lazy" className="h-36 w-full bg-gray-100 object-cover" />
                ) : (
                  <div className="flex h-36 w-full flex-col items-center justify-center gap-2 bg-[#f8f8f8]">
                    <span
                      className="flex size-12 items-center justify-center rounded-lg text-white"
                      style={{ backgroundColor: kind.color }}
                    >
                      <kind.Icon className="size-6" />
                    </span>
                    <span className="text-[12px] text-[#616061]">
                      {kind.label}
                      {f.size ? ` · ${formatSize(f.size)}` : ""}
                    </span>
                  </div>
                )}
                <div className="p-2 text-xs">
                  <p className="truncate font-semibold text-[#1d1c1d]">{f.name || f.author?.name}</p>
                  <p className="truncate text-muted-foreground">
                    {f.author?.name} · {f.location.label} · {formatWhen(f.time)}
                  </p>
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
};
