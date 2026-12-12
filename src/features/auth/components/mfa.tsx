"use client";

// Two-factor authentication (Slack: Account › Two-factor authentication):
// set up with an authenticator app (QR or key), keep recovery codes, turn off.
// MfaGate blocks a workspace that requires 2FA until it's set up.

import { useState } from "react";
import { toast } from "sonner";
import { Check, Copy, Download, ShieldCheck } from "lucide-react";

import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import { cn } from "@/lib/utils";
import { useAuthActions } from "@/lib/backend/auth";

const btn = "h-9 rounded-md px-4 text-[14px] font-bold disabled:opacity-50";
const primary = `${btn} bg-[#007a5a] text-white hover:bg-[#148567]`;
const secondary = `${btn} border border-[#868686] text-[#1d1c1d] hover:bg-[#f8f8f8]`;
const danger = `${btn} bg-[#e01e5a] text-white hover:bg-[#c41a4f]`;
const input =
  "h-10 w-full rounded-lg border border-[#868686] bg-white px-3 text-center text-[16px] tracking-[0.25em] text-[#1d1c1d] outline-none focus:border-[#1264a3] focus:shadow-[0_0_0_3px_rgba(29,155,209,0.3)]";

const errMsg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong");

/** Scan → confirm a code → recovery codes. `onDone` after the codes are saved. */
export function MfaSetup({ onDone }: { onDone: () => void }) {
  const setup = useMutation(api.mfa.setup);
  const enable = useMutation(api.mfa.enable);
  const [s, setS] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const start = async () => {
    setBusy(true);
    try {
      setS(await setup({}));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const confirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      setCodes((await enable({ code })).recoveryCodes);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  if (codes) return <RecoveryCodes codes={codes} onDone={onDone} />;
  if (!s) {
    return (
      <div className="space-y-3 text-[15px] text-[#1d1c1d]">
        <p>
          Two-factor authentication adds a second step when you sign in: a 6-digit code from an authenticator app on your
          phone (Google Authenticator, Microsoft Authenticator, 1Password…).
        </p>
        {error && <p className="text-sm text-[#e01e5a]">{error}</p>}
        <button className={primary} onClick={() => void start()} disabled={busy}>
          Set up two-factor authentication
        </button>
      </div>
    );
  }
  return (
    <form onSubmit={confirm} className="space-y-4 text-[15px] text-[#1d1c1d]" data-mfa-setup>
      <div>
        <p className="font-bold">1. Scan this QR code with your authenticator app</p>
        <div className="mt-2 flex items-start gap-4">
          <div
            className="size-[180px] shrink-0 overflow-hidden rounded-lg border border-[#dddddd] bg-[#fff] [&>svg]:size-full"
            dangerouslySetInnerHTML={{ __html: s.qr }}
          />
          <div className="min-w-0 text-sm text-[#616061]">
            Can&apos;t scan it? Enter this key instead:
            <code className="mt-1 block break-all rounded bg-[#f8f8f8] px-2 py-1 font-mono text-[13px] text-[#1d1c1d]" data-mfa-secret>
              {s.secret.match(/.{1,4}/g)?.join(" ")}
            </code>
          </div>
        </div>
      </div>
      <div>
        <label className="font-bold" htmlFor="mfa-code">
          2. Enter the 6-digit code the app shows
        </label>
        <input
          id="mfa-code"
          className={cn(input, "mt-2 block w-48")}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="123456"
          aria-label="Verification code"
          autoFocus
          required
        />
        {error && <p className="mt-2 text-sm text-[#e01e5a]">{error}</p>}
      </div>
      <button className={primary} disabled={busy || code.trim().length < 6}>
        Turn on
      </button>
    </form>
  );
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const text = codes.join("\n");
  return (
    <div className="space-y-3 text-[15px] text-[#1d1c1d]" data-mfa-recovery>
      <p className="flex items-center gap-2 font-bold text-[#007a5a]">
        <ShieldCheck className="size-5" /> Two-factor authentication is on
      </p>
      <p>
        Save these recovery codes somewhere safe. If you lose your phone, each one lets you sign in once. They won&apos;t be
        shown again.
      </p>
      <ul className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-lg border border-[#dddddd] bg-[#f8f8f8] px-4 py-3 font-mono text-[14px]">
        {codes.map((c) => (
          <li key={c} data-recovery-code>
            {c}
          </li>
        ))}
      </ul>
      <div className="flex gap-2">
        <button
          type="button"
          className={`${secondary} flex items-center gap-1.5`}
          onClick={() => {
            void navigator.clipboard.writeText(text);
            setCopied(true);
          }}
        >
          {copied ? <Check className="size-4" /> : <Copy className="size-4" />} {copied ? "Copied" : "Copy"}
        </button>
        <button
          type="button"
          className={`${secondary} flex items-center gap-1.5`}
          onClick={() => {
            const a = document.createElement("a");
            a.href = URL.createObjectURL(new Blob([text + "\n"], { type: "text/plain" }));
            a.download = "openping-recovery-codes.txt";
            a.click();
          }}
        >
          <Download className="size-4" /> Download
        </button>
        <button type="button" className={`${primary} ml-auto`} onClick={onDone}>
          I&apos;ve saved them
        </button>
      </div>
    </div>
  );
}

/** Code-confirmed action (turn off / new recovery codes). */
function ConfirmWithCode({
  label,
  action,
  onCancel,
  onDone,
  dangerous,
}: {
  label: string;
  action: (code: string) => Promise<unknown>;
  onCancel: () => void;
  onDone: (r: unknown) => void;
  dangerous?: boolean;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError("");
        try {
          onDone(await action(code));
        } catch (err) {
          setError(errMsg(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="text-[15px] text-[#1d1c1d]">Enter a code from your authenticator app (or a recovery code) to confirm.</p>
      <input
        className={cn(input, "block w-56")}
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder="123456"
        aria-label="Confirmation code"
        autoFocus
        required
      />
      {error && <p className="text-sm text-[#e01e5a]">{error}</p>}
      <div className="flex gap-2">
        <button type="button" className={secondary} onClick={onCancel}>
          Cancel
        </button>
        <button className={dangerous ? danger : primary} disabled={busy}>
          {label}
        </button>
      </div>
    </form>
  );
}

export function MfaDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const status = useQuery(api.mfa.status, open ? {} : "skip");
  const disable = useMutation(api.mfa.disable);
  const regen = useMutation(api.mfa.recoveryCodes);
  const [mode, setMode] = useState<"view" | "off" | "regen" | "setup">("view");
  const [codes, setCodes] = useState<string[] | null>(null);
  // keep the setup flow (and its recovery codes) up after 2FA turns on
  if (status && !status.enabled && mode === "view") setMode("setup");
  const close = () => {
    onOpenChange(false);
    setMode("view");
    setCodes(null);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (o ? onOpenChange(true) : close())}>
      <DialogContent className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle>Two-factor authentication</DialogTitle>
        </DialogHeader>
        {!status ? null : codes ? (
          <RecoveryCodes codes={codes} onDone={close} />
        ) : mode === "setup" ? (
          <MfaSetup onDone={close} />
        ) : mode === "off" ? (
          <ConfirmWithCode
            label="Turn off"
            dangerous
            action={(code) => disable({ code })}
            onCancel={() => setMode("view")}
            onDone={() => {
              toast.success("Two-factor authentication is off");
              close();
            }}
          />
        ) : mode === "regen" ? (
          <ConfirmWithCode
            label="Get new codes"
            action={(code) => regen({ code })}
            onCancel={() => setMode("view")}
            onDone={(r) => setCodes((r as { recoveryCodes: string[] }).recoveryCodes)}
          />
        ) : (
          <div className="space-y-4 text-[15px] text-[#1d1c1d]" data-mfa-on>
            <p className="flex items-center gap-2 font-bold text-[#007a5a]">
              <ShieldCheck className="size-5" /> On — you&apos;ll be asked for a code when you sign in
            </p>
            <p className="text-sm text-[#616061]">
              {status.recoveryLeft} of 10 recovery codes left.
              {status.requiredBy.length > 0 && " Your workspace requires two-factor authentication."}
            </p>
            <div className="flex gap-2">
              <button className={secondary} onClick={() => setMode("regen")}>
                New recovery codes
              </button>
              {status.requiredBy.length === 0 && (
                <button className={`${btn} text-[#e01e5a] hover:bg-[#e01e5a]/10`} onClick={() => setMode("off")}>
                  Turn off
                </button>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** A workspace that requires 2FA: nothing else until it's set up. */
export function MfaGate({ workspaceId, children }: { workspaceId: string; children: React.ReactNode }) {
  const status = useQuery(api.mfa.status, {});
  const { signOut } = useAuthActions();
  const need = !!status && !status.enabled && status.requiredBy.includes(workspaceId);
  // stays up after 2FA turns on, until the recovery codes are saved
  const [pinned, setPinned] = useState(false);
  if (need && !pinned) setPinned(true);
  // released (admin turned the requirement off) or done: back to the app
  if (!need && !(pinned && status?.requiredBy.includes(workspaceId))) return <>{children}</>;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-[#f8f8f8] px-4 py-16" data-mfa-gate>
      <div className="w-full max-w-[560px] rounded-xl border border-[#dddddd] bg-white p-8 shadow-sm">
        <h1 className="mb-2 text-2xl font-bold text-[#1d1c1d]">Your workspace requires two-factor authentication</h1>
        <p className="mb-6 text-[15px] text-[#616061]">An admin turned this on to keep the workspace secure. Set it up to continue.</p>
        <MfaSetup onDone={() => setPinned(false)} />
        <button onClick={() => void signOut()} className="mt-6 text-sm text-[#1264a3] hover:underline">
          Sign out
        </button>
      </div>
    </div>
  );
}
