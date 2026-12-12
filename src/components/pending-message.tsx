"use client";

import { useEffect, useMemo } from "react";
import { format } from "date-fns";
import { AlertCircle } from "lucide-react";

import { cn } from "@/lib/utils";
import { discardPending, retryPending, settlePending, usePending, type PendingMessage } from "@/features/messages/pending";
import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar";
import Renderer from "./renderer";
import { FileCard } from "./file-card";

// The row Slack shows for a message you just sent: same layout as a real
// message, greyed out until the server has it, red if it failed.
export const PendingMessageRow = ({
  m,
  compact,
  authorName,
  authorImage,
}: {
  m: PendingMessage;
  compact: boolean;
  authorName: string;
  authorImage?: string;
}) => {
  const failed = m.status === "failed";
  const body = (
    <div className={cn("flex w-full flex-col", !failed && "opacity-50")}>
      <Renderer value={m.body} />
      {m.preview && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={m.preview} alt="" className="mt-1 max-h-[300px] max-w-[360px] rounded-md border object-cover" />
      )}
      {m.file && !m.preview && (
        <FileCard file={{ url: "#", name: m.file.name, contentType: m.file.type, size: m.file.size }} />
      )}
    </div>
  );
  const status = failed && (
    <div className="mt-0.5 flex items-center gap-1.5 text-[13px] text-[#e01e5a]">
      <AlertCircle className="size-3.5" />
      <span>Not delivered.</span>
      <button className="font-bold text-[#1264a3] hover:underline" onClick={() => retryPending(m.tempId)}>
        Retry
      </button>
      <span className="text-[#616061]">·</span>
      <button className="font-bold text-[#1264a3] hover:underline" onClick={() => discardPending(m.tempId)}>
        Delete
      </button>
    </div>
  );

  if (compact) {
    return (
      <div className="group relative flex flex-col px-5 py-1 hover:bg-[#f8f8f8]" data-pending={m.status}>
        <div className="flex items-start gap-2">
          <span className="w-[40px] shrink-0 text-center text-xs leading-[22px] text-muted-foreground opacity-0 group-hover:opacity-100">
            {format(m.createdAt, "hh:mm")}
          </span>
          <div className="flex w-full flex-col">
            {body}
            {status}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="group relative flex flex-col px-5 pb-1 pt-2 hover:bg-[#f8f8f8]" data-pending={m.status}>
      <div className="flex items-start gap-2">
        <Avatar>
          <AvatarImage src={authorImage} />
          <AvatarFallback>{authorName.charAt(0).toUpperCase()}</AvatarFallback>
        </Avatar>
        <div className="flex w-full flex-col overflow-hidden">
          <div className="text-sm">
            <span className="font-bold text-primary">{authorName}</span>
            <span>&nbsp;&nbsp;</span>
            <span className="text-xs text-muted-foreground">{format(m.createdAt, "h:mm a")}</span>
          </div>
          {body}
          {status}
        </div>
      </div>
    </div>
  );
};

/**
 * Rows for messages being sent to `pendingKey`, placed at the bottom of a
 * flex-col-reverse list (so render it before the real messages).
 */
export const PendingList = ({
  pendingKey,
  latest,
  authorName,
  authorImage,
  myMemberId,
}: {
  pendingKey: string;
  /** messages from the server, newest first */
  latest: { _id: string; memberId: string; _creationTime: number }[] | undefined;
  authorName: string;
  authorImage?: string;
  myMemberId?: string;
}) => {
  const pending = usePending(pendingKey);
  const ids = useMemo(() => new Set((latest ?? []).map((m) => m._id)), [latest]);
  useEffect(() => settlePending(pendingKey, ids), [pendingKey, ids]);
  const shown = pending.filter((m) => !(m.realId && ids.has(m.realId)));
  if (!shown.length) return null;
  const last = latest?.[0];
  return (
    <div className="flex flex-col">
      {shown.map((m, i) => {
          const prevTime = i > 0 ? shown[i - 1].createdAt : last?.memberId === myMemberId ? last?._creationTime : undefined;
          const compact = prevTime !== undefined && m.createdAt - prevTime < 20 * 60_000;
          return <PendingMessageRow key={m.tempId} m={m} compact={compact} authorName={authorName} authorImage={authorImage} />;
        })}
    </div>
  );
};
