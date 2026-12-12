"use client";

// Slack's "3:45 PM local time" on a profile, from the person's time zone,
// plus "(2 hours behind)" when it differs from yours. Ticks once a minute.

import { useEffect, useState } from "react";
import { Clock } from "lucide-react";

import { rpc } from "@/lib/backend/remote";

/** minutes east of UTC for a zone at a moment */
function offsetOf(tz: string, at: Date) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    }).formatToParts(at);
    const v = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const asUtc = Date.UTC(v("year"), v("month") - 1, v("day"), v("hour"), v("minute"));
    return Math.round((asUtc - (at.getTime() - at.getSeconds() * 1000 - at.getMilliseconds())) / 60000);
  } catch {
    return null;
  }
}

export function LocalTime({ timezone }: { timezone?: string | null }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);
  if (!timezone) return null;
  let time: string;
  try {
    time = new Intl.DateTimeFormat(undefined, { timeZone: timezone, hour: "numeric", minute: "2-digit" }).format(now);
  } catch {
    return null;
  }
  const theirs = offsetOf(timezone, now);
  const mine = -now.getTimezoneOffset();
  let diff = "";
  if (theirs !== null && theirs !== mine) {
    const h = (theirs - mine) / 60;
    const n = Math.abs(h);
    const amount = Number.isInteger(n) ? `${n}` : n.toFixed(1);
    diff = ` (${amount} ${n === 1 ? "hour" : "hours"} ${h > 0 ? "ahead" : "behind"})`;
  }
  return (
    <p className="mt-1 flex items-center gap-1.5 text-[15px] text-[#1d1c1d]" data-local-time>
      <Clock className="size-4 text-[#616061]" />
      {time} local time
      {diff && <span className="text-[#616061]">{diff}</span>}
    </p>
  );
}

/** Tell the server this browser's time zone, once per session */
export function ReportTimezone() {
  useEffect(() => {
    const key = "openping.tzReported";
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!tz || sessionStorage.getItem(key) === tz) return;
    rpc("users.setTimezone", { timezone: tz })
      .then(() => sessionStorage.setItem(key, tz))
      .catch(() => {});
  }, []);
  return null;
}
