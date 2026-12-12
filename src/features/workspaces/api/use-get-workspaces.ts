import { api } from "@/lib/backend/api";
import { useLiveQuery } from "@/lib/backend/hooks";

/** Every workspace the signed-in user belongs to. */
export const useGetWorkspaces = () => useLiveQuery(api.workspaces.get);
