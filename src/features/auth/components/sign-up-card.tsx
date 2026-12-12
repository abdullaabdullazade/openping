// "Create your account" form on the auth page.

import type { FormEvent } from "react";
import { useState } from "react";

import { useAuthActions } from "@/lib/backend/auth";
import type { SignInFlow } from "../types";
import { AuthButton, AuthError, AuthHeading, AuthInput, AuthSwitch } from "./auth-form";

interface SignUpCardProps {
  setState: (state: SignInFlow) => void;
}

// An invitation link passes the invited address along as ?email=.
const invitedEmail = () =>
  typeof window === "undefined" ? "" : (new URLSearchParams(window.location.search).get("email") ?? "");

export const SignUpCard = ({ setState }: SignUpCardProps) => {
  const { signIn } = useAuthActions();
  const [form, setForm] = useState(() => ({ name: "", email: invitedEmail(), password: "", repeat: "" }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const field = (key: keyof typeof form) => ({
    value: form[key],
    onChange: (e: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: e.target.value })),
    disabled: busy,
  });

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (form.password !== form.repeat) return setError("Passwords do not match");
    setBusy(true);
    setError("");
    const { name, email, password } = form;
    signIn("password", { name, email, password, flow: "signUp" })
      .catch((err: unknown) => setError(err instanceof Error && err.message ? err.message : "Something went wrong"))
      .finally(() => setBusy(false));
  };

  return (
    <div>
      <AuthHeading title="Create your account" subtitle="Use your work email and choose a strong password." />
      <AuthError message={error} />
      <form className="space-y-3" onSubmit={submit}>
        <AuthInput {...field("name")} placeholder="Full name" aria-label="Full name" autoComplete="name" autoFocus required />
        <AuthInput {...field("email")} placeholder="name@work-email.com" aria-label="Email" type="email" autoComplete="email" required />
        <AuthInput {...field("password")} placeholder="Password" aria-label="Password" type="password" autoComplete="new-password" minLength={8} required />
        <AuthInput {...field("repeat")} placeholder="Confirm password" aria-label="Confirm password" type="password" autoComplete="new-password" required />
        <AuthButton type="submit" disabled={busy}>
          Create Account
        </AuthButton>
      </form>
      <AuthSwitch text="Already using OpenPing?" action="Sign in" onClick={() => setState("signIn")} />
    </div>
  );
};
