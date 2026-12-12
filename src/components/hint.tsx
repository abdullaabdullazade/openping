"use client";

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";

interface HintProps {
  label: string;
  children: React.ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
}

// Slack's black hover label; wraps any single focusable child.
export const Hint = ({ label, children, ...placement }: HintProps) => (
  <TooltipProvider>
    <Tooltip delayDuration={50}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent {...placement} className="border border-white/5 bg-black text-white">
        <p className="text-xs font-medium">{label}</p>
      </TooltipContent>
    </Tooltip>
  </TooltipProvider>
);
