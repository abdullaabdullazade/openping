// The purple channel sidebar: team menu, quick links (Unreads / Threads /
// Drafts), Starred, custom sections, Channels, Direct Messages, huddle bar.

import { useMemo, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  AlertTriangle,
  Check,
  HashIcon,
  ListChecks,
  Loader,
  Lock,
  MessageSquareText,
  MoreVertical,
  Pencil,
  Plus,
  SendHorizonal,
} from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useGetChannels } from "@/features/channels/api/use-get-channels";
import { usePrefs } from "@/features/channels/prefs";
import { useCreateChannelModal } from "@/features/channels/store/use-create-channel-modal";
import { useDmList } from "@/features/extra/api";
import { HuddleBar } from "@/features/huddle/huddle-bar";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useDnd } from "@/features/members/dnd";
import { useDrafts } from "@/features/messages/drafts";
import { useOnline, useUnread } from "@/features/realtime";
import { SectionNameDialog, useSections } from "@/features/sections/sections";
import { setSort, sortBy, useSidebarSort } from "@/features/sections/sidebar-sort";
import { useGetWorkspace } from "@/features/workspaces/api/use-get-workspace";
import { useChannelId } from "@/hooks/use-channel-id";
import { VirtualRows } from "@/hooks/use-long-list";
import { useMemberId } from "@/hooks/use-member-id";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { api } from "@/lib/backend/api";
import { useMutation } from "@/lib/backend/react";

import { SidebarItem } from "./sidebar-item";
import { UserItem } from "./user-item";
import { WorkspaceHeader } from "./workspace-header";
import { WorkspaceSection } from "./workspace-section";

const Centered = ({ children }) => (
  <div className="flex flex-col gap-y-2 bg-[#5E2C5F] h-full items-center justify-center">{children}</div>
);

const WorkspaceSidebar = () => {
  const router = useRouter();
  const pathname = usePathname();
  const on = (page) => pathname.endsWith(page);
  const workspaceId = useWorkspaceId();
  const channelId = useChannelId(); // open channel, if any
  const memberId = useMemberId(); // open DM, if any
  const [, setCreateChannelOpen] = useCreateChannelModal();

  const { data: member, isLoading: loadingMe } = useCurrentMember({ workspaceId });
  const { data: workspace, isLoading: loadingWorkspace } = useGetWorkspace({ id: workspaceId });
  const { data: channelsRaw } = useGetChannels({ workspaceId });
  const { data: members } = useGetMembers({ workspaceId });
  const unread = useUnread({ workspaceId });
  // Slack swaps # for a pencil when you left a draft in a channel
  const draftKeys = new Set(useDrafts().map((d) => d.key));
  const online = useOnline({ workspaceId });
  const prefs = usePrefs(workspaceId);
  const dnd = useDnd(workspaceId);
  const isStarred = (id) => !!(id && prefs[id]?.starred);
  const isMuted = (id) => !!(id && prefs[id]?.muted);
  // conversations with unread messages (muted ones don't count, like Slack)
  const unreadCount = Object.entries(unread).filter(([id, u]) => u.unread && !isMuted(id)).length;
  const { data: dms } = useDmList({ workspaceId });
  const dmOf = useMemo(() => new Map(dms?.map((d) => [d.memberId, d])), [dms]);
  const convOf = (mid) => dmOf.get(mid)?.conversationId;
  const sort = useSidebarSort(workspaceId);
  const channels = channelsRaw && sortBy(channelsRaw, sort.channels, (c) => c.name, (c) => c.lastActivity ?? c._creationTime);
  // alphabetical lists you first (Slack); "recent" orders by the latest message
  const myId = member?._id;
  const dmMembers = useMemo(
    () =>
      sort.dms === "recent"
        ? sortBy(members ?? [], "recent", (m) => m.user.name ?? "", (m) => dmOf.get(m._id)?.lastTime ?? 0)
        : sortBy(members ?? [], "alpha", (m) => m.user.name ?? "", () => 0).sort((a, b) => (b._id === myId) - (a._id === myId)),
    [members, sort.dms, dmOf, myId]
  );
  const sortMenu = (section, label) => (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        aria-label={"Section options for " + label}
        className="flex size-6 items-center justify-center rounded text-[#f9edffcc] outline-none hover:bg-white/10"
      >
        <MoreVertical className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <p className="px-2 py-1 text-xs font-bold text-muted-foreground">Sort</p>
        {[
          ["alpha", "Alphabetically"],
          ["recent", "By most recent activity"],
        ].map(([mode, text]) => (
          <DropdownMenuItem key={mode} onSelect={() => setSort(workspaceId, section, mode)}>
            <Check className={"mr-2 size-4 " + (sort[section] === mode ? "opacity-100" : "opacity-0")} />
            {text}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  // custom sidebar sections (per member)
  const sec = useSections(workspaceId);
  const moveTo = useMutation(api.sections.move);
  const removeSection = useMutation(api.sections.remove);
  const [menu, setMenu] = useState(null); // right-click on a channel / DM: { target, x, y }
  const [dialog, setDialog] = useState(null); // { moveTarget } | { section }
  const sectionOf = (t) => (t && sec.sections.some((x) => x.id === sec.items[t]) ? sec.items[t] : null);

  if (loadingWorkspace || loadingMe) {
    return (
      <Centered>
        <Loader className="size-5 animate-spin text-white" />
      </Centered>
    );
  }
  if (!workspace || !member) {
    return (
      <Centered>
        <AlertTriangle className="size-5 text-white" />
        <p className="text-white text-sm">Workspace not found</p>
      </Centered>
    );
  }

  const isGuest = member.role === "guest";
  const withMenu = (target, key, el) => (
    <div
      key={key}
      onContextMenu={(e) => {
        if (!target) return;
        e.preventDefault();
        setMenu({ target, x: e.clientX, y: e.clientY });
      }}
    >
      {el}
    </div>
  );
  const channelItem = (c) => {
    const open = channelId === c._id;
    const icon = !open && draftKeys.has(`ws:${workspaceId}:c:${c._id}`) ? Pencil : c.isPrivate ? Lock : HashIcon;
    return withMenu(c._id, c._id, (
      <SidebarItem
        isChannel
        id={c._id}
        label={c.name}
        icon={icon}
        variant={open ? "active" : "default"}
        unread={!open && !!unread[c._id]?.unread}
        badge={open ? 0 : unread[c._id]?.mentions}
        muted={isMuted(c._id)}
      />
    ));
  };
  const dmItem = (m) => {
    const conv = convOf(m._id);
    const active = m._id === memberId;
    return withMenu(conv, m._id, (
      <UserItem
        id={m._id}
        label={m.user.name}
        image={m.user.image}
        variant={active ? "active" : "default"}
        online={online.has(m._id)}
        isYou={m._id === member._id}
        statusEmoji={m.statusEmoji}
        statusText={m.statusText}
        unread={!active && !!(conv && unread[conv]?.unread)}
        badge={active || !conv ? 0 : unread[conv]?.mentions}
        muted={isMuted(conv)}
        dnd={!!dnd[m._id]}
      />
    ));
  };
  // Slack's "Starred" section: starred channels and DMs, in the order you starred them
  const starAt = (id) => prefs[id]?.starredAt ?? 0;
  const starred = [
    ...(channels ?? []).filter((c) => c.isMember && !c.archivedAt && isStarred(c._id)).map((c) => ({ at: starAt(c._id), el: channelItem(c) })),
    ...dmMembers.filter((m) => isStarred(convOf(m._id))).map((m) => ({ at: starAt(convOf(m._id)), el: dmItem(m) })),
  ].sort((a, b) => a.at - b.at);

  const otherDms = dmMembers.filter((m) => !isStarred(convOf(m._id)) && !sectionOf(convOf(m._id)));
  // Alt+arrows go through the rows in the page: keep the ones they can go to
  const openDm = otherDms.findIndex((m) => m._id === memberId);
  const keepDms = [0, otherDms.length - 1, ...(openDm < 0 ? [] : [openDm - 1, openDm, openDm + 1])];
  otherDms.forEach((m, i) => unread[convOf(m._id)]?.unread && keepDms.push(i));

  return (
    <div className="flex flex-col bg-[#5E2C5F] h-full overflow-y-auto os-scroll">
      <WorkspaceHeader workspace={workspace} isAdmin={member.role === "admin"} isGuest={isGuest} />
      <div className="flex flex-col px-2 mt-3">
        <SidebarItem
          isChannel={false}
          id="unreads"
          label="Unreads"
          icon={ListChecks}
          href={`/workspace/${workspaceId}/unreads`}
          variant={on("unreads") ? "active" : "default"}
          unread={!on("unreads") && unreadCount > 0}
        />
        <SidebarItem
          isChannel={false}
          id="threads"
          label="Threads"
          icon={MessageSquareText}
          variant={on("threads") ? "active" : "default"}
        />
        {/* isChannel left out → links to Drafts & Sent */}
        <SidebarItem
          isChannel={undefined}
          id="drafts"
          label="Drafts & Sent"
          icon={SendHorizonal}
          variant={on("drafts") ? "active" : "default"}
        />
      </div>
      {starred.length > 0 && (
        <WorkspaceSection label="Starred">{starred.map((x) => x.el)}</WorkspaceSection>
      )}
      {sec.sections.map((x) => (
        <WorkspaceSection
          key={x.id}
          label={x.name}
          menu={
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger
                aria-label={"Section options for " + x.name}
                className="flex size-6 items-center justify-center rounded text-[#f9edffcc] outline-none hover:bg-white/10"
              >
                <MoreVertical className="size-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-48">
                <DropdownMenuItem onSelect={() => setDialog({ section: x })}>Rename section</DropdownMenuItem>
                <DropdownMenuItem
                  className="text-[#e01e5a] focus:text-[#e01e5a]"
                  onSelect={() => removeSection({ workspaceId, id: x.id })}
                >
                  Delete section
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          }
        >
          {(channels ?? []).filter((c) => c.isMember && !c.archivedAt && !isStarred(c._id) && sectionOf(c._id) === x.id).map(channelItem)}
          {dmMembers.filter((m) => !isStarred(convOf(m._id)) && sectionOf(convOf(m._id)) === x.id).map(dmItem)}
        </WorkspaceSection>
      ))}
      <WorkspaceSection
        label="Channels"
        hint="Create a channel"
        menu={sortMenu("channels", "Channels")}
        onNew={isGuest ? undefined : () => setCreateChannelOpen(true)}
      >
        {channels?.filter((c) => c.isMember && !c.archivedAt && !isStarred(c._id) && !sectionOf(c._id)).map(channelItem)}
        {!isGuest && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger className="flex h-7 items-center gap-1.5 rounded-md px-[18px] text-sm text-[#f9edffcc] outline-none hover:bg-white/10">
              <span className="flex size-[18px] items-center justify-center rounded bg-white/10">
                <Plus className="size-3" />
              </span>
              Add channels
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuItem onClick={() => setCreateChannelOpen(true)}>Create a new channel</DropdownMenuItem>
              <DropdownMenuItem onClick={() => router.push(`/workspace/${workspaceId}/browse-channels`)}>
                Browse channels
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => setDialog({})}>Create a section</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </WorkspaceSection>
      <WorkspaceSection
        label="Direct Messages"
        hint="New Direct Message"
        menu={sortMenu("dms", "Direct Messages")}
        onNew={() => router.push(`/workspace/${workspaceId}/dms`)}
      >
        <VirtualRows items={otherDms} rowHeight={28} keep={keepDms}>
          {dmItem}
        </VirtualRows>
      </WorkspaceSection>
      <DropdownMenu modal={false} open={!!menu} onOpenChange={(v) => !v && setMenu(null)}>
        <DropdownMenuTrigger asChild>
          <span aria-hidden className="pointer-events-none fixed size-0" style={{ left: menu?.x ?? 0, top: menu?.y ?? 0 }} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56" data-sidebar-item-menu>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Move to…</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-52">
              {sec.sections.map((x) => (
                <DropdownMenuItem
                  key={x.id}
                  disabled={sectionOf(menu?.target) === x.id}
                  onSelect={() => moveTo({ workspaceId, targetId: menu.target, sectionId: x.id })}
                >
                  {x.name}
                </DropdownMenuItem>
              ))}
              {sec.sections.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuItem onSelect={() => setDialog({ moveTarget: menu?.target })}>New section…</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {sectionOf(menu?.target) && (
            <DropdownMenuItem onSelect={() => moveTo({ workspaceId, targetId: menu.target, sectionId: null })}>
              Remove from section
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <SectionNameDialog
        key={dialog?.section?.id ?? dialog?.moveTarget ?? "new"}
        workspaceId={workspaceId}
        open={!!dialog}
        onOpenChange={(v) => !v && setDialog(null)}
        section={dialog?.section}
        moveTarget={dialog?.moveTarget}
      />
      <div className="mt-auto sticky bottom-0">
        <HuddleBar />
      </div>
    </div>
  );
};

export default WorkspaceSidebar;
