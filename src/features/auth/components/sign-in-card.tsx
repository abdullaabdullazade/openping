// "Sign in to OpenPing": SSO button (when configured), email + password,
// then a two-factor code step when the account has 2FA on.

import type { FormEvent } from "react";
import { useEffect, useState } from "react";

import { useAuthActions } from "@/lib/backend/auth";
import type { SignInFlow } from "../types";
import { AuthButton, AuthError, AuthHeading, AuthInput, AuthSwitch } from "./auth-form";

interface SignInCardProps {
  setState: (state: SignInFlow) => void;
}

type SsoConfig = { enabled: boolean; label?: string; passwordLogin: boolean };
const NO_SSO: SsoConfig = { enabled: false, passwordLogin: true };

const queryParam = (key: string) =>
  typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get(key);

export const SignInCard = ({ setState }: SignInCardProps) => {
  const { signIn, verifyMfa } = useAuthActions();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // set once the password checks out and a second factor is required
  const [mfaTicket, setMfaTicket] = useState<string | null>(null);
  const [code, setCode] = useState("");
  // signed in with a temporary password: choose a new one (null = not asked)
  const [newPassword, setNewPassword] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // the OIDC callback bounces back here with ?sso_error=... on failure
  const [error, setError] = useState(() => queryParam("sso_error") ?? "");

  // single sign-on (Keycloak / AD over OIDC, or direct SAML), when set up
  const [sso, setSso] = useState<SsoConfig | null>(null);
  const [saml, setSaml] = useState<SsoConfig | null>(null);
  useEffect(() => {
    const load = (url: string, set: (c: SsoConfig) => void) =>
      fetch(url)
        .then((res) => (res.ok ? res.json() : null))
        .then((cfg: SsoConfig | null) => set(cfg ?? NO_SSO))
        .catch(() => set(NO_SSO));
    load("/api/auth/oidc/config", setSso);
    load("/api/auth/saml/config", setSaml);
  }, []);

  const startSso = (kind: "oidc" | "saml") => {
    const next = queryParam("next") ?? "/";
    window.location.href = `/api/auth/${kind}/${kind === "oidc" ? "start" : "login"}?next=${encodeURIComponent(next)}`;
  };

  const run = (work: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    work().finally(() => setBusy(false));
  };

  const submitPassword = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    run(() =>
      signIn("password", { email, password, flow: "signIn", newPassword: newPassword ?? undefined })
        .then((res) => {
          if (res?.newPasswordRequired) setNewPassword("");
          if (res?.mfaTicket) setMfaTicket(res.mfaTicket);
        })
        .catch((err: Error) => setError(err?.message || "Invalid email or password"))
    );
  };

  const submitCode = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const ticket = mfaTicket;
    if (!ticket) return;
    run(() =>
      verifyMfa(ticket, code).catch((err: Error) => {
        setError(err.message);
        if (/expired/i.test(err.message)) setMfaTicket(null);
      })
    );
  };

  const startOver = () => {
    setMfaTicket(null);
    setNewPassword(null);
    setPassword("");
    setCode("");
    setError("");
  };

  if (mfaTicket) {
    return (
      <div>
        <AuthHeading title="Two-factor authentication" subtitle="Enter the 6-digit code from your authenticator app." />
        <AuthError message={error} />
        <form className="space-y-3" onSubmit={submitCode}>
          <AuthInput
            value={code}
            onChange={(e) => setCode(e.target.value)}
            disabled={busy}
            placeholder="123456"
            aria-label="Authentication code"
            inputMode="numeric"
            autoComplete="one-time-code"
            className="text-center tracking-[0.3em]"
            autoFocus
            required
          />
          <AuthButton type="submit" disabled={busy}>
            Verify
          </AuthButton>
        </form>
        <p className="mt-4 text-center text-[15px] text-[#616061]">
          Lost your phone? Enter one of your recovery codes instead.
        </p>
        <AuthSwitch text="Not you?" action="Start over" onClick={startOver} />
      </div>
    );
  }

  if (newPassword !== null) {
    return (
      <div>
        <AuthHeading title="Choose a new password" subtitle="You signed in with a temporary password. Pick your own to continue." />
        <AuthError message={error} />
        <form className="space-y-3" onSubmit={submitPassword}>
          <AuthInput
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            disabled={busy}
            placeholder="At least 8 characters"
            aria-label="New password"
            type="password"
            autoComplete="new-password"
            minLength={8}
            autoFocus
            required
          />
          <AuthButton type="submit" disabled={busy}>
            Save and sign in
          </AuthButton>
        </form>
        <AuthSwitch text="Not you?" action="Start over" onClick={startOver} />
      </div>
    );
  }

  // until the config arrives, show the password form as before
  const showPasswordForm = (!sso || sso.passwordLogin) && (!saml || saml.passwordLogin);
  const anySso = sso?.enabled || saml?.enabled;

  return (
    <div>
      <AuthHeading title="Sign in to OpenPing" subtitle="We suggest using the email address you use at work." />
      <AuthError message={error} />
      {anySso && (
        <>
          <div className="space-y-3">
            {sso?.enabled && (
              <AuthButton type="button" onClick={() => startSso("oidc")}>
                {sso.label ?? "Sign in with SSO"}
              </AuthButton>
            )}
            {saml?.enabled && (
              <AuthButton type="button" onClick={() => startSso("saml")}>
                {saml.label ?? "Sign in with SAML"}
              </AuthButton>
            )}
          </div>
          {showPasswordForm && (
            <div className="my-5 flex items-center gap-3 text-[13px] text-[#616061]">
              <hr className="flex-1" /> OR <hr className="flex-1" />
            </div>
          )}
        </>
      )}
      {showPasswordForm && (
        <>
          <form className="space-y-3" onSubmit={submitPassword}>
            <AuthInput
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={busy}
              placeholder="name@work-email.com"
              aria-label="Email"
              type="email"
              autoComplete="email"
              autoFocus
              required
            />
            <AuthInput
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={busy}
              placeholder="Password"
              aria-label="Password"
              type="password"
              autoComplete="current-password"
              required
            />
            <AuthButton type="submit" disabled={busy}>
              Sign In With Email
            </AuthButton>
          </form>
          <p className="mt-4 text-center text-[15px] text-[#616061]">Forgot your password? Ask a workspace admin to reset it.</p>
          <AuthSwitch text="New to OpenPing?" action="Create an account" onClick={() => setState("signUp")} />
        </>
      )}
    </div>
  );
};
