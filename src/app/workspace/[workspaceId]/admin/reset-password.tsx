"use client";

// "Reset password" in Admin › Members: a temporary password, shown once.

import { useState } from "react";
import { toast } from "sonner";

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useConfirm } from "@/hooks/use-confirm";
import { api } from "@/lib/backend/api";
import { useMutation } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";

type Person = { _id: Id<"members">; user: { name?: string; email?: string } };

export function useResetPassword(workspaceId: Id<"workspaces">) {
  const reset = useMutation(api.admin.resetPassword);
  const [result, setResult] = useState<{ person: Person; password: string } | null>(null);
  const [ConfirmDialog, confirm] = useConfirm(
    "Reset password?",
    "They are signed out everywhere and need the temporary password you get next. Two-factor authentication stays on."
  );

  const resetPassword = async (person: Person) => {
    if (!(await confirm())) return;
    try {
      const { password } = await reset({ workspaceId, memberId: person._id });
      setResult({ person, password });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't reset the password");
    }
  };
  const copy = () =>
    navigator.clipboard.writeText(result?.password ?? "").then(
      () => toast.success("Password copied"),
      () => toast.error("Couldn't copy. Select the password and copy it yourself.")
    );

  const dialogs = (
    <>
      <ConfirmDialog />
      <Dialog open={!!result} onOpenChange={(open) => !open && setResult(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Temporary password for {result?.person.user.name}</DialogTitle>
            <DialogDescription>
              Give it to them in person or by phone. It works once, for 24 hours, and they choose a new password when they sign in. You
              won&apos;t see it again after closing this window.
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <code className="flex-1 select-all rounded-md border bg-[#f8f8f8] px-3 py-2 text-[15px] text-[#1d1c1d]" data-temporary-password>
              {result?.password}
            </code>
            <button onClick={copy} className="h-9 rounded-md bg-[#007a5a] px-4 text-[15px] font-bold text-white hover:bg-[#148567]">
              Copy
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
  return { resetPassword, dialogs };
}
