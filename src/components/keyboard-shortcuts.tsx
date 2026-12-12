"use client";

// Slack's global keyboard shortcuts:
//   Alt+↑ / Alt+↓            previous / next channel or DM in the sidebar
//   Alt+Shift+↑ / Alt+Shift+↓ previous / next unread channel or DM
//   Shift+Esc                mark everything as read
//   Ctrl+/                   this list
// (Ctrl+K search and Esc to close panels live in the top bar.)

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/backend/api";
import { useMutation } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";

const SHORTCUTS: [string, string][] = [
  ["Ctrl K", "Search / jump to a conversation"],
  ["Alt ↑  /  Alt ↓", "Previous / next channel or DM"],
  ["Alt Shift ↑  /  Alt Shift ↓", "Previous / next unread"],
  ["Shift Esc", "Mark all messages as read"],
  ["Esc", "Close the thread or profile panel"],
  ["↑", "Edit your last message (empty composer)"],
  ["Enter  /  Shift Enter", "Send / new line"],
  ["/", "Slash commands (at the start of a message)"],
  ["@", "Mention someone"],
  ["Ctrl /", "Show keyboard shortcuts"],
];

export function KeyboardShortcuts({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const router = useRouter();
  const [help, setHelp] = useState(false);
  const markAll = useMutation(api.unread.markAllRead);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "/") {
        e.preventDefault();
        setHelp((h) => !h);
        return;
      }
      if (e.key === "Escape" && e.shiftKey) {
        e.preventDefault();
        markAll({ workspaceId })
          .then(() => toast.success("All messages marked as read"))
          .catch(() => toast.error("Couldn't mark everything read"));
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        // Alt+arrows also work while typing, like Slack
        const items = [...document.querySelectorAll<HTMLAnchorElement>("a[data-nav]")].filter(
          (a) => !e.shiftKey || a.hasAttribute("data-unread")
        );
        const all = [...document.querySelectorAll<HTMLAnchorElement>("a[data-nav]")];
        const here = all.findIndex((a) => a.pathname === location.pathname);
        if (!items.length) {
          if (e.shiftKey) toast("You're all caught up");
          return;
        }
        e.preventDefault();
        const dir = e.key === "ArrowDown" ? 1 : -1;
        let next: HTMLAnchorElement | undefined;
        if (!e.shiftKey) {
          next = items[(here + dir + items.length) % items.length] ?? items[0];
        } else {
          // first unread after (or before) the current position, wrapping around
          const pos = (a: HTMLAnchorElement) => all.indexOf(a);
          const after = items.filter((a) => (dir > 0 ? pos(a) > here : pos(a) < here));
          next = dir > 0 ? (after[0] ?? items[0]) : (after.at(-1) ?? items.at(-1));
        }
        if (next) router.push(next.pathname);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router, markAll, workspaceId]);

  return (
    <Dialog open={help} onOpenChange={setHelp}>
      <DialogContent className="max-w-[520px] gap-0 p-0">
        <div className="border-b px-7 pb-4 pt-6">
          <DialogTitle className="text-[22px] font-black text-[#1d1c1d]">Keyboard shortcuts</DialogTitle>
        </div>
        <ul className="max-h-[60vh] overflow-y-auto px-7 py-3">
          {SHORTCUTS.map(([keys, what]) => (
            <li key={keys} className="flex items-center justify-between gap-4 py-2 text-[15px]">
              <span className="text-[#1d1c1d]">{what}</span>
              <span className="flex shrink-0 gap-1">
                {keys.split("  /  ").map((k, i) => (
                  <span key={k} className="flex items-center gap-1">
                    {i > 0 && <span className="text-[#616061]">/</span>}
                    {k.split(" ").map((part) => (
                      <kbd
                        key={part}
                        className="min-w-6 rounded border border-[#1d1c1d]/20 bg-[#f8f8f8] px-1.5 py-0.5 text-center font-mono text-[12px] text-[#1d1c1d] shadow-[0_1px_0_rgba(0,0,0,0.15)]"
                      >
                        {part}
                      </kbd>
                    ))}
                  </span>
                ))}
              </span>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
