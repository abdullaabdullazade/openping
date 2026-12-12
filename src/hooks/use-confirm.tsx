// Promise-based confirmation dialog:
//   const [ConfirmDialog, confirm] = useConfirm("Delete?", "This can't be undone.");
//   if (await confirm()) ...   (render <ConfirmDialog /> somewhere)

import type React from "react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Answer = (ok: boolean) => void;

export const useConfirm = (
  title: string,
  message: string
): [() => React.JSX.Element, () => Promise<unknown>] => {
  // the resolver of the question currently on screen (null = dialog closed)
  const [pending, setPending] = useState<{ answer: Answer } | null>(null);

  const ask = () => new Promise<boolean>((answer) => setPending({ answer }));

  const settle = (ok: boolean) => {
    pending?.answer(ok);
    setPending(null);
  };

  const ConfirmDialog = () => (
    <Dialog open={!!pending} onOpenChange={() => setPending(null)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{message}</DialogDescription>
        </DialogHeader>
        <DialogFooter className="pt-2">
          <Button variant="outline" onClick={() => settle(false)}>
            Cancel
          </Button>
          <Button onClick={() => settle(true)}>Confirm</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  return [ConfirmDialog, ask];
};
