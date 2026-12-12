"use client";

// Slack-style optimistic sending: the composer clears at once, the message
// shows up greyed out right away, and turns normal when the server has it.
// If it fails it stays with "Not delivered · Retry · Delete".

import { useCallback, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { api } from "@/lib/backend/api";
import { useMutation } from "@/lib/backend/react";
import { uploadFile } from "@/lib/backend/upload";
import type { Id } from "@/lib/backend/types";
import { useGenerateUploadUrl } from "@/features/upload/api/use-generate-upload-url";
import { describeTime } from "@/lib/when";

export type Target = {
  workspaceId: Id<"workspaces">;
  channelId?: Id<"channels">;
  conversationId?: Id<"conversations">;
  parentMessageId?: Id<"messages">;
};

export type PendingMessage = {
  tempId: string;
  key: string;
  body: string;
  file: File | null;
  /** object URL for image previews */
  preview?: string;
  createdAt: number;
  status: "sending" | "failed";
  /** id from the server once created; the row hides when the list has it */
  realId?: string;
  target: Target;
  /** thread reply that is also sent to the channel */
  broadcast?: boolean;
};

export const targetKey = (t: { channelId?: string; conversationId?: string; parentMessageId?: string }) =>
  t.parentMessageId ? `t:${t.parentMessageId}` : t.conversationId ? `d:${t.conversationId}` : `c:${t.channelId ?? ""}`;

let items: PendingMessage[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const set = (next: PendingMessage[]) => {
  items = next;
  emit();
};
const patch = (tempId: string, p: Partial<PendingMessage>) =>
  set(items.map((m) => (m.tempId === tempId ? { ...m, ...p } : m)));
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

const EMPTY: PendingMessage[] = [];
let cache: { key: string; src: PendingMessage[]; out: PendingMessage[] } | null = null;
const selectKey = (key: string) => {
  if (cache && cache.key === key && cache.src === items) return cache.out;
  const out = items.filter((m) => m.key === key);
  cache = { key, src: items, out: out.length ? out : EMPTY };
  return cache.out;
};

export const usePending = (key: string) =>
  useSyncExternalStore(
    subscribe,
    () => selectKey(key),
    () => EMPTY
  );

/** Drop rows the server list already shows. */
export function settlePending(key: string, serverIds: Set<string>) {
  const done = items.filter((m) => m.key === key && m.realId && serverIds.has(m.realId));
  if (!done.length) return;
  done.forEach((m) => {
    if (m.preview) URL.revokeObjectURL(m.preview);
    runners.delete(m.tempId);
  });
  set(items.filter((m) => !done.includes(m)));
}

export function discardPending(tempId: string) {
  runners.delete(tempId);
  const m = items.find((x) => x.tempId === tempId);
  if (m?.preview) URL.revokeObjectURL(m.preview);
  set(items.filter((x) => x.tempId !== tempId));
}

let seq = 0;
const runners = new Map<string, (m: PendingMessage) => Promise<void>>();

/** "Retry" on a message that wasn't delivered. */
export function retryPending(tempId: string) {
  const m = items.find((x) => x.tempId === tempId);
  const run = runners.get(tempId);
  if (!m || !run) return;
  patch(tempId, { status: "sending" });
  void run({ ...m, status: "sending" });
}

/** Returns send() for a channel / DM / thread composer. */
export function useSendMessage(target: Target) {
  const create = useMutation(api.messages.create);
  const { mutate: generateUploadUrl } = useGenerateUploadUrl();

  const run = useCallback(
    async (m: PendingMessage) => {
      try {
        let image: Id<"_storage"> | undefined;
        if (m.file) {
          const url = await generateUploadUrl({}, { throwError: true });
          if (!url) throw new Error("Upload failed");
          image = await uploadFile(url, m.file);
        }
        const id = await create({ ...m.target, body: m.body, image, alsoSendToChannel: m.broadcast || undefined });
        patch(m.tempId, { realId: id ?? undefined, status: "sending" });
        // if the list never shows it (e.g. you navigated away) don't keep it forever
        setTimeout(() => {
          const still = items.find((x) => x.tempId === m.tempId);
          if (still?.realId) discardPending(m.tempId);
        }, 15000);
      } catch (e) {
        patch(m.tempId, { status: "failed" });
        toast.error(e instanceof Error && e.message ? e.message : "Message not delivered");
      }
    },
    [create, generateUploadUrl]
  );

  const send = useCallback(
    ({ body, image, broadcast }: { body: string; image: File | null; broadcast?: boolean }) => {
      const m: PendingMessage = {
        broadcast,
        tempId: `tmp_${Date.now()}_${seq++}`,
        key: targetKey(target),
        body,
        file: image,
        preview: image?.type.startsWith("image/") ? URL.createObjectURL(image) : undefined,
        createdAt: Date.now(),
        status: "sending",
        target,
      };
      set([...items, m]);
      runners.set(m.tempId, run);
      void run(m);
    },
    // target is a fresh object each render; its ids are what matter
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [run, target.workspaceId, target.channelId, target.conversationId, target.parentMessageId]
  );

  const scheduleCreate = useMutation(api.scheduled.create);
  const router = useRouter();
  /** Slack "Schedule message": uploads now, sends at `at`. */
  const schedule = useCallback(
    async ({ body, image }: { body: string; image: File | null }, at: Date) => {
      try {
        let file: Id<"_storage"> | undefined;
        if (image) {
          const uploadTo = await generateUploadUrl({}, { throwError: true });
          if (!uploadTo) throw new Error("Upload failed");
          file = await uploadFile(uploadTo, image);
        }
        await scheduleCreate({ ...target, body, image: file, sendAt: at.getTime() });
        toast.success(`Your message will be sent ${describeTime(at)}`, {
          action: { label: "View", onClick: () => router.push(`/workspace/${target.workspaceId}/drafts?tab=scheduled`) },
        });
        return true;
      } catch (e) {
        toast.error(e instanceof Error && e.message ? e.message : "Couldn't schedule the message");
        return false;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scheduleCreate, generateUploadUrl, router, target.workspaceId, target.channelId, target.conversationId, target.parentMessageId]
  );

  return { send, schedule };
}
