"use client";

// Blocking "Terms of service" dialog: when the workspace publishes new terms,
// everyone must accept them before using it. The server enforces this too
// (every workspace call fails with code "terms_required" until accepted);
// this only renders the dialog instead of a half-broken app.

import { useState } from "react";
import { toast } from "sonner";

import { useAuthActions } from "@/lib/backend/auth";
import { useMutation, useQuery } from "@/lib/backend/react";
import { invalidateAll } from "@/lib/backend/remote";
import type { Id } from "@/lib/backend/types";

import { terms } from "./api";
import { Markdown } from "./markdown";

export function TermsGate({ workspaceId, children }: { workspaceId: Id<"workspaces">; children: React.ReactNode }) {
  const t = useQuery(terms.get, { workspaceId });
  const accept = useMutation(terms.accept);
  const { signOut } = useAuthActions();
  const [busy, setBusy] = useState(false);
  const [read, setRead] = useState(false);
  if (!t || t.accepted) return <>{children}</>;

  const onAccept = async () => {
    setBusy(true);
    try {
      await accept({ workspaceId, version: t.version });
      // everything that failed while the terms were pending loads again
      invalidateAll();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't accept the terms");
      invalidateAll(); // the terms may have changed meanwhile: show the new ones
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-[#f8f8f8] px-4 py-12" data-terms-gate role="dialog" aria-modal="true" aria-labelledby="terms-title">
      <div className="flex max-h-[calc(100vh-6rem)] w-full max-w-[680px] flex-col rounded-xl border border-[#dddddd] bg-white shadow-sm">
        <div className="border-b border-[#dddddd] px-8 py-5">
          <h1 id="terms-title" className="text-2xl font-bold text-[#1d1c1d]">
            Terms of service
          </h1>
          <p className="mt-1 text-[14px] text-[#616061]">
            {t.version > 1 ? "The terms were updated. " : ""}Read and accept them to continue to the workspace.
            {t.updatedAt ? ` Version ${t.version}, ${new Date(t.updatedAt).toLocaleDateString()}.` : ""}
          </p>
        </div>
        <div
          className="min-h-0 flex-1 overflow-y-auto px-8 py-4"
          data-terms-body
          onScroll={(e) => {
            const el = e.currentTarget;
            if (el.scrollTop + el.clientHeight >= el.scrollHeight - 16) setRead(true);
          }}
          ref={(el) => {
            // short terms fit without scrolling
            if (el && el.scrollHeight <= el.clientHeight + 16 && !read) setRead(true);
          }}
        >
          <Markdown text={t.body} />
        </div>
        <div className="flex items-center gap-3 border-t border-[#dddddd] px-8 py-4">
          <button onClick={() => void signOut()} className="text-sm text-[#1264a3] hover:underline">
            Sign out
          </button>
          {!read && <span className="ml-auto text-[13px] text-[#616061]">Scroll to the end to accept</span>}
          <button
            onClick={() => void onAccept()}
            disabled={busy || !read}
            className="ml-auto h-9 rounded-md bg-[#007a5a] px-5 text-[14px] font-bold text-white hover:bg-[#148567] disabled:opacity-50"
          >
            I accept
          </button>
        </div>
      </div>
    </div>
  );
}
