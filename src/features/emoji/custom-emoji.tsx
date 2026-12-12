"use client";

// Workspace custom emoji, like Slack's ":acmecorp:".
// useCustomEmoji → { name: url } for rendering; the dialog adds/removes them.

import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Trash2 } from "lucide-react";

import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import { uploadFile } from "@/lib/backend/upload";
import type { Id } from "@/lib/backend/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { usePermissions } from "@/features/governance/api";

export type CustomEmoji = { name: string; url: string; createdBy: string; createdByName?: string; createdAt: number };

const NONE: CustomEmoji[] = [];
export const useCustomEmojiList = (workspaceId: Id<"workspaces">) =>
  (useQuery(api.emoji.list, { workspaceId }) as CustomEmoji[] | undefined) ?? NONE;

/** name → image url */
export function useCustomEmoji(workspaceId: Id<"workspaces">) {
  const list = useCustomEmojiList(workspaceId);
  return useMemo(() => Object.fromEntries(list.map((e) => [e.name, e.url])) as Record<string, string>, [list]);
}

/** ":name:" reaction / text value → custom emoji name, if it is one */
export const customName = (v: string) => /^:([a-z0-9_-]+):$/.exec(v)?.[1] ?? null;

export function CustomEmojiDialog({
  workspaceId,
  open,
  onOpenChange,
}: {
  workspaceId: Id<"workspaces">;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const list = useCustomEmojiList(workspaceId);
  const { data: me } = useCurrentMember({ workspaceId });
  const { can } = usePermissions(workspaceId);
  const add = useMutation(api.emoji.add);
  const remove = useMutation(api.emoji.remove);
  const getUrl = useMutation(api.upload.generateUploadURL);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const preview = useMemo(() => (file ? URL.createObjectURL(file) : null), [file]);

  const pick = (f: File | null) => {
    setFile(f);
    if (f && !name) setName(f.name.replace(/\.[^.]+$/, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 40));
  };

  const save = async () => {
    if (!file || !name) return;
    setBusy(true);
    try {
      const fileId = await uploadFile(await getUrl({}), file);
      const n = await add({ workspaceId, name, fileId: fileId as string });
      toast.success(`:${n}: added`);
      setFile(null);
      setName("");
      if (input.current) input.current.value = "";
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't add emoji");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[520px]" data-custom-emoji-dialog>
        <DialogHeader>
          <DialogTitle>Add custom emoji</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-[#616061]">
          Square images work best (128×128 px). PNG, JPG, GIF or WebP.
        </p>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => input.current?.click()}
            className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-dashed border-[#1d1c1d]/30 bg-[#f8f8f8] text-xs text-[#616061] hover:border-[#1264a3]"
            aria-label="Upload image"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {preview ? <img src={preview} alt="" className="size-full object-contain" /> : "Upload"}
          </button>
          <input
            ref={input}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="hidden"
            data-emoji-file
            onChange={(e) => pick(e.target.files?.[0] ?? null)}
          />
          <label className="flex-1 text-sm font-bold text-[#1d1c1d]">
            Name
            <div className="mt-1 flex items-center rounded-md border border-input px-2 focus-within:border-[#1264a3]">
              <span className="text-[#616061]">:</span>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ""))}
                placeholder="acmecorp"
                maxLength={40}
                className="border-0 px-1 shadow-none focus-visible:ring-0"
                aria-label="Emoji name"
              />
              <span className="text-[#616061]">:</span>
            </div>
          </label>
        </div>
        <div className="flex justify-end">
          <Button onClick={save} disabled={!file || !name || busy} className="bg-[#007a5a] text-white hover:bg-[#148567]">
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
        {list.length > 0 && (
          <div className="mt-2 max-h-[240px] overflow-y-auto border-t pt-2">
            {list.map((e) => (
              <div key={e.name} className="flex items-center gap-3 rounded px-1 py-1.5 hover:bg-[#f8f8f8]">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={e.url} alt={`:${e.name}:`} className="size-6 object-contain" />
                <span className="flex-1 text-sm font-bold">:{e.name}:</span>
                <span className="text-xs text-[#616061]">{e.createdByName}</span>
                {(e.createdBy === me?._id || can("manage_emoji")) && (
                  <button
                    type="button"
                    aria-label={`Remove :${e.name}:`}
                    onClick={() =>
                      remove({ workspaceId, name: e.name }).catch(() => toast.error("Couldn't remove emoji"))
                    }
                    className="flex size-7 items-center justify-center rounded text-[#616061] hover:bg-white hover:text-[#e01e5a]"
                  >
                    <Trash2 className="size-4" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
