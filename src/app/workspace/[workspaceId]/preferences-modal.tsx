// Workspace preferences (admins): rename the workspace or delete it.

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { DialogTrigger } from "@radix-ui/react-dialog";
import { TrashIcon } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useRemoveWorkspace } from "@/features/workspaces/api/use-remove-workspace";
import { useUpdateWorkspace } from "@/features/workspaces/api/use-update-workspace";
import { useConfirm } from "@/hooks/use-confirm";
import { useWorkspaceId } from "@/hooks/use-workspace-id";

interface PreferencesModalProps {
  open: boolean;
  setOpen: (open: boolean) => void;
  initialValue: string;
}

const card = "rounded-lg border bg-white px-5 py-4 cursor-pointer hover:bg-gray-50";

export const PreferencesModal = ({ open, setOpen, initialValue }: PreferencesModalProps) => {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const [name, setName] = useState(initialValue);
  const [renaming, setRenaming] = useState(false);
  const rename = useUpdateWorkspace();
  const remove = useRemoveWorkspace();
  const [ConfirmDialog, confirm] = useConfirm("Are you sure?", "This action is irreversible");

  const onRename = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    rename.mutate(
      { id: workspaceId, name },
      {
        onSuccess: () => {
          toast.success("Workspace updated!");
          setRenaming(false);
        },
        onError: () => toast.error("Failed to update"),
      }
    );
  };

  const onDelete = async () => {
    if (!(await confirm())) return;
    remove.mutate(
      { id: workspaceId },
      {
        onSuccess: () => {
          toast.success("Workspace removed");
          router.replace("/");
        },
        onError: () => toast.error("Failed to remove Workspace"),
      }
    );
  };

  const saving = rename.isPending;

  return (
    <>
      <ConfirmDialog />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="overflow-hidden bg-gray-50 p-0">
          <DialogHeader className="border-b bg-white p-4">
            <DialogTitle>{name}</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-y-2 px-4 pb-4">
            <Dialog open={renaming} onOpenChange={setRenaming}>
              <DialogTrigger asChild>
                <div className={card}>
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-semibold">Workspace name</p>
                    <p className="text-sm font-semibold text-[#1264a3] hover:underline">Edit</p>
                  </div>
                  <p className="text-sm">{name}</p>
                </div>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Rename this workspace</DialogTitle>
                </DialogHeader>
                <form className="space-y-4" onSubmit={onRename}>
                  <Input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={saving}
                    required
                    minLength={3}
                    maxLength={80}
                    placeholder="Workspace name e.g. 'Work', 'Personal', 'Home' "
                  />
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button variant="outline" disabled={saving}>
                        Cancel
                      </Button>
                    </DialogClose>
                    <Button disabled={saving}>Save</Button>
                  </DialogFooter>
                </form>
              </DialogContent>
            </Dialog>
            <button
              onClick={onDelete}
              disabled={remove.isPending}
              className={`${card} flex items-center gap-x-2 text-rose-600`}
            >
              <TrashIcon className="size-4" />
              <p className="text-sm font-semibold">Delete workspace</p>
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
};
