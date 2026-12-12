import { atom, useAtom } from "jotai";

const createChannelOpen = atom(false);

/** `[open, setOpen]` for the "create channel" dialog. */
export const useCreateChannelModal = () => useAtom(createChannelOpen);
