"use client";

import "@/lib/effect-guard";

import { ReactNode, useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Loader, WifiOff } from "lucide-react";

import { useAuthState } from "@/lib/backend/auth";
import { ConnectionBanner, useServerOnline } from "./connection-banner";

const PUBLIC_PATHS = ["/auth"];
// pages for machines, not people: no sign-in redirect, no app chrome
// (/recording-template is filmed by LiveKit Egress when a huddle is recorded)
const BARE_PATHS = ["/recording-template"];

/**
 * Client-side route guard (replaces the old Convex auth middleware).
 * The Rust server still enforces auth on every API call - this guard only
 * controls navigation. While the server is unreachable nobody is sent to the
 * sign-in page: the session is only "gone" when the server says so.
 */
export function BackendProvider({ children }: { children: ReactNode }) {
  const authed = useAuthState();
  const pathname = usePathname();
  const router = useRouter();
  const online = useServerOnline();
  const isPublic = PUBLIC_PATHS.includes(pathname);
  const isBare = BARE_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));

  useEffect(() => {
    if (authed === "loading" || isBare) return;
    if (!authed && !isPublic) {
      // come back here after signing in (e.g. an invitation link)
      const back = window.location.pathname + window.location.search;
      let signedOut = false;
      try {
        signedOut = sessionStorage.getItem("openping.signedOut") === "1";
        sessionStorage.removeItem("openping.signedOut");
      } catch {
        /* private mode */
      }
      router.replace(!signedOut && back && back !== "/" ? `/auth?next=${encodeURIComponent(back)}` : "/auth");
    }
    if (authed && isPublic) {
      const next = new URLSearchParams(window.location.search).get("next");
      router.replace(next && next.startsWith("/") && !next.startsWith("//") ? next : "/");
    }
  }, [authed, isPublic, isBare, router]);

  if (isBare) return <>{children}</>;
  const redirecting = authed === "loading" || (!authed && !isPublic) || (authed && isPublic);
  if (!redirecting)
    return (
      <>
        <ConnectionBanner />
        {children}
      </>
    );
  return (
    <div className="flex h-full min-h-screen flex-col items-center justify-center gap-3 text-muted-foreground">
      {online ? (
        <Loader className="size-6 animate-spin" />
      ) : (
        <>
          <WifiOff className="size-6" />
          <p className="text-sm">Can&apos;t reach the server. Reconnecting…</p>
        </>
      )}
    </div>
  );
}
