import { useCallback } from "react";

import { api } from "@/lib/backend/api";
import { usePaginatedQuery } from "@/lib/backend/react";
import type { MessagePlace } from "@/lib/backend/types";

const PAGE = 20;

export type GetMessageReturnType = (typeof api.messages.get._returnType)["page"];

/** Newest-first message list of a channel, DM or thread, growing a page at a time. */
export const useGetMessages = (place: MessagePlace) => {
  const { results, status, loadMore } = usePaginatedQuery(api.messages.get, place, { initialNumItems: PAGE });
  return { results, status, loadMore: useCallback(() => loadMore(PAGE), [loadMore]) };
};
