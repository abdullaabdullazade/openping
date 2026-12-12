// Square workspace button: jump to another workspace or start a new one.

import { useRouter } from "next/navigation";
import { Loader, Plus } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useGetWorkspace } from "@/features/workspaces/api/use-get-workspace";
import { useGetWorkspaces } from "@/features/workspaces/api/use-get-workspaces";
import { useCreateWorkSpaceModal } from "@/features/workspaces/store/use-create-workspace-modal";
import { useWorkspaceId } from "@/hooks/use-workspace-id";

const tile = "relative mr-2 flex size-9 items-center justify-center overflow-hidden rounded-md text-lg font-semibold";
const initial = (name: string) => name.charAt(0).toUpperCase();

const WorkspaceSwitcher = () => {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const [, setCreateOpen] = useCreateWorkSpaceModal();
  const { data: current, isLoading } = useGetWorkspace({ id: workspaceId });
  const { data: all } = useGetWorkspaces();
  const others = all?.filter((w) => w?._id !== workspaceId) ?? [];
  const go = (id: string) => router.push(`/workspace/${id}`);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button className="relative size-9 overflow-hidden bg-[#ABABAD] text-xl font-semibold text-slate-800 hover:bg-[#ABABAD]/80">
          {isLoading ? <Loader /> : current && initial(current.name)}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="bottom" align="start" className="w-64">
        <DropdownMenuItem
          className="cursor-pointer flex-col items-start justify-start capitalize"
          onClick={() => go(workspaceId)}
        >
          {current?.name}
          <span className="text-xs text-muted-foreground">Active workspace</span>
        </DropdownMenuItem>
        {others.map((w) => (
          <DropdownMenuItem key={w._id} className="cursor-pointer capitalize" onClick={() => go(w._id)}>
            <div className={`${tile} bg-[#616061] text-white`}>{initial(w.name)}</div>
            <p className="truncate"> {w.name}</p>
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem className="cursor-pointer" onClick={() => setCreateOpen(true)}>
          <div className={`${tile} bg-[#F2F2F2] text-slate-800`}>
            <Plus />
          </div>
          Create a new workspace
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

export default WorkspaceSwitcher;
