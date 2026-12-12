"use client";

// Slack's bookmarks: links next to the header tabs of a channel or DM.
// "+" adds one (link + optional name); each chip has Edit / Copy link / Remove.

import { useState } from "react";
import { toast } from "sonner";
import { Link2, MoreHorizontal, Plus } from "lucide-react";

import { api, type Bookmark } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

type Target = { channelId?: Id<"channels">; conversationId?: Id<"conversations"> };

const host = (u: string) => {
  try {
    return new URL(u).host.replace(/^www\./, "");
  } catch {
    return u;
  }
};

function BookmarkForm({
  initial,
  submitLabel,
  onSubmit,
}: {
  initial?: { title: string; url: string };
  submitLabel: string;
  onSubmit: (v: { title: string; url: string }) => Promise<void>;
}) {
  const [url, setUrl] = useState(initial?.url ?? "");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!url.trim()) return;
        setBusy(true);
        try {
          await onSubmit({ url: url.trim(), title: title.trim() });
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="text-[13px] font-bold text-[#1d1c1d]">
        Link
        <Input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" className="mt-1" aria-label="Bookmark link" />
      </label>
      <label className="text-[13px] font-bold text-[#1d1c1d]">
        Name <span className="font-normal text-[#616061]">(optional)</span>
        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={url ? host(url) : "e.g. Q4 plan"} className="mt-1" aria-label="Bookmark name" />
      </label>
      <Button type="submit" disabled={!url.trim() || busy} className="self-end bg-[#007a5a] text-white hover:bg-[#148567]">
        {submitLabel}
      </Button>
    </form>
  );
}

const Chip = ({ b }: { b: Bookmark }) => {
  const update = useMutation(api.bookmarks.update);
  const remove = useMutation(api.bookmarks.remove);
  const [editing, setEditing] = useState(false);
  return (
    <div className="group/bm flex max-w-[200px] shrink-0 items-center rounded hover:bg-[#1d1c1d]/[0.06]" data-bookmark>
      <a
        href={b.url}
        target="_blank"
        rel="noopener noreferrer"
        title={`${b.title}\n${b.url}`}
        className="flex min-w-0 items-center gap-1 py-1 pl-1.5 pr-1 text-[13px] text-[#1d1c1d]"
      >
        <Link2 className="size-3.5 shrink-0 text-[#616061]" />
        <span className="truncate">{b.title}</span>
      </a>
      <DropdownMenu modal={false}>
            <DropdownMenuTrigger
              aria-label={`Bookmark options for ${b.title}`}
              className="mr-0.5 hidden size-5 items-center justify-center rounded text-[#616061] hover:bg-[#1d1c1d]/[0.08] group-hover/bm:flex data-[state=open]:flex"
            >
              <MoreHorizontal className="size-3.5" />
            </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-44">
            <DropdownMenuItem onSelect={() => setEditing(true)}>Edit</DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => void navigator.clipboard.writeText(b.url).then(() => toast.success("Link copied"))}
            >
              Copy link
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-[#e01e5a] focus:text-[#e01e5a]"
              onSelect={() => remove({ id: b._id }).catch(() => toast.error("Couldn't remove bookmark"))}
            >
              Remove
            </DropdownMenuItem>
          </DropdownMenuContent>
      </DropdownMenu>
      {/* Slack edits a bookmark in a small modal */}
      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent className="max-w-[420px]">
          <DialogHeader>
            <DialogTitle>Edit bookmark</DialogTitle>
          </DialogHeader>
          <BookmarkForm
            initial={b}
            submitLabel="Save"
            onSubmit={async (v) => {
              try {
                await update({ id: b._id, ...v });
                setEditing(false);
              } catch (e) {
                toast.error(e instanceof Error ? e.message : "Couldn't save");
              }
            }}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
};

export function BookmarksBar({ target, canEdit = true }: { target: Target; canEdit?: boolean }) {
  const list = (useQuery(api.bookmarks.list, target) as Bookmark[] | undefined) ?? [];
  const add = useMutation(api.bookmarks.add);
  const [open, setOpen] = useState(false);
  return (
    <div className="ml-2 flex min-w-0 items-center gap-0.5 overflow-hidden border-l pl-2" data-bookmarks-bar>
      {list.map((b) => (
        <Chip key={b._id} b={b} />
      ))}
      {canEdit && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label="Add a bookmark"
              title="Add a bookmark"
              className="flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-[13px] text-[#616061] hover:bg-[#1d1c1d]/[0.06] hover:text-[#1d1c1d]"
            >
              <Plus className="size-3.5" />
              {list.length === 0 && "Add a bookmark"}
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80">
            <p className="mb-2 text-[15px] font-bold">Add a bookmark</p>
            <BookmarkForm
              submitLabel="Add"
              onSubmit={async (v) => {
                try {
                  await add({ ...target, ...v });
                  setOpen(false);
                } catch (e) {
                  toast.error(e instanceof Error ? e.message : "Couldn't add bookmark");
                }
              }}
            />
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
