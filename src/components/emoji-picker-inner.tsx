"use client";

// The emoji-mart picker and its ~400 KB emoji table, loaded only when a picker opens.
// Workspace custom emoji show up in their own "Custom" category; picking one
// yields ":name:" (rendered as the image in messages and reactions).
import { useMemo } from "react";
import Picker from "@emoji-mart/react";
import data from "@emoji-mart/data";

import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { useCustomEmojiList } from "@/features/emoji/custom-emoji";

type Picked = { native?: string; id: string };

const EmojiPickerInner = ({ onEmojiSelect }: { onEmojiSelect: (emoji: { native: string }) => void }) => {
  const list = useCustomEmojiList(useWorkspaceId());
  const custom = useMemo(
    () =>
      list.length
        ? [
            {
              id: "custom",
              name: "Custom",
              emojis: list.map((e) => ({ id: e.name, name: e.name, keywords: [e.name], skins: [{ src: e.url }] })),
            },
          ]
        : [],
    [list]
  );
  return (
    <Picker
      data={data}
      custom={custom}
      onEmojiSelect={(e: Picked) => onEmojiSelect({ native: e.native ?? `:${e.id}:` })}
    />
  );
};

export default EmojiPickerInner;
