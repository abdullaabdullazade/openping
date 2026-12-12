import { api } from "@/lib/backend/api";
import { useLiveQuery } from "@/lib/backend/hooks";
import type { Id } from "@/lib/backend/types";

export const useGetWorkspace = ({ id }: { id: Id<"workspaces"> }) => useLiveQuery(api.workspaces.getById, { id });
