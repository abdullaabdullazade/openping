import type { ReactNode } from "react";

/** Slack-style page frame: bold title bar + scrollable body. */
export const PageShell = ({
  title,
  actions,
  tabs,
  children,
}: {
  title: ReactNode;
  actions?: ReactNode;
  tabs?: ReactNode;
  children: ReactNode;
}) => (
  <div className="flex flex-col h-full bg-white">
    <div className="border-b">
      <div className="h-[49px] flex items-center px-5">
        <h1 className="text-lg font-bold text-[#1d1c1d] truncate">{title}</h1>
        <div className="ml-auto flex items-center gap-x-2">{actions}</div>
      </div>
      {tabs && <div className="flex items-center gap-x-1 px-4 text-[13px]">{tabs}</div>}
    </div>
    <div className="flex-1 min-h-0 overflow-y-auto messages-scrollbar">{children}</div>
  </div>
);

export const Tab = ({
  active,
  onClick,
  children,
}: {
  active?: boolean;
  onClick?: () => void;
  children: ReactNode;
}) => (
  <button
    onClick={onClick}
    className={
      "px-2 pb-2 pt-0.5 border-b-2 flex items-center gap-x-1.5 " +
      (active
        ? "font-bold text-[#1d1c1d] border-[#1d1c1d]"
        : "text-muted-foreground hover:text-[#1d1c1d] border-transparent")
    }
  >
    {children}
  </button>
);

export const EmptyState = ({ icon, title, text }: { icon: ReactNode; title: string; text: string }) => (
  <div className="h-full min-h-[300px] flex flex-col items-center justify-center text-center gap-y-2 px-6">
    <div className="text-muted-foreground">{icon}</div>
    <p className="font-bold text-[#1d1c1d]">{title}</p>
    <p className="text-sm text-muted-foreground max-w-sm">{text}</p>
  </div>
);
