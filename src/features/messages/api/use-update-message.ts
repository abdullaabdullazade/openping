import { api } from "@/lib/backend/api";
import { useAction } from "@/lib/backend/hooks";

/** Edit a message's body (author only). */
export const useUpdateMessage = () => useAction(api.messages.update);
