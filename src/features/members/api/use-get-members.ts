import { api } from "@/lib/backend/api";
import { useLiveQuery } from "@/lib/backend/hooks";
import type { Id } from "@/lib/backend/types";

export const useGetMembers = ({ workspaceId }: { workspaceId: Id<"workspaces"> }) =>
  useLiveQuery(api.members.get, { workspaceId });
