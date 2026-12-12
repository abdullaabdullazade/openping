import { api } from "@/lib/backend/api";
import { useLiveQuery } from "@/lib/backend/hooks";
import type { Id } from "@/lib/backend/types";

export const useGetChannel = ({ id }: { id: Id<"channels"> }) => useLiveQuery(api.channels.getById, { id });
