import { useQueryState } from "nuqs";

/** `?parentMessageId=` - the thread open in the side panel. */
export const useParentMessageId = () => useQueryState("parentMessageId");
