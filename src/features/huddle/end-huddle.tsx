"use client";

import { X } from "lucide-react";
import { toast } from "sonner";

import { useConfirm } from "@/hooks/use-confirm";
import { api } from "@/lib/backend/api";
import { useMutation } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";

/** Ends the call for everyone in it ("Leave" only leaves). */
export function EndHuddleButton({ workspaceId, huddleId }: { workspaceId: Id<"workspaces">; huddleId: Id<"huddles"> }) {
  const end = useMutation(api.huddles.end);
  const [ConfirmDialog, confirm] = useConfirm("End huddle for everyone?", "The call closes for all participants.");

  const onClick = async () => {
    if (!(await confirm())) return;
    try {
      await end({ workspaceId, huddleId });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't end the huddle");
    }
  };
  return (
    <>
      <ConfirmDialog />
      <button
        type="button"
        onClick={() => void onClick()}
        className="flex h-12 items-center justify-center gap-2 rounded-full border border-[#e01e5a] px-5 text-sm font-bold text-white transition hover:bg-[#e01e5a]/20"
      >
        <X className="size-5" /> End for all
      </button>
    </>
  );
}
