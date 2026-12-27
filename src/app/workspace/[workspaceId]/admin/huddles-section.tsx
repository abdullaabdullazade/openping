"use client";

import { useState } from "react";
import { toast } from "sonner";

import { useConfirm } from "@/hooks/use-confirm";
import { api } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";
import { cn } from "@/lib/utils";

const SWITCHES = [
  { key: "audio", title: "Microphone", text: "People can talk in huddles." },
  { key: "video", title: "Camera", text: "People can turn on their camera. It uses about 25 times as much bandwidth as talking." },
] as const;

/** Admin › Authentication: what huddles may carry; with both off there are none. */
export function HuddlesSection({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const policy = useQuery(api.huddles.policy, { workspaceId });
  const save = useMutation(api.admin.setHuddles);
  const [busy, setBusy] = useState(false);
  const [ConfirmDialog, confirm] = useConfirm("Turn off huddles?", "Huddles in progress end now, and nobody can start a new one.");
  if (!policy) return null;
  const off = !policy.audio && !policy.video;

  const toggle = async (key: "audio" | "video") => {
    const next = { ...policy, [key]: !policy[key] };
    const allOff = !next.audio && !next.video;
    if (allOff && !(await confirm())) return;
    setBusy(true);
    try {
      await save({ workspaceId, ...next });
      const name = key === "audio" ? "Microphone" : "Camera";
      toast.success(allOff ? "Huddles turned off" : `${name} turned ${next[key] ? "on" : "off"} for huddles`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't change the setting");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="mt-4 rounded-lg border border-[#dddddd] p-5" data-admin-huddles>
      <ConfirmDialog />
      <h2 className="text-[17px] font-bold text-[#1d1c1d]">Huddles</h2>
      <p className="mt-1 text-[14px] text-[#616061]">
        {off
          ? "Huddles are off: nobody can call. Turn on the microphone or the camera to allow them again."
          : "Applies to everyone right away, also in huddles in progress. Turn both off to stop calls completely. Screen sharing stays available in huddles."}
      </p>
      {SWITCHES.map(({ key, title, text }) => (
        <div key={key} className="mt-4 flex items-start gap-4 border-t border-[#dddddd] pt-3">
          <div className="flex-1">
            <h3 className="text-[15px] font-bold text-[#1d1c1d]">{title}</h3>
            <p className="text-[14px] text-[#616061]">{text}</p>
          </div>
          <button
            role="switch"
            aria-checked={policy[key]}
            aria-label={`${title} in huddles`}
            disabled={busy}
            onClick={() => void toggle(key)}
            className={cn(
              "relative mt-1 h-6 w-11 shrink-0 rounded-full transition disabled:opacity-50",
              policy[key] ? "bg-[#007a5a]" : "bg-[#868686]"
            )}
          >
            <span className={cn("absolute top-0.5 size-5 rounded-full bg-[#fff] transition-all", policy[key] ? "left-[22px]" : "left-0.5")} />
          </button>
        </div>
      ))}
    </section>
  );
}
