import { useProfileMemberId } from "@/features/members/store/use-profile-member-id";
import { useParentMessageId } from "@/features/messages/store/use-parent-message-id";

/** The right-hand side panel: a thread or a member profile, never both at once. */
export const usePanel = () => {
  const [parentMessageId, setThread] = useParentMessageId();
  const [profileMemberId, setProfile] = useProfileMemberId();

  const show = (thread: string | null, profile: string | null) => {
    setThread(thread);
    setProfile(profile);
  };

  return {
    parentMessageId,
    profileMemberId,
    onOpenProfile: (memberId: string) => show(null, memberId),
    onOpenMessage: (messageId: string) => show(messageId, null),
    onClose: () => show(null, null),
  };
};
