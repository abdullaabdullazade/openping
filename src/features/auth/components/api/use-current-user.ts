import { api } from "@/lib/backend/api";
import { useLiveQuery } from "@/lib/backend/hooks";

/** The signed-in user (null when signed out). */
export const useCurrentUser = () => useLiveQuery(api.users.current);
