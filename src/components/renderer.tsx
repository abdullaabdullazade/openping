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

/**
 * `make(list)`, computed once per list and shared by every message on screen.
 * Keeps the previous result while its content is the same (someone's status
 * changed, a channel got a message), so rows don't render their body again.
 */
function perList<T, R>(make: (list: T[]) => R[]) {
  const cache = new WeakMap<T[], R[]>();
  const none: R[] = [];
  let last = { key: "[]", value: none };
  return (list: T[] | null | undefined): R[] => {
    if (!list) return none;
    let value = cache.get(list);
    if (!value) {
      value = make(list);
      const key = JSON.stringify(value);
      if (key === last.key) value = last.value;
      else last = { key, value };
      cache.set(list, value);
    }
    return value;
  };
}
const fullNames = perList((members: { user: { name?: string | null } }[]) =>
  members.map((m) => m.user.name ?? "").filter((n) => n.includes(" "))
);
const channelLinks = perList((channels: { _id: string; name: string }[]) => channels.map((c) => ({ id: c._id, name: c.name })));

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
  const names = fullNames(members);
  const chans = channelLinks(channels);
  const emoji = useCustomEmoji(workspaceId);
  const groupsKey = useMyGroupHandles(workspaceId);
  const html = useMemo(
    () =>
      deltaToHtmlCached(value, {
        me: myFirstName,
        names,
        edited,
        channels: chans,
        channelBase: `/workspace/${workspaceId}/channel/`,
        emoji,
        myGroups: groupsKey ? groupsKey.split("\n") : [],
      }),
    [value, myFirstName, names, chans, edited, workspaceId, emoji, groupsKey]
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
