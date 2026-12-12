"use client";

// An email invitation link. Signed-out visitors are sent to sign up first
// (the guard brings them back here); then "Join" adds them to the workspace.

import { useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { Loader } from "lucide-react";

import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import { useAuthActions } from "@/lib/backend/auth";
import { useCurrentUser } from "@/features/auth/components/api/use-current-user";
import { Button } from "@/components/ui/button";

export default function InvitePage() {
  const { token } = useParams<{ token: string }>();
  const router = useRouter();
  const info = useQuery(api.invites.info, { token }) as
    | { workspaceId: string; workspaceName: string; email: string; status: "ok" | "used" | "expired" }
    | null
    | undefined;
  const { data: me } = useCurrentUser();
  const accept = useMutation(api.invites.accept);
  const { signOut } = useAuthActions();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const join = async () => {
    setBusy(true);
    setError("");
    try {
      const ws = await accept({ token });
      router.replace(`/workspace/${ws}`);
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "Couldn't join");
      setBusy(false);
    }
  };

  const card = (body: React.ReactNode) => (
    <div className="flex min-h-screen items-center justify-center bg-[#f8f8f8] p-4">
      <div className="w-full max-w-[440px] rounded-xl border bg-white p-8 text-center shadow-sm" data-invite-page>
        {body}
      </div>
    </div>
  );

  if (info === undefined || me === undefined) return card(<Loader className="mx-auto size-6 animate-spin text-[#616061]" />);
  if (!info || info.status !== "ok")
    return card(
      <>
        <p className="text-xl font-black">This invitation isn&apos;t valid</p>
        <p className="mt-2 text-sm text-[#616061]">
          {info?.status === "used" ? "It was already used." : info?.status === "expired" ? "It has expired." : "The link is wrong or was revoked."} Ask an admin for a new one.
        </p>
      </>
    );
  const wrongUser = me && me.email?.toLowerCase() !== info.email;
  return card(
    <>
      <p className="text-sm text-[#616061]">You&apos;ve been invited to join</p>
      <p className="mt-1 text-2xl font-black text-[#1d1c1d]">{info.workspaceName}</p>
      <p className="mt-3 text-sm text-[#616061]">Invitation for <b className="text-[#1d1c1d]">{info.email}</b></p>
      {wrongUser ? (
        <>
          <p className="mt-4 text-sm text-[#e01e5a]">You&apos;re signed in as {me?.email}. Sign in as {info.email} to accept.</p>
          <Button variant="outline" className="mt-4" onClick={() => signOut()}>
            Sign out
          </Button>
        </>
      ) : (
        <Button onClick={join} disabled={busy} className="mt-6 w-full bg-[#007a5a] text-white hover:bg-[#148567]">
          {busy ? "Joining…" : `Join ${info.workspaceName}`}
        </Button>
      )}
      {error && <p className="mt-3 text-sm text-[#e01e5a]">{error}</p>}
    </>
  );
}
