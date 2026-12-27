// Side-panel profile (Slack's "Profile" pane): photo, name, title, status,
// local time, presence, "Message", admin role/remove controls or "Leave",
// and contact information.

import type { ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AlertTriangle, ChevronDownIcon, Loader, MailIcon, MessageSquareText, XIcon } from "lucide-react";

import { LocalTime } from "@/components/local-time";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";
import { useConfirm } from "@/hooks/use-confirm";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import type { Id } from "@/lib/backend/types";
import { useCurrentMember } from "../api/use-current-member";
import { useGetMember } from "../api/use-get-member";
import { useRemoveMember } from "../api/use-remove-member";
import { useUpdateMember } from "../api/use-update-member";
import { usePermissions } from "@/features/governance/api";

interface ProfileProps {
  memberId: Id<"members">;
  onClose: () => void;
}

type Role = "admin" | "member" | "guest";
const ROLES: { value: Role; label: string }[] = [
  { value: "admin", label: "Admin" },
  { value: "member", label: "Member" },
  { value: "guest", label: "Guest" },
];

/** The pane chrome: "Profile" title bar with a close button, then the body. */
const Pane = ({ onClose, children }: { onClose: () => void; children: ReactNode }) => (
  <div className="flex h-full flex-col">
    <div className="flex h-[49px] items-center justify-between border-b px-4">
      <p className="text-lg font-black text-[#1d1c1d]">Profile</p>
      <Button variant="ghost" size="iconSm" onClick={onClose}>
        <XIcon className="size-5 stroke-[1.5]" />
      </Button>
    </div>
    {children}
  </div>
);

const Centered = ({ children }: { children: ReactNode }) => (
  <div className="flex h-full flex-col items-center justify-center gap-y-2">{children}</div>
);

export const Profile = ({ memberId, onClose }: ProfileProps) => {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const { data: me, isLoading: loadingMe } = useCurrentMember({ workspaceId });
  const { can } = usePermissions(workspaceId);
  const { data: member, isLoading: loadingMember } = useGetMember({ id: memberId });
  const { mutate: updateMember } = useUpdateMember();
  const { mutate: removeMember } = useRemoveMember();

  const [ConfirmRole, confirmRole] = useConfirm("Change role", "Are you sure you want to change this member's role?");
  const [ConfirmLeave, confirmLeave] = useConfirm("Leave workspace?", "Are you sure you want to leave this workspace?");
  const [ConfirmRemove, confirmRemove] = useConfirm("Remove Member?", "Are you sure you want to remove this member?");

  const changeRole = async (role: Role) => {
    if (!(await confirmRole())) return;
    updateMember(
      { id: memberId, role },
      {
        onSuccess: () => toast.success(`Role changed to ${role}`),
        onError: () => toast.error("Unable to change role"),
      }
    );
  };

  // Removing yourself is leaving the workspace; same call, different wording.
  const dropMember = (done: string, failed: string, after: () => void) =>
    removeMember(
      { id: memberId },
      {
        onSuccess: () => {
          after();
          toast.success(done);
          onClose();
        },
        onError: () => toast.error(failed),
      }
    );

  const remove = async () => {
    if (await confirmRemove()) dropMember("Member removed", "Unable to remove the member", () => {});
  };

  const leave = async () => {
    if (await confirmLeave()) dropMember("You left the workspace", "Unable to leave the workspace", () => router.replace("/"));
  };

  if (loadingMember || loadingMe) {
    return (
      <Pane onClose={onClose}>
        <Centered>
          <Loader className="size-5 animate-spin text-muted-foreground" />
        </Centered>
      </Pane>
    );
  }

  // e.g. the member was removed while their profile was open
  if (!member) {
    return (
      <Pane onClose={onClose}>
        <Centered>
          <AlertTriangle className="size-5 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">Profile not found</p>
        </Centered>
      </Pane>
    );
  }

  const isSelf = me?._id === memberId;
  const amAdmin = me?.role === "admin";
  const { user } = member;

  return (
    <>
      <ConfirmRemove />
      <ConfirmLeave />
      <ConfirmRole />
      <Pane onClose={onClose}>
        <div className="flex flex-col items-center justify-center p-4">
          <Avatar className="size-full max-h-[256px] max-w-[256px]">
            <AvatarImage large src={user.image} />
            <AvatarFallback className="aspect-square text-4xl">{user.name?.[0] ?? "M"}</AvatarFallback>
          </Avatar>
        </div>
        <div className="flex flex-col p-4">
          <p className="flex items-center gap-2 text-xl font-bold">
            {user.name}
            {member.role === "guest" && (
              <span className="rounded border border-[#868686] px-1.5 py-px text-[11px] font-bold uppercase tracking-wide text-[#616061]" lang="en" data-guest-badge>
                Guest
              </span>
            )}
          </p>
          {member.title && <p className="text-[15px] text-[#1d1c1d]">{member.title}</p>}
          {member.statusEmoji && (
            <p className="mt-1 flex items-center gap-1.5 text-[15px] text-[#1d1c1d]">
              <span>{member.statusEmoji}</span> {member.statusText}
            </p>
          )}
          <LocalTime timezone={user.timezone} />
          <p className="mt-1 text-[13px] text-[#616061]">{member.away ? "Away" : "Active"}</p>
          {!isSelf && (
            <Button
              variant="outline"
              className="mt-4 w-full font-bold"
              onClick={() => router.push(`/workspace/${workspaceId}/member/${memberId}`)}
            >
              <MessageSquareText className="mr-2 size-4" /> Message
            </Button>
          )}

          {/* manage_members manages other people; everyone else can leave from their own profile */}
          {can("manage_members") && !isSelf ? (
            <div className="mt-4 flex items-center gap-2">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" className="w-full capitalize">
                    {member.role} <ChevronDownIcon className="ml-2 size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="w-full">
                  <DropdownMenuRadioGroup value={member.role} onValueChange={(v) => changeRole(v as Role)}>
                    {ROLES.map(({ value, label }) => (
                      <DropdownMenuRadioItem key={value} value={value}>
                        {label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button variant="outline" className="w-full" onClick={remove}>
                Remove
              </Button>
            </div>
          ) : isSelf && !amAdmin ? (
            <div>
              <Button variant="outline" className="mt-4 w-full" onClick={leave}>
                Leave
              </Button>
            </div>
          ) : null}
        </div>
        <Separator />
        <div className="flex flex-col p-4">
          <p className="mb-3 text-[15px] font-bold">Contact information</p>
          <div className="flex items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted">
              <MailIcon className="size-4" />
            </div>
            <div className="min-w-0">
              <p className="text-[13px] font-bold text-[#616061]">Email address</p>
              <Link href={`mailto:${user.email}`} className="block truncate text-[15px] text-[#1264a3] hover:underline">
                {user.email}
              </Link>
            </div>
          </div>
        </div>
      </Pane>
    </>
  );
};
