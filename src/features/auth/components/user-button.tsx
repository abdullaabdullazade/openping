"use client";

// Slack's account menu: who you are + presence, "Update your status",
// "Set yourself as away/active", "Edit profile", "Sign out".

import { useState } from "react";
import { useParams } from "next/navigation";
import { toast } from "sonner";
import { BellOff, BellRing, Check, Loader, LogOut, Moon, MonitorSmartphone, ShieldCheck, Smile, Volume2, VolumeX, X } from "lucide-react";
import { setTheme, useTheme, type Theme } from "@/lib/theme";
import { MfaDialog } from "./mfa";
import { playNotificationSound, setSoundOn, useSoundOn } from "@/lib/sound";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { DND_PRESETS, pausedLabel, useDnd } from "@/features/members/dnd";
import { EmojiPopover } from "@/components/emoji-popover";
import { api } from "@/lib/backend/api";
import { useAuthActions } from "@/lib/backend/auth";
import { useMutation, useQuery } from "@/lib/backend/react";
import { uploadFile } from "@/lib/backend/upload";
import type { Id, MemberDoc } from "@/lib/backend/types";
import { cn } from "@/lib/utils";
import { useCurrentMember } from "@/features/members/api/use-current-member";
import { useCurrentUser } from "./api/use-current-user";

const PRESETS: { emoji: string; text: string; clear: Clear }[] = [
  { emoji: "📅", text: "In a meeting", clear: "1h" },
  { emoji: "🚌", text: "Commuting", clear: "30m" },
  { emoji: "🤒", text: "Out sick", clear: "today" },
  { emoji: "🌴", text: "Vacationing", clear: "never" },
  { emoji: "🏡", text: "Working remotely", clear: "today" },
];

type Clear = "never" | "30m" | "1h" | "4h" | "today" | "week";
const CLEAR_LABEL: Record<Clear, string> = {
  never: "Don't clear",
  "30m": "30 minutes",
  "1h": "1 hour",
  "4h": "4 hours",
  today: "Today",
  week: "This week",
};

function expiresAt(c: Clear): number | null {
  const now = new Date();
  switch (c) {
    case "never":
      return null;
    case "30m":
      return now.getTime() + 30 * 60_000;
    case "1h":
      return now.getTime() + 60 * 60_000;
    case "4h":
      return now.getTime() + 4 * 60 * 60_000;
    case "today": {
      const d = new Date(now);
      d.setHours(23, 59, 59, 999);
      return d.getTime();
    }
    case "week": {
      const d = new Date(now);
      d.setDate(d.getDate() + ((7 - d.getDay()) % 7));
      d.setHours(23, 59, 59, 999);
      return d.getTime();
    }
  }
}

const inputCls =
  "h-10 w-full rounded-lg border border-[#868686] px-3 text-[15px] outline-none focus:border-[#1264a3] focus:shadow-[0_0_0_3px_rgba(29,155,209,0.3)]";

export function UserButton() {
  const { signOut, signOutOthers } = useAuthActions();
  const { data: user, isLoading: loadingUser } = useCurrentUser();
  // the menu also lives on pages outside a workspace (e.g. the workspace picker)
  const workspaceId = useParams()?.workspaceId as Id<"workspaces"> | undefined;
  const [statusOpen, setStatusOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [mfaOpen, setMfaOpen] = useState(false);

  if (loadingUser) return <Loader className="size-4 animate-spin text-muted-foreground" />;
  if (!user) return null;

  const { image, name } = user;
  const fallback = (name ?? "?").charAt(0).toUpperCase();

  // modal={false}: items open dialogs, which a modal menu would fight for focus
  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger aria-label="Account menu" className="relative outline-none">
          <Avatar className="size-10 transition hover:opacity-75">
            <AvatarImage src={image} alt={name ?? ""} />
            <AvatarFallback>{fallback}</AvatarFallback>
          </Avatar>
          {workspaceId && <PresenceDot workspaceId={workspaceId} />}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="right" className="w-72 py-2">
          {workspaceId ? (
            <WorkspaceItems
              workspaceId={workspaceId}
              name={name ?? ""}
              image={image}
              fallback={fallback}
              onStatus={() => setStatusOpen(true)}
              onProfile={() => setProfileOpen(true)}
              onSchedule={() => setScheduleOpen(true)}
            />
          ) : null}
          <DropdownMenuItem onClick={() => setMfaOpen(true)} className="h-9">
            <ShieldCheck className="mr-2 size-4" />
            Two-factor authentication
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() =>
              signOutOthers().then(
                () => toast.success("Signed out of all other sessions"),
                () => toast.error("Couldn't sign out other sessions")
              )
            }
            className="h-9"
          >
            <MonitorSmartphone className="mr-2 size-4" />
            Sign out of all other sessions
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => signOut()} className="h-9">
            <LogOut className="mr-2 size-4" />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <MfaDialog open={mfaOpen} onOpenChange={setMfaOpen} />
      {workspaceId && (
        <>
          <StatusDialog key={`s${statusOpen}`} workspaceId={workspaceId} open={statusOpen} onOpenChange={setStatusOpen} />
          <DndScheduleDialog key={`d${scheduleOpen}`} workspaceId={workspaceId} open={scheduleOpen} onOpenChange={setScheduleOpen} />
          <ProfileDialog key={`p${profileOpen}`} workspaceId={workspaceId} name={name ?? ""} open={profileOpen} onOpenChange={setProfileOpen} />
        </>
      )}
    </>
  );
}

const PresenceDot = ({ workspaceId }: { workspaceId: Id<"workspaces"> }) => {
  const { data: me } = useCurrentMember({ workspaceId });
  if (!me) return null;
  return (
    <span
      className={cn(
        "absolute -bottom-0.5 -right-0.5 size-3.5 rounded-full border-[3px] border-[#3f0e40]",
        me.away ? "bg-[#3f0e40] ring-1 ring-inset ring-white" : "bg-[#2bac76]"
      )}
    />
  );
};

function WorkspaceItems({
  workspaceId,
  name,
  image,
  fallback,
  onStatus,
  onProfile,
  onSchedule,
}: {
  workspaceId: Id<"workspaces">;
  name: string;
  image?: string;
  fallback: string;
  onStatus: () => void;
  onProfile: () => void;
  onSchedule: () => void;
}) {
  const { data: me } = useCurrentMember({ workspaceId });
  const setAway = useMutation(api.members.setAway);
  const setDnd = useMutation(api.dnd.set);
  const dnd = useDnd(workspaceId);
  const pause = (until: number | null) =>
    setDnd({ workspaceId, until })
      .then(() => toast.success(until ? pausedLabel(until) : "Notifications resumed"))
      .catch((e) => toast.error(e instanceof Error && e.message ? e.message : "Couldn't change notifications"));
  const setStatus = useMutation(api.members.setStatus);
  const soundOn = useSoundOn();
  const m = me as (MemberDoc & { _id: string }) | null | undefined;
  const pausedUntil = m ? dnd[m._id] : undefined;
  return (
    <>
      <div className="flex items-center gap-3 px-3 pb-2 pt-1">
        <Avatar className="size-9 rounded-md">
          <AvatarImage src={image} />
          <AvatarFallback>{fallback}</AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <p className="truncate text-[15px] font-black text-[#1d1c1d]">{name}</p>
          <p className="flex items-center gap-1.5 text-[13px] text-[#616061]">
            <span className={cn("size-2 rounded-full", m?.away ? "ring-1 ring-inset ring-[#616061]" : "bg-[#2bac76]")} />
            {m?.away ? "Away" : "Active"}
          </p>
        </div>
      </div>
      <button
        onClick={onStatus}
        className="mx-3 mb-2 flex h-9 w-[calc(100%-24px)] items-center gap-2 rounded-md border px-2 text-left text-[14px] text-[#616061] hover:border-[#868686]"
      >
        {m?.statusEmoji ? (
          <>
            <span>{m.statusEmoji}</span>
            <span className="flex-1 truncate text-[#1d1c1d]">{m.statusText}</span>
            <span
              role="button"
              aria-label="Clear status"
              onClick={(e) => {
                e.stopPropagation();
                setStatus({ workspaceId, emoji: "", text: "", expiresAt: null }).catch(() => {});
              }}
              className="rounded p-0.5 hover:bg-[#f8f8f8]"
            >
              <X className="size-3.5" />
            </span>
          </>
        ) : (
          <>
            <Smile className="size-4" /> Update your status
          </>
        )}
      </button>
      <DropdownMenuItem
        onClick={() => setAway({ workspaceId, away: !m?.away }).catch(() => toast.error("Couldn't change presence"))}
      >
        Set yourself as <strong className="ml-1">{m?.away ? "active" : "away"}</strong>
      </DropdownMenuItem>
      {pausedUntil ? (
        <DropdownMenuItem onClick={() => pause(null)}>
          <BellRing className="mr-2 size-4" />
          <span className="flex flex-col">
            Resume notifications
            <span className="text-xs text-[#616061]">{pausedLabel(pausedUntil)}</span>
          </span>
        </DropdownMenuItem>
      ) : (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <BellOff className="mr-2 size-4" /> Pause notifications
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-52">
            {DND_PRESETS.map((p) => (
              <DropdownMenuItem key={p.label} onClick={() => pause(p.at().getTime())}>
                {p.label}
                {p.hint && <DropdownMenuShortcut>{p.hint}</DropdownMenuShortcut>}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onSchedule}>Set a notification schedule…</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      <DropdownMenuItem
        onSelect={(e) => {
          e.preventDefault();
          const next = !soundOn;
          setSoundOn(next);
          if (next) playNotificationSound(true);
        }}
      >
        {soundOn ? <Volume2 className="mr-2 size-4" /> : <VolumeX className="mr-2 size-4" />}
        Notification sounds
        <span className="ml-auto text-xs text-[#616061]">{soundOn ? "On" : "Off"}</span>
      </DropdownMenuItem>
      <ThemeMenu />
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={onProfile}>Edit profile</DropdownMenuItem>
      <DropdownMenuSeparator />
    </>
  );
}

const THEMES: { id: Theme; label: string }[] = [
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
  { id: "system", label: "Sync with OS" },
];

function ThemeMenu() {
  const theme = useTheme();
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <Moon className="mr-2 size-4" />
        Theme
        <span className="ml-auto pl-2 text-xs text-[#616061]">{THEMES.find((t) => t.id === theme)?.label}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-44">
        {THEMES.map((t) => (
          <DropdownMenuItem key={t.id} onSelect={() => setTheme(t.id)}>
            <Check className={cn("mr-2 size-4", theme !== t.id && "invisible")} />
            {t.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function StatusDialog({
  workspaceId,
  open,
  onOpenChange,
}: {
  workspaceId: Id<"workspaces">;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const { data: me } = useCurrentMember({ workspaceId });
  const setStatus = useMutation(api.members.setStatus);
  // remounted on every open (key), so this starts from the current status
  const [emoji, setEmoji] = useState(me?.statusEmoji ?? "");
  const [text, setText] = useState(me?.statusText ?? "");
  const [clear, setClear] = useState<Clear>("today");
  const [busy, setBusy] = useState(false);

  const save = async (e?: string, t?: string, c?: Clear) => {
    setBusy(true);
    const em = e ?? emoji;
    const tx = (t ?? text).trim();
    try {
      await setStatus({ workspaceId, emoji: em || (tx ? "💬" : ""), text: tx, expiresAt: expiresAt(c ?? clear) });
      onOpenChange(false);
    } catch {
      toast.error("Couldn't update status");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[520px] gap-0 p-0">
        <div className="px-7 pb-2 pt-6">
          <DialogTitle className="text-[22px] font-black text-[#1d1c1d]">Set a status</DialogTitle>
        </div>
        <div className="space-y-4 px-7 py-4">
          <div className="flex h-11 items-center gap-2 rounded-lg border border-[#868686] px-2 focus-within:border-[#1264a3] focus-within:shadow-[0_0_0_3px_rgba(29,155,209,0.3)]">
            <EmojiPopover hint="Choose emoji" onEmojiSelect={(em) => setEmoji(em.native)}>
              <button type="button" aria-label="Choose emoji" className="flex size-8 items-center justify-center rounded hover:bg-[#f8f8f8]">
                {emoji ? <span className="text-lg">{emoji}</span> : <Smile className="size-5 text-[#616061]" />}
              </button>
            </EmojiPopover>
            <input
              autoFocus
              aria-label="What's your status?"
              value={text}
              maxLength={100}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && save()}
              placeholder="What's your status?"
              className="flex-1 text-[15px] outline-none"
            />
          </div>
          {!text && !emoji && (
            <div>
              <p className="mb-1 text-[13px] font-bold text-[#616061]">For Acmecorp</p>
              {PRESETS.map((p) => (
                <button
                  key={p.text}
                  onClick={() => save(p.emoji, p.text, p.clear)}
                  className="flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-[15px] hover:bg-[#f8f8f8]"
                >
                  <span>{p.emoji}</span>
                  <span className="font-bold text-[#1d1c1d]">{p.text}</span>
                  <span className="text-[#616061]">— {CLEAR_LABEL[p.clear]}</span>
                </button>
              ))}
            </div>
          )}
          <label className="block">
            <span className="mb-1.5 block text-[15px] font-bold">Remove status after…</span>
            <select value={clear} onChange={(e) => setClear(e.target.value as Clear)} className={inputCls}>
              {(Object.keys(CLEAR_LABEL) as Clear[]).map((c) => (
                <option key={c} value={c}>
                  {CLEAR_LABEL[c]}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="flex justify-end gap-2 border-t px-7 py-4">
          {me?.statusEmoji && (
            <button
              onClick={() => save("", "", "never")}
              className="mr-auto h-9 rounded-md border px-4 text-[15px] font-bold hover:bg-[#f8f8f8]"
            >
              Clear status
            </button>
          )}
          <button onClick={() => onOpenChange(false)} className="h-9 rounded-md border px-4 text-[15px] font-bold hover:bg-[#f8f8f8]">
            Cancel
          </button>
          <button
            disabled={busy || (!text.trim() && !emoji)}
            onClick={() => save()}
            className="h-9 rounded-md bg-[#007a5a] px-4 text-[15px] font-bold text-white hover:bg-[#148567] disabled:bg-[#dddddd] disabled:text-[#868686]"
          >
            Save
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ProfileDialog({
  workspaceId,
  name,
  open,
  onOpenChange,
}: {
  workspaceId: Id<"workspaces">;
  name: string;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const { data: me } = useCurrentMember({ workspaceId });
  const { data: user } = useCurrentUser();
  const update = useMutation(api.members.updateProfile);
  const generateUploadUrl = useMutation(api.upload.generateUploadURL);
  const [photoBusy, setPhotoBusy] = useState(false);
  const setPhoto = async (file: File | null) => {
    setPhotoBusy(true);
    try {
      let image = "";
      if (file) {
        if (!file.type.startsWith("image/")) throw new Error("Choose an image (PNG, JPG, GIF or WebP)");
        if (file.size > 5 * 1024 * 1024) throw new Error("Photos can be at most 5 MB");
        image = await uploadFile(await generateUploadUrl({}), file);
      }
      await update({ workspaceId, image });
      toast.success(file ? "Profile photo updated" : "Profile photo removed");
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : "Couldn't update photo");
    } finally {
      setPhotoBusy(false);
    }
  };
  const [draftName, setDraftName] = useState(name);
  const [title, setTitle] = useState(me?.title ?? "");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!draftName.trim()) return;
    setBusy(true);
    try {
      await update({ workspaceId, name: draftName, title });
      onOpenChange(false);
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : "Couldn't save profile");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[520px] gap-0 p-0">
        <div className="px-7 pb-2 pt-6">
          <DialogTitle className="text-[22px] font-black text-[#1d1c1d]">Edit your profile</DialogTitle>
        </div>
        <div className="space-y-4 px-7 py-4">
          <div className="flex items-center gap-4">
            <Avatar className="size-20 rounded-lg">
              <AvatarImage src={user?.image} className="object-cover" />
              <AvatarFallback className="rounded-lg bg-sky-500 text-3xl text-white">
                {(draftName || "?").charAt(0).toUpperCase()}
              </AvatarFallback>
            </Avatar>
            <div className="space-y-1.5">
              <p className="text-[15px] font-bold">Profile photo</p>
              <div className="flex gap-2">
                <label
                  className={cn(
                    "flex h-8 cursor-pointer items-center rounded-md border px-3 text-[13px] font-bold hover:bg-[#f8f8f8]",
                    photoBusy && "pointer-events-none opacity-50"
                  )}
                >
                  {photoBusy ? "Uploading…" : "Upload Photo"}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/gif,image/webp"
                    aria-label="Upload photo"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f) void setPhoto(f);
                    }}
                  />
                </label>
                {user?.image && (
                  <button
                    disabled={photoBusy}
                    onClick={() => void setPhoto(null)}
                    className="h-8 rounded-md px-2 text-[13px] font-bold text-[#1264a3] hover:underline disabled:opacity-50"
                  >
                    Remove Photo
                  </button>
                )}
              </div>
            </div>
          </div>
          <label className="block">
            <span className="mb-1.5 block text-[15px] font-bold">Full name</span>
            <input value={draftName} maxLength={80} onChange={(e) => setDraftName(e.target.value)} className={inputCls} />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-[15px] font-bold">Title</span>
            <input
              value={title}
              maxLength={80}
              placeholder="e.g. Risk Analyst"
              onChange={(e) => setTitle(e.target.value)}
              className={inputCls}
            />
            <span className="mt-1 block text-[13px] text-[#616061]">Let people know what you do at Acmecorp.</span>
          </label>
        </div>
        <div className="flex justify-end gap-2 border-t px-7 py-4">
          <button onClick={() => onOpenChange(false)} className="h-9 rounded-md border px-4 text-[15px] font-bold hover:bg-[#f8f8f8]">
            Cancel
          </button>
          <button
            disabled={busy || !draftName.trim()}
            onClick={save}
            className="h-9 rounded-md bg-[#007a5a] px-4 text-[15px] font-bold text-white hover:bg-[#148567] disabled:bg-[#dddddd] disabled:text-[#868686]"
          >
            Save Changes
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// Slack's notification schedule: every day, no notifications outside these hours
const toTime = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const fromTime = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
};

function DndScheduleDialog({
  workspaceId,
  open,
  onOpenChange,
}: {
  workspaceId: Id<"workspaces">;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const current = useQuery(api.dnd.getSchedule, {}) as { startMin: number; endMin: number } | null | undefined;
  const save = useMutation(api.dnd.setSchedule);
  const [on, setOn] = useState<boolean | null>(null);
  const [from, setFrom] = useState<string | null>(null);
  const [to, setTo] = useState<string | null>(null);
  const enabled = on ?? !!current;
  const start = from ?? toTime(current?.startMin ?? 22 * 60);
  const end = to ?? toTime(current?.endMin ?? 8 * 60);

  const submit = () =>
    save({
      workspaceId,
      startMin: enabled ? fromTime(start) : null,
      endMin: enabled ? fromTime(end) : null,
      tzOffset: new Date().getTimezoneOffset(),
    })
      .then(() => {
        toast.success(enabled ? `Notifications paused daily ${start}–${end}` : "Notification schedule turned off");
        onOpenChange(false);
      })
      .catch((e) => toast.error(e instanceof Error && e.message ? e.message : "Couldn't save the schedule"));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[440px]" data-dnd-schedule>
        <DialogHeader>
          <DialogTitle>Notification schedule</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-[#616061]">
          You won&apos;t get notifications during these hours, every day. Others see that your notifications are paused.
        </p>
        <label className="flex items-center gap-2 text-[15px] font-bold">
          <input type="checkbox" checked={enabled} onChange={(e) => setOn(e.target.checked)} aria-label="Pause notifications every day" />
          Pause notifications every day
        </label>
        <div className={cn("flex items-center gap-2 text-sm", !enabled && "opacity-50")}>
          From
          <input
            type="time"
            value={start}
            disabled={!enabled}
            onChange={(e) => setFrom(e.target.value)}
            aria-label="From"
            className="h-9 rounded-md border px-2"
          />
          to
          <input
            type="time"
            value={end}
            disabled={!enabled}
            onChange={(e) => setTo(e.target.value)}
            aria-label="To"
            className="h-9 rounded-md border px-2"
          />
        </div>
        <div className="flex justify-end">
          <Button onClick={submit} disabled={enabled && start === end} className="bg-[#007a5a] text-white hover:bg-[#148567]">
            Save
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
