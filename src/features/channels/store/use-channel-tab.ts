import { useQueryState } from "nuqs";

/** Channel view tab (?tab=files). null = Messages. */
export const useChannelTab = () => useQueryState("tab");
