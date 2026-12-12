import { useParams } from "next/navigation";
import type { Id } from "@/lib/backend/types";

/** `[memberId]` route segment (DM with that member). */
export const useMemberId = () => useParams<{ memberId: Id<"members"> }>().memberId;
