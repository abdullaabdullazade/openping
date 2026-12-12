// Icon + caption button on the left rail (Home, DMs, Activity…).

import Link from "next/link";
import type { LucideIcon } from "lucide-react";
import type { IconType } from "react-icons/lib";

import { cn } from "@/lib/utils";

interface SidebarButtonProps {
  icon: LucideIcon | IconType;
  label: string;
  isActive?: boolean;
  href?: string;
  badge?: number;
}

const wrap = "flex flex-col items-center justify-center gap-y-0.5 cursor-pointer group";

const SidebarButton = ({ icon: Icon, label, isActive, href, badge }: SidebarButtonProps) => {
  const body = (
    <>
      <span
        className={cn(
          "relative size-9 rounded-lg flex items-center justify-center group-hover:bg-white/20 transition",
          isActive && "bg-white/20"
        )}
      >
        <Icon className="size-5 text-white group-hover:scale-110 transition-all" />
        {!!badge && (
          <span className="absolute -top-1 -right-1 min-w-4 h-4 px-1 rounded-full bg-[#e01e5a] text-white text-[10px] font-bold flex items-center justify-center">
            {badge}
          </span>
        )}
      </span>
      <span className="text-[11px] font-bold text-white">{label}</span>
    </>
  );

  // without a link it is a menu trigger (More), so render a plain block
  if (!href) return <div className={wrap}>{body}</div>;
  return (
    <Link href={href} className={wrap}>
      {body}
    </Link>
  );
};

export default SidebarButton;
