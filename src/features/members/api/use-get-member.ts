import { api } from "@/lib/backend/api";
import { useLiveQuery } from "@/lib/backend/hooks";
import type { Id } from "@/lib/backend/types";

export const useGetMember = ({ id }: { id: Id<"members"> }) => useLiveQuery(api.members.getById, { id });
