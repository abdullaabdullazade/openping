// Top of the sidebar: the workspace-name menu (Slack's "team menu") plus the
// filter / compose shortcuts. The menu only opens dialogs, so it stays non-modal.

import { useState } from "react";
import Link from "next/link";
import { ChevronDown, ListFilter, SquarePen } from "lucide-react";

import { Hint } from "@/components/hint";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CustomEmojiDialog } from "@/features/emoji/custom-emoji";
import { ADMIN_PERMISSIONS, usePermissions } from "@/features/governance/api";
import type { Doc } from "@/lib/backend/types";

import { InviteModal } from "./invite-modal";
import { PreferencesModal } from "./preferences-modal";

interface WorkspaceHeaderProps {
  workspace: Doc<"workspaces">;
  isAdmin: boolean;
  isGuest?: boolean;
}

type Dialog = "emoji" | "invite" | "preferences" | null;

export const WorkspaceHeader = ({ workspace }: WorkspaceHeaderProps) => {
  const [dialog, setDialog] = useState<Dialog>(null);
  // menu items follow the member's permissions (base role + custom roles)
  const { can, canAny } = usePermissions(workspace._id);
  const canInvite = canAny(["invite_members", "invite_guests"]);
  const canSettings = canAny(["manage_workspace", "delete_workspace"]);
  const canAdmin = canAny(ADMIN_PERMISSIONS);
  const toggle = (which: Exclude<Dialog, null>) => (open: boolean) =>
    setDialog((cur) => (open ? which : cur === which ? null : cur));
  const item = "cursor-pointer py-2";

  return (
    <>
      <CustomEmojiDialog workspaceId={workspace._id} open={dialog === "emoji"} onOpenChange={toggle("emoji")} />
      <InviteModal
        open={dialog === "invite"}
        setOpen={toggle("invite")}
        name={workspace.name}
        joinCode={workspace.joinCode}
      />
      <PreferencesModal open={dialog === "preferences"} setOpen={toggle("preferences")} initialValue={workspace.name} />

      <div className="flex h-[49px] items-center justify-between gap-0.5 px-4">
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button variant="transparent" size="sm" className="w-auto overflow-hidden p-1.5 text-lg font-semibold">
              <span className="truncate">{workspace.name}</span>
              <ChevronDown className="ml-1 size-4 shrink-0" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="start" className="w-64">
            <DropdownMenuItem className="cursor-pointer capitalize">
              <div className="relative mr-2 flex size-9 items-center justify-center overflow-hidden rounded-mb bg-[#616061] text-xl font-semibold text-white">
                {workspace.name.charAt(0).toUpperCase()}
              </div>
              <div className="flex flex-col items-start">
                <p className="font-bold">{workspace.name}</p>
                <p className="text-xs text-muted-foreground">Active workspace</p>
              </div>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {/* any member may add emoji, like Slack's "Customize workspace" */}
            {can("add_emoji") && (
              <DropdownMenuItem className={item} onClick={() => setDialog("emoji")}>
                Add custom emoji
              </DropdownMenuItem>
            )}
            {(canInvite || canSettings || canAdmin) && <DropdownMenuSeparator />}
            {canInvite && (
              <DropdownMenuItem className={item} onClick={() => setDialog("invite")}>
                Invite people to {workspace.name}
              </DropdownMenuItem>
            )}
            {canSettings && (
              <DropdownMenuItem className={item} onClick={() => setDialog("preferences")}>
                Preferences
              </DropdownMenuItem>
            )}
            {canAdmin && (
              <DropdownMenuItem className={item} asChild>
                <Link href={`/workspace/${workspace._id}/admin`}>Admin console</Link>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        <div className="flex items-center gap-0.5">
          {(
            [
              ["Filter conversations", ListFilter],
              ["New message", SquarePen],
            ] as const
          ).map(([label, Icon]) => (
            <Hint key={label} label={label} side="bottom">
              <Button variant="transparent" size="iconSm">
                <Icon className="size-4" />
              </Button>
            </Hint>
          ))}
        </div>
      </div>
    </>
  );
};
