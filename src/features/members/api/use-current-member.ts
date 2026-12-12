import { api } from "@/lib/backend/api";
import { useLiveQuery } from "@/lib/backend/hooks";
import type { Id } from "@/lib/backend/types";

/** The signed-in user's membership in this workspace (null if not a member). */
export const useCurrentMember = ({ workspaceId }: { workspaceId: Id<"workspaces"> }) =>
  useLiveQuery(api.members.current, { workspaceId });
