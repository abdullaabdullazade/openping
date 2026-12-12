import { useParams } from "next/navigation";
import type { Id } from "@/lib/backend/types";

/** `[channelId]` route segment. */
export const useChannelId = () => useParams<{ channelId: Id<"channels"> }>().channelId;
