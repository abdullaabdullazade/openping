"use client";

// "Add a new workspace" dialog (opened from the workspace switcher).

import type { FormEvent } from "react";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useCreateWorkspace } from "../api/use-create-workspaces";
import { useCreateWorkSpaceModal } from "../store/use-create-workspace-modal";

export const CreateWorkSpaceModal = () => {
  const router = useRouter();
  const [open, setOpen] = useCreateWorkSpaceModal();
  const [name, setName] = useState("");
  const { mutate: createWorkspace, isPending } = useCreateWorkspace();

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void createWorkspace(
      { name },
      {
        onSuccess: (id) => {
          toast.success("Workspace created!");
          router.push(`/workspace/${id}`);
          setOpen(false);
        },
      }
    );
  };

  return (
    <Dialog open={open} onOpenChange={() => setOpen(false)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add a new workspace</DialogTitle>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Workspace name e.g. 'Work', 'Personal', 'Home'"
            minLength={3}
            disabled={isPending}
            autoFocus
            required
          />
          <div className="flex justify-end">
            <Button type="submit">Create</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
