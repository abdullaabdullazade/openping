// Collapsible sidebar group (Channels, Direct Messages, custom sections).
// The caret folds it; "+" and the optional menu show on hover.

import type { ReactNode } from "react";
import { PlusIcon } from "lucide-react";
import { FaCaretDown } from "react-icons/fa";
import { useToggle } from "react-use";

import { Hint } from "@/components/hint";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface WorkspaceSectionProps {
  children: ReactNode;
  label: string;
  hint?: string;
  onNew?: () => void;
  /** extra header controls (e.g. a custom section's menu), shown on hover */
  menu?: ReactNode;
}

const faint = "text-[#f9edffcc]";

export const WorkspaceSection = ({ children, label, hint, onNew, menu }: WorkspaceSectionProps) => {
  const [expanded, flip] = useToggle(true);

  return (
    <div className="flex flex-col mt-3 px-2" data-sidebar-section={label}>
      <div className="group flex items-center px-3.5">
        <Button variant="transparent" onClick={flip} className={cn("size-6 shrink-0 p-0.5 text-sm", faint)}>
          <FaCaretDown className={cn("size-4 transition-transform duration-100", !expanded && "-rotate-90")} />
        </Button>
        <Button
          variant="transparent"
          size="sm"
          className={cn("group h-[28px] items-center justify-start overflow-hidden px-1.5", faint)}
        >
          <span className="truncate">{label}</span>
        </Button>
        {menu && (
          <div className="ml-auto flex items-center opacity-0 transition-opacity group-hover:opacity-100 has-[[data-state=open]]:opacity-100">
            {menu}
          </div>
        )}
        {onNew && (
          <Hint label={hint ?? label} side="top" align="center">
            <Button
              variant="transparent"
              size="iconSm"
              onClick={onNew}
              className={cn(
                "size-6 shrink-0 p-0.5 text-sm opacity-0 transition-opacity group-hover:opacity-100",
                faint,
                !menu && "ml-auto"
              )}
            >
              <PlusIcon className="size-5" />
            </Button>
          </Hint>
        )}
      </div>
      {expanded && children}
    </div>
  );
};
