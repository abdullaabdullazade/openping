import { api } from "@/lib/backend/api";
import { useAction } from "@/lib/backend/hooks";

export const useCreateWorkspace = () => useAction(api.workspaces.create);
