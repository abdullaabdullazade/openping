// Slack's "Create a channel": name (# prefix, 80 chars), visibility, description.

import type { ChangeEvent, FormEvent } from "react";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Hash, Lock } from "lucide-react";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { api } from "@/lib/backend/api";
import { useMutation } from "@/lib/backend/react";
import { cn } from "@/lib/utils";
import { useCreateChannelModal } from "../store/use-create-channel-modal";

const NAME_MAX = 80;

// Slack channel names: lowercase, no spaces, at most 80 characters.
const toChannelName = (raw: string) => raw.replace(/\s+/g, "-").toLowerCase().slice(0, NAME_MAX);

export const CreateChannelModal = () => {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const createChannel = useMutation(api.channels.create);
  const [open, setOpen] = useCreateChannelModal();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [isPrivate, setIsPrivate] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  // closing always starts the next "Create a channel" from scratch
  const close = () => {
    setOpen(false);
    setName("");
    setDescription("");
    setIsPrivate(false);
    setError("");
  };

  const onName = (e: ChangeEvent<HTMLInputElement>) => {
    setName(toChannelName(e.target.value));
    setError("");
  };

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!name.trim()) return;
    setPending(true);
    try {
      const channelId = await createChannel({ workspaceId, name, description, isPrivate });
      close();
      router.push(`/workspace/${workspaceId}/channel/${channelId}`);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Couldn't create the channel");
    }
    setPending(false);
  };

  const option = (value: boolean, title: string, hint: string) => (
    <label
      key={title}
      className={cn(
        "flex cursor-pointer items-start gap-3 rounded-lg border p-3",
        isPrivate === value ? "border-[#1264a3] bg-[#e8f5fa]" : "hover:bg-[#f8f8f8]"
      )}
    >
      <input
        aria-label={title}
        type="radio"
        name="visibility"
        className="mt-1 accent-[#1264a3]"
        checked={isPrivate === value}
        onChange={() => setIsPrivate(value)}
      />
      <span>
        <span className="flex items-center gap-1 text-[15px] font-bold">
          {value ? <Lock className="size-3.5" /> : <Hash className="size-3.5" />} {title}
        </span>
        <span className="block text-[13px] text-[#616061]">{hint}</span>
      </span>
    </label>
  );

  return (
    <Dialog open={open} onOpenChange={(v) => (v ? setOpen(true) : close())}>
      <DialogContent className="max-w-[520px] gap-0 p-0">
        <form onSubmit={submit}>
          <div className="px-7 pb-2 pt-6">
            <DialogTitle className="text-[22px] font-black text-[#1d1c1d]">Create a channel</DialogTitle>
          </div>
          <div className="space-y-5 px-7 py-4">
            <div>
              <label htmlFor="channel-name" className="mb-1.5 block text-[15px] font-bold">
                Name
              </label>
              <div
                className={cn(
                  "flex h-11 items-center rounded-lg border px-3 focus-within:shadow-[0_0_0_3px_rgba(29,155,209,0.3)]",
                  error ? "border-[#e01e5a]" : "border-[#868686] focus-within:border-[#1264a3]"
                )}
              >
                {isPrivate ? <Lock className="size-4 text-[#616061]" /> : <Hash className="size-4 text-[#616061]" />}
                <input
                  id="channel-name"
                  className="ml-1.5 flex-1 text-[17px] outline-none"
                  placeholder="e.g. plan-budget"
                  value={name}
                  onChange={onName}
                  disabled={pending}
                  required
                  autoFocus
                />
                <span className="text-[13px] text-[#616061]">{NAME_MAX - name.length}</span>
              </div>
              {error ? (
                <p className="mt-1.5 text-[13px] text-[#e01e5a]">{error}</p>
              ) : (
                <p className="mt-1.5 text-[13px] text-[#616061]">
                  Channels are where conversations happen around a topic. Use a name that is easy to find and understand.
                </p>
              )}
            </div>
            <div>
              <p className="mb-1.5 text-[15px] font-bold">Visibility</p>
              <div className="space-y-2">
                {option(false, "Public", "Anyone in the workspace can find and join")}
                {option(true, "Private", "Only specific people can view and join — invite them after creating")}
              </div>
            </div>
            <div>
              <label htmlFor="channel-description" className="mb-1.5 block text-[15px] font-bold">
                Description <span className="font-normal text-[#616061]">(optional)</span>
              </label>
              <input
                id="channel-description"
                value={description}
                maxLength={250}
                onChange={(e) => setDescription(e.target.value)}
                disabled={pending}
                placeholder="What's this channel about?"
                className="h-11 w-full rounded-lg border border-[#868686] px-3 text-[15px] outline-none focus:border-[#1264a3] focus:shadow-[0_0_0_3px_rgba(29,155,209,0.3)]"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 border-t px-7 py-4">
            <button type="button" onClick={close} className="h-9 rounded-md border px-4 text-[15px] font-bold hover:bg-[#f8f8f8]">
              Cancel
            </button>
            <button
              type="submit"
              disabled={pending || !name}
              className="h-9 rounded-md bg-[#007a5a] px-4 text-[15px] font-bold text-white hover:bg-[#148567] disabled:bg-[#dddddd] disabled:text-[#868686]"
            >
              Create
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
