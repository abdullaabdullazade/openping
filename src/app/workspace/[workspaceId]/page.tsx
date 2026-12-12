"use client";

// /workspace/<id> has no screen of its own: forward to a channel, or ask an
// admin to create the first one.

import { useEffect, useMemo, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Loader, TriangleAlert } from "lucide-react";

import { useGetChannels } from "@/features/channels/api/use-get-channels";
import { useCreateChannelModal } from "@/features/channels/store/use-create-channel-modal";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { useGetWorkspace } from "@/features/workspaces/api/use-get-workspace";
import { useWorkspaceId } from "@/hooks/use-workspace-id";

const Notice = ({ children }: { children: ReactNode }) => (
  <div className="h-full flex-1 flex flex-col items-center justify-center gap-2">{children}</div>
);

const Problem = ({ text }: { text: string }) => (
  <Notice>
    <TriangleAlert className="size-6 text-muted-foreground" />
    <span className="text-sm text-muted-foreground">{text}</span>
  </Notice>
);

const WorkSpaceId = () => {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const [createOpen, setCreateOpen] = useCreateChannelModal();
  const me = useCurrentMember({ workspaceId });
  const workspace = useGetWorkspace({ id: workspaceId });
  const channels = useGetChannels({ workspaceId });
  const loading = me.isLoading || workspace.isLoading || channels.isLoading;
  const ready = !loading && !!me.data && !!workspace.data;
  const isAdmin = me.data?.role === "admin";

  // land in #general (or the first channel you are in), like Slack
  const channelId = useMemo(() => {
    const mine = (channels.data ?? []).filter((c) => c.isMember);
    return (mine.find((c) => c.name === "general") ?? mine[0])?._id;
  }, [channels.data]);

  useEffect(() => {
    if (!ready) return;
    if (channelId) router.push(`/workspace/${workspaceId}/channel/${channelId}`);
    else if (isAdmin && !createOpen) setCreateOpen(true);
  }, [ready, channelId, isAdmin, createOpen, setCreateOpen, router, workspaceId]);

  if (loading) {
    return (
      <Notice>
        <Loader className="size-6 animate-spin text-muted-foreground" />
      </Notice>
    );
  }
  if (!workspace.data || !me.data) return <Problem text="Workspace not found" />;
  return <Problem text="No Channel found" />;
};

export default WorkSpaceId;
