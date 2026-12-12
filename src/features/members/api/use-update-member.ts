import { api } from "@/lib/backend/api";
import { useAction } from "@/lib/backend/hooks";

/** Change a member's role (admins only). */
export const useUpdateMember = () => useAction(api.members.update);
