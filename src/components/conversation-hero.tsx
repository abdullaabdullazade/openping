import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar";
import { usePanel } from "@/hooks/use-panel";
import { useMemberId } from "@/hooks/use-member-id";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { useCurrentMember } from "@/features/members/api/use-current-member";

interface ConversationHeroProps {
  name?: string;
  image?: string;
}

// Top of a DM, like Slack: big photo, the name, who it's between, View Profile.
export const ConversationHero = ({ name = "Member", image }: ConversationHeroProps) => {
  const memberId = useMemberId();
  const { data: me } = useCurrentMember({ workspaceId: useWorkspaceId() });
  const { onOpenProfile } = usePanel();
  const self = !!me && me._id === memberId;
  return (
    <div className="mx-5 mb-4 mt-[88px]">
      <Avatar className="mb-3 size-20 rounded-lg">
        <AvatarImage src={image} className="object-cover" />
        <AvatarFallback className="rounded-lg bg-sky-500 text-3xl text-white">{name.charAt(0).toUpperCase()}</AvatarFallback>
      </Avatar>
      <p className="text-[22px] font-black text-[#1d1c1d]">
        {name}
        {self && <span className="ml-1.5 text-[15px] font-normal text-[#616061]">(you)</span>}
      </p>
      <p className="mt-1 text-[15px] text-[#1d1c1d]">
        {self ? (
          <>
            <strong>This is your space.</strong> Draft messages, list your to-dos, or keep links and files handy. You can also
            talk to yourself here, but please bear in mind you&apos;ll have to supply both sides of the conversation.
          </>
        ) : (
          <>
            This conversation is just between <span className="os-mention">@{name}</span> and you. Check out their profile to
            learn more about them.
          </>
        )}
      </p>
      <button
        onClick={() => onOpenProfile(memberId)}
        className="mt-4 h-8 rounded-md border border-[#1d1c1d]/30 px-3 text-[13px] font-bold text-[#1d1c1d] hover:bg-[#f8f8f8]"
      >
        {self ? "Edit Profile" : "View Profile"}
      </button>
    </div>
  );
};
