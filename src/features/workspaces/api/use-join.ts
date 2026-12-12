import { api } from "@/lib/backend/api";
import { useAction } from "@/lib/backend/hooks";

/** Join a workspace with its invite code. */
export const useJoin = () => useAction(api.workspaces.join);
