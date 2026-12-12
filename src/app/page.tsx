"use client";

// Signed-in landing: go straight to your first workspace, or prompt to create one.

import { useEffect } from "react";
import { useRouter } from "next/navigation";

import { UserButton } from "@/features/auth/components/user-button";
import { useGetWorkspaces } from "@/features/workspaces/api/use-get-workspaces";
import { useCreateWorkSpaceModal } from "@/features/workspaces/store/use-create-workspace-modal";

export default function Home() {
  const router = useRouter();
  const [createOpen, setCreateOpen] = useCreateWorkSpaceModal();
  const { data: workspaces, isLoading } = useGetWorkspaces();
  const firstId = workspaces?.[0]?._id;

  useEffect(() => {
    if (isLoading) return;
    if (firstId) router.replace(`/workspace/${firstId}`);
    else if (!createOpen) setCreateOpen(true);
  }, [isLoading, firstId, createOpen, setCreateOpen, router]);

  return (
    <div className="min-h-screen flex items-center justify-center">
      <UserButton />
    </div>
  );
}
