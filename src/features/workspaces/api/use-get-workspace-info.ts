import { api } from "@/lib/backend/api";
import { useLiveQuery } from "@/lib/backend/hooks";
import type { Id } from "@/lib/backend/types";

/** Public name/membership info, readable before joining (used by the join page). */
export const useGetWorkspaceInfo = ({ id }: { id: Id<"workspaces"> }) =>
  useLiveQuery(api.workspaces.getInfoById, { id });
