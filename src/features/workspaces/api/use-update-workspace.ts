import { api } from "@/lib/backend/api";
import { useAction } from "@/lib/backend/hooks";

/** Rename a workspace. */
export const useUpdateWorkspace = () => useAction(api.workspaces.update);
