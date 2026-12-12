"use client";

// Slack's far-left rail: workspace tile, Home / DMs / Activity / Later / More
// (+ Admin for people with admin permissions),
// and at the bottom "create channel" plus the signed-in user's menu.

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bell, Bookmark, FileText, Home, MessageSquareText, MessagesSquare, Moon, MoreHorizontal, Plus, ShieldCheck, Sun, Users } from "lucide-react";

import { Hint } from "@/components/hint";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { UserButton } from "@/features/auth/components/user-button";
import { useCreateChannelModal } from "@/features/channels/store/use-create-channel-modal";
import { useActivityUnread } from "@/features/extra/api";
import { ADMIN_PERMISSIONS, usePermissions } from "@/features/governance/api";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { isDark, setTheme, useTheme } from "@/lib/theme";

import SidebarButton from "./siderbar-button";
import WorkspaceSwitcher from "./workspace-switcher";

const MORE = [
  ["files", "Files", FileText],
  ["people", "People", Users],
  ["threads", "Threads", MessageSquareText],
] as const;

const Sidebar = () => {
  const workspaceId = useWorkspaceId();
  const base = `/workspace/${workspaceId}`;
  const [, setCreateChannelOpen] = useCreateChannelModal();
  const unread = useActivityUnread({ workspaceId });
  // admins (and anyone holding an admin permission) get a rail shortcut
  const canAdmin = usePermissions(workspaceId).canAny(ADMIN_PERMISSIONS);
  // one-click light/dark (the full Light/Dark/System choice is in the user menu)
  const dark = isDark(useTheme());

  // /workspace/<id>/<section>/… → which rail button is lit
  const section = usePathname().split("/")[3] ?? "";
  const isActive = (s: string[]) => s.includes(section);

  return (
    <aside className="w-[70px] h-full bg-[#481349] flex flex-col gap-y-3 items-center pt-[9px] pb-4">
      <WorkspaceSwitcher />
      <SidebarButton icon={Home} label="Home" href={base} isActive={isActive(["", "channel", "threads", "drafts"])} />
      <SidebarButton icon={MessagesSquare} label="DMs" href={`${base}/dms`} isActive={isActive(["dms", "member"])} />
      <SidebarButton
        icon={Bell}
        label="Activity"
        href={`${base}/activity`}
        isActive={isActive(["activity"])}
        badge={unread || undefined}
      />
      <SidebarButton icon={Bookmark} label="Later" href={`${base}/later`} isActive={isActive(["later"])} />
      <DropdownMenu>
        <DropdownMenuTrigger className="outline-none">
          <SidebarButton icon={MoreHorizontal} label="More" isActive={isActive(["files", "people"])} />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" className="w-60">
          <DropdownMenuLabel>More</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {MORE.map(([path, label, Icon]) => (
            <DropdownMenuItem key={path} asChild>
              <Link href={`${base}/${path}`}>
                <Icon className="size-4 mr-2" /> {label}
              </Link>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {canAdmin && (
        <SidebarButton icon={ShieldCheck} label="Admin" href={`${base}/admin`} isActive={isActive(["admin"])} />
      )}
      <div className="flex flex-col items-center justify-center gap-y-3 mt-auto">
        <Hint label="Create channel" side="right">
          <button
            onClick={() => setCreateChannelOpen(true)}
            aria-label="Create channel"
            className="size-9 rounded-full bg-white/20 hover:bg-white/30 flex items-center justify-center transition"
          >
            <Plus className="size-5 text-white" />
          </button>
        </Hint>
        <Hint label={dark ? "Switch to light mode" : "Switch to dark mode"} side="right">
          <button
            onClick={() => setTheme(dark ? "light" : "dark")}
            aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
            className="size-9 rounded-full bg-white/20 hover:bg-white/30 flex items-center justify-center transition"
          >
            {dark ? <Sun className="size-5 text-white" /> : <Moon className="size-5 text-white" />}
          </button>
        </Hint>
        <UserButton />
      </div>
    </aside>
  );
};

export default Sidebar;
