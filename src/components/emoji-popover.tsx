import React, { useState } from "react";
import dynamic from "next/dynamic";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";

const Picker = dynamic(() => import("./emoji-picker-inner"), {
  ssr: false,
  loading: () => <div className="h-[435px] w-[352px] rounded-lg bg-white" />,
});

interface EmojiPopoverProps {
  children: React.ReactNode;
  hint?: string;
  onEmojiSelect: (emoji: { native: string }) => void;
  onOpenChange?: (open: boolean) => void;
}

type Open = boolean | ((prev: boolean) => boolean);

// Any trigger + a hover label + the emoji picker in a popover.
export const EmojiPopover = ({ children, hint = "Emoji", onEmojiSelect, onOpenChange }: EmojiPopoverProps) => {
  const [open, setOpenState] = useState(false);
  const [labelOpen, setLabelOpen] = useState(false);

  // tell the parent about real open/close transitions, outside the state update
  const setOpen = (v: Open) =>
    setOpenState((prev) => {
      const next = typeof v === "function" ? v(prev) : v;
      if (next !== prev) queueMicrotask(() => onOpenChange?.(next));
      return next;
    });

  const pick = (emoji: { native: string }) => {
    onEmojiSelect(emoji);
    setOpen(false);
    // the label would otherwise flash back as focus returns to the trigger
    setTimeout(() => setLabelOpen(false), 500);
  };

  return (
    <TooltipProvider>
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip open={labelOpen} onOpenChange={setLabelOpen} delayDuration={50}>
          <PopoverTrigger asChild>
            <TooltipTrigger asChild>
              <span onClick={() => setOpen((o) => !o)}>{children}</span>
            </TooltipTrigger>
          </PopoverTrigger>
          <TooltipContent className="border border-white/5 bg-black text-white">
            <p className="text-xs font-medium">{hint}</p>
          </TooltipContent>
        </Tooltip>
        <PopoverContent className="w-full border-none p-0 shadow-none">
          <Picker onEmojiSelect={pick} />
        </PopoverContent>
      </Popover>
    </TooltipProvider>
  );
};
