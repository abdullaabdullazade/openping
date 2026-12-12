"use client";

// Slack's "Pins" tab: messages pinned in this channel or DM, newest pin first.

import { Pin, PinOff } from "lucide-react";
import { toast } from "sonner";

import { EmptyState } from "@/components/feed/page-shell";
import { MessageCard } from "@/components/feed/message-card";
import { Hint } from "@/components/hint";
import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";

export const usePinCount = (args: { channelId?: Id<"channels">; conversationId?: Id<"conversations"> }) =>
  useQuery(api.pins.list, args.channelId || args.conversationId ? args : "skip")?.length ?? 0;

export const PinnedList = ({
  channelId,
  conversationId,
  basePath,
}: {
  channelId?: Id<"channels">;
  conversationId?: Id<"conversations">;
  /** e.g. /workspace/ws/channel/c_1: links open the message there */
  basePath: string;
}) => {
  const items = useQuery(api.pins.list, channelId || conversationId ? { channelId, conversationId } : "skip");
  const toggle = useMutation(api.pins.toggle);
  if (items && !items.length)
    return (
      <EmptyState
        icon={<Pin className="size-8" />}
        title="No pinned items yet"
        text="Pin important messages so everyone here can find them. Use “Pin to this conversation” in a message's ⋮ menu."
      />
    );
  return (
    <div>
      {(items ?? []).map((m) => (
        <div key={m._id} data-pinned-item className="group relative">
          <p className="flex items-center gap-1.5 px-5 pt-3 text-[13px] text-[#616061]">
            <Pin className="size-3.5 fill-[#e8912d] text-[#e8912d]" /> Pinned by {m.pinnedBy?.name || "someone"}
          </p>
          <MessageCard
            href={`${basePath}?parentMessageId=${m._id}`}
            name={m.user.name}
            image={m.user.image}
            location=""
            time={m._creationTime}
            body={m.body}
            aside={
              <Hint label="Un-pin">
                <button
                  aria-label="Un-pin"
                  onClick={(e) => {
                    e.preventDefault();
                    toggle({ messageId: m._id })
                      .then(() => toast.success("Removed from pinned items"))
                      .catch(() => toast.error("Couldn't un-pin"));
                  }}
                  className="flex size-8 items-center justify-center self-start rounded-md text-[#616061] opacity-0 hover:bg-gray-100 group-hover:opacity-100"
                >
                  <PinOff className="size-4" />
                </button>
              </Hint>
            }
          />
        </div>
      ))}
    </div>
  );
};
