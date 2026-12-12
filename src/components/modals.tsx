"use client";

// App-wide dialogs driven by global open/close stores.

import { useSyncExternalStore } from "react";

import { CreateChannelModal } from "@/features/channels/components/create-channel-modal";
import { CreateWorkSpaceModal } from "@/features/workspaces/components/create-workspace-modal";

const subscribeNever = () => () => {};

export const Modals = () => {
  // Dialogs portal into document.body, so skip them during SSR.
  const onClient = useSyncExternalStore(subscribeNever, () => true, () => false);
  return onClient ? (
    <>
      <CreateChannelModal />
      <CreateWorkSpaceModal />
    </>
  ) : null;
};
