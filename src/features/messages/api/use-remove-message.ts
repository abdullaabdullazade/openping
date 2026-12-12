import { api } from "@/lib/backend/api";
import { useAction } from "@/lib/backend/hooks";

export const useRemoveMessage = () => useAction(api.messages.remove);
