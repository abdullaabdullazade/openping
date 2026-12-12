import { api } from "@/lib/backend/api";
import { useAction } from "@/lib/backend/hooks";

export const useRemoveWorkspace = () => useAction(api.workspaces.remove);
