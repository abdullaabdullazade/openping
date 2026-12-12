"use client";

// Join a workspace with its six-character code (the "Copy Link" invite).

import { useEffect } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader } from "lucide-react";
import VerificationInput from "react-verification-input";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { useGetWorkspaceInfo } from "@/features/workspaces/api/use-get-workspace-info";
import { useJoin } from "@/features/workspaces/api/use-join";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { cn } from "@/lib/utils";

const codeBox = {
  character:
    "uppercase h-auto rounded-md border border-gray-300 flex items-center justify-center text-lg font-medium text-gray-500",
  characterInactive: "bg-muted",
  characterSelected: "bg-white text-black",
  characterFilled: "bg-white text-black",
};

const JoinPage = () => {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const home = `/workspace/${workspaceId}`;
  const join = useJoin();
  const { data: info, isLoading } = useGetWorkspaceInfo({ id: workspaceId });
  const alreadyIn = !!info?.isMember;

  useEffect(() => {
    if (!alreadyIn) return;
    router.push(home);
    toast.success("Already a part of this workspace");
  }, [alreadyIn, router, home]);

  const submit = (joinCode: string) =>
    join.mutate(
      { workspaceId, joinCode },
      {
        onSuccess: () => {
          router.replace(home);
          toast.success("Workspace joined");
        },
        onError: () => toast.error("Failed to join workspace"),
      }
    );

  if (isLoading) {
    return (
      <div className="h-full flex items-center justify-center">
        <Loader className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-y-8 rounded-lg bg-white p-8 shadow-md">
      <Image src="/logo.svg" width={60} height={60} alt="OpenPing" />
      <div className="flex max-w-md flex-col items-center justify-center gap-y-4">
        <div className="flex flex-col items-center justify-center gap-y-2">
          <h1 className="text-2xl font-bold">Join {info?.name}</h1>
          <p className="text-md text-muted-foreground">Enter the workspace code to join</p>
        </div>
        {/* lang="en": the page is "az", where uppercase turns i into İ */}
        <div lang="en">
        <VerificationInput
          length={6}
          autoFocus
          onComplete={submit}
          classNames={{
            container: cn("flex gap-x-2", join.isPending && "opacity-50 cursor-not-allowed"),
            ...codeBox,
          }}
        />
        </div>
      </div>
      <div className="flex gap-x-4">
        <Button size="lg" variant="outline" asChild>
          <Link href="/"> Back to home</Link>
        </Button>
      </div>
    </div>
  );
};

export default JoinPage;
