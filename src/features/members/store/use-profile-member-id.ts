import { useQueryState } from "nuqs";

/** `?profileMemberId=` - the member whose profile fills the side panel. */
export const useProfileMemberId = () => useQueryState("profileMemberId");
