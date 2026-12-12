import { api } from "@/lib/backend/api";
import { useAction } from "@/lib/backend/hooks";

/** Add the emoji reaction, or take it back if already given. */
export const useToggleReaction = () => useAction(api.reactions.toggle);
