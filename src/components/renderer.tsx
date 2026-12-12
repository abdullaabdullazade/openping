import { memo, useMemo } from "react";
import { useRouter } from "next/navigation";
import { useCurrentUser } from "@/features/auth/components/api/use-current-user";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useGetChannels } from "@/features/channels/api/use-get-channels";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { deltaToHtmlCached } from "@/lib/delta-html";
import { useCustomEmoji } from "@/features/emoji/custom-emoji";
import { useMyGroupHandles } from "@/features/groups/groups";
import { usePanel } from "@/hooks/use-panel";

interface RendererProps {
  value: string;
  /** Slack puts "(edited)" inline at the end of the last line */
  edited?: boolean;
}

// Renders a message body synchronously from its delta (no Quill instance,
// no effect, no layout shift); @mentions highlighted, yours in yellow,
// bare URLs and #channels become links.
const Renderer = ({ value, edited }: RendererProps) => {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const { data: me } = useCurrentUser();
  const myFirstName = (me?.name ?? "").split(" ")[0].toLowerCase();
  const { data: members } = useGetMembers({ workspaceId });
  const { onOpenProfile } = usePanel();
  const { data: channels } = useGetChannels({ workspaceId });
  const namesKey = (members ?? [])
    .map((m) => m.user.name ?? "")
    .filter((n) => n.includes(" "))
    .join("\n");
  const chanKey = (channels ?? []).map((c) => `${c._id}=${c.name}`).join("\n");
  const emoji = useCustomEmoji(workspaceId);
  const groupsKey = useMyGroupHandles(workspaceId);
  const html = useMemo(
    () =>
      deltaToHtmlCached(value, {
        me: myFirstName,
        names: namesKey ? namesKey.split("\n") : [],
        edited,
        channels: chanKey
          ? chanKey.split("\n").map((x) => {
              const i = x.indexOf("=");
              return { id: x.slice(0, i), name: x.slice(i + 1) };
            })
          : [],
        channelBase: `/workspace/${workspaceId}/channel/`,
        emoji,
        myGroups: groupsKey ? groupsKey.split("\n") : [],
      }),
    [value, myFirstName, namesKey, chanKey, edited, workspaceId, emoji, groupsKey]
  );
  if (!html) return null;
  return (
    <div
      className="ql-editor ql-renderer"
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(e) => {
        // @person opens their profile in the side panel, like Slack
        const who = (e.target as HTMLElement).closest<HTMLElement>("[data-mention]")?.dataset.mention;
        if (who) {
          const m = findMember(members, who);
          if (m) onOpenProfile(m._id);
          return;
        }
        // in-app links (#channel) navigate without reloading the page
        const a = (e.target as HTMLElement).closest("a[data-internal]");
        if (!a || e.ctrlKey || e.metaKey || e.shiftKey) return;
        e.preventDefault();
        router.push(a.getAttribute("href") ?? "/");
      }}
    />
  );
};

/** "@Nigar Əliyeva" or "@nigar" → that member (full name first, then first name). */
function findMember<M extends { user: { name?: string | null } }>(members: M[] | undefined, who: string) {
  const q = who.toLowerCase();
  const name = (m: M) => (m.user.name ?? "").toLowerCase();
  return members?.find((m) => name(m) === q) ?? members?.find((m) => name(m).split(/\s+/)[0] === q);
}

export default memo(Renderer);
