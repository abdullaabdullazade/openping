import { api } from "@/lib/backend/api";
import { useAction } from "@/lib/backend/hooks";

/** Rotate the invite code, invalidating the old one. */
export const useNewJoinCode = () => useAction(api.workspaces.newJoinCode);
