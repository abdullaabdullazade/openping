import { atom, useAtom } from "jotai";

const createWorkspaceOpen = atom(false);

/** `[open, setOpen]` for the "create workspace" dialog. */
export const useCreateWorkSpaceModal = () => useAtom(createWorkspaceOpen);
