import { useParams } from "next/navigation";
import type { Id } from "@/lib/backend/types";

/** `[workspaceId]` route segment. */
export const useWorkspaceId = () => useParams<{ workspaceId: Id<"workspaces"> }>().workspaceId;
