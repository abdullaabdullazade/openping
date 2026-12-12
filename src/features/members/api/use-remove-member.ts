import { api } from "@/lib/backend/api";
import { useAction } from "@/lib/backend/hooks";

export const useRemoveMember = () => useAction(api.members.remove);
