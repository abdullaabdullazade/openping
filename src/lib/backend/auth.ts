"use client";

// Auth with the same shape as @convex-dev/auth/react's useAuthActions.
// Server mode: Rust server sets an httpOnly session cookie.
// Mock mode: in-browser accounts.

import { useSyncExternalStore } from "react";
import { BACKEND_MODE } from "./mode";
import { clearCache, closeSocket, ensureSocket, invalidateAll, isTransient, rpc, rpcAuth, setUnauthorizedHandler } from "./remote";
import { commit, getDb, getServerVersion, getSessionUserId, getVersion, insert, setSessionUserId, subscribe } from "./store";

type PasswordParams = {
  email: string;
  password: string;
  name?: string;
  /** instead of a temporary password from an administrator */
  newPassword?: string;
  flow: "signIn" | "signUp";
};

/** What the sign-in card does next: nothing, ask for a code, ask for a new password. */
type SignInResult = { signingIn: boolean; mfaTicket?: string; newPasswordRequired?: boolean };

// ---- server mode -------------------------------------------------------------

let remoteAuthed: "loading" | boolean = "loading";
const authListeners = new Set<() => void>();
const setRemoteAuthed = (v: boolean) => {
  remoteAuthed = v;
  authListeners.forEach((l) => l());
};
setUnauthorizedHandler(() => {
  if (remoteAuthed === true) {
    closeSocket();
    clearCache();
    setRemoteAuthed(false);
  }
});
let checked = false;
function checkSession(attempt = 0) {
  if ((checked && attempt === 0) || typeof window === "undefined") return;
  checked = true;
  rpc<unknown>("users.current", {})
    .then((u) => setRemoteAuthed(!!u))
    .catch((e) => {
      // server unreachable is not "signed out": stay on "loading" (the
      // provider shows a reconnecting screen) and ask again
      if (isTransient(e)) setTimeout(() => checkSession(attempt + 1), Math.min(1000 * 2 ** attempt, 10_000));
      else setRemoteAuthed(false);
    });
}

async function remoteSignIn(params: PasswordParams): Promise<SignInResult> {
  const r = await rpcAuth<{ mfaRequired?: boolean; ticket?: string; newPasswordRequired?: boolean }>(params.flow === "signUp" ? "signup" : "signin", {
    email: params.email,
    password: params.password,
    name: params.name ?? "",
    newPassword: params.newPassword,
  });
  if (r.newPasswordRequired) return { signingIn: false, newPasswordRequired: true };
  // 2FA on: the sign-in card asks for the code next
  if (r.mfaRequired && r.ticket) return { signingIn: false, mfaTicket: r.ticket };
  return finishSignIn();
}

/** Second sign-in step: the authenticator (or recovery) code. */
async function verifyMfa(ticket: string, code: string) {
  await rpcAuth("mfa", { ticket, code });
  return finishSignIn();
}

function finishSignIn() {
  clearCache();
  setRemoteAuthed(true);
  ensureSocket();
  return { signingIn: true };
}

/** What still has to reach the server while the session is valid. */
export const beforeSignOut = new Set<() => Promise<unknown> | undefined>();

/** Ends every other session of this account; this browser stays signed in. */
async function signOutOthers() {
  await rpcAuth("signout-others");
}

async function remoteSignOut() {
  try {
    sessionStorage.setItem("openping.signedOut", "1");
  } catch {
    /* private mode */
  }
  await Promise.allSettled([...beforeSignOut].map((f) => f()));
  await rpcAuth("signout").catch(() => {});
  closeSocket();
  clearCache();
  setRemoteAuthed(false);
  invalidateAll();
}

// ---- mock mode ---------------------------------------------------------------

async function mockSignIn(params: PasswordParams) {
  const db = getDb();
  const email = params.email.trim().toLowerCase();

  if (params.flow === "signUp") {
    if (db.passwords[email]) throw new Error("Account already exists");
    const userId = insert("users", { name: params.name || email, email });
    db.passwords[email] = params.password;
    commit();
    setSessionUserId(userId);
    return { signingIn: true };
  }

  const user = db.users.find((u) => u.email?.toLowerCase() === email);
  if (!user || db.passwords[email] !== params.password) {
    throw new Error("Invalid email or password");
  }
  setSessionUserId(user._id);
  return { signingIn: true };
}

// ---- public API --------------------------------------------------------------

async function signIn(provider: string, params?: PasswordParams): Promise<SignInResult> {
  if (provider !== "password" || !params) {
    throw new Error("Only email/password sign-in is enabled (no external OAuth).");
  }
  return BACKEND_MODE === "server" ? remoteSignIn(params) : mockSignIn(params);
}

async function signOut() {
  if (BACKEND_MODE === "server") return remoteSignOut();
  setSessionUserId(null);
}

export function useAuthActions() {
  return { signIn, signOut, verifyMfa, signOutOthers };
}

const subRemote = (l: () => void) => {
  authListeners.add(l);
  checkSession();
  return () => void authListeners.delete(l);
};

/** "loading" during SSR/first paint, then true/false. */
export function useAuthState(): "loading" | boolean {
  const remote = useSyncExternalStore(subRemote, () => remoteAuthed, () => "loading" as const);
  const v = useSyncExternalStore(subscribe, getVersion, getServerVersion);
  if (BACKEND_MODE === "server") return remote;
  if (v < 0) return "loading";
  return !!getSessionUserId();
}
