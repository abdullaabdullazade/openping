import { api } from "@/lib/backend/api";
import { useLiveQuery } from "@/lib/backend/hooks";
import type { Id } from "@/lib/backend/types";

export const useGetChannels = ({ workspaceId }: { workspaceId: Id<"workspaces"> }) =>
  useLiveQuery(api.channels.get, { workspaceId });
