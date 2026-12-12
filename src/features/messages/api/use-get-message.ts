import { api } from "@/lib/backend/api";
import { useLiveQuery } from "@/lib/backend/hooks";
import type { Id } from "@/lib/backend/types";

export const useGetMessage = ({ id }: { id: Id<"messages"> }) => useLiveQuery(api.messages.getById, { id });
