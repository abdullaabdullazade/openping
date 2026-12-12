// Time presets and the "/remind" parser (Slack's wording).

import { addDays, addHours, addMinutes, format, isToday, isTomorrow, nextMonday, set } from "date-fns";

const at9 = (d: Date) => set(d, { hours: 9, minutes: 0, seconds: 0, milliseconds: 0 });

export const tomorrow9 = () => at9(addDays(new Date(), 1));
export const nextMonday9 = () => at9(nextMonday(new Date()));

/** "Tomorrow at 9:00 AM", "Monday, Dec 8 at 9:00 AM", "Today at 3:15 PM" */
export function describeTime(t: number | Date) {
  const d = new Date(t);
  const time = format(d, "h:mm a");
  if (isToday(d)) return `today at ${time}`;
  if (isTomorrow(d)) return `tomorrow at ${time}`;
  return `${format(d, "EEEE, MMM d")} at ${time}`;
}

export type Preset = { label: string; hint?: string; at: () => Date };

export const SCHEDULE_PRESETS: Preset[] = [
  { label: "Tomorrow at 9:00 AM", at: tomorrow9 },
  { label: `${format(nextMonday9(), "EEEE")} at 9:00 AM`, hint: format(nextMonday9(), "MMM d"), at: nextMonday9 },
];

export const REMIND_PRESETS: Preset[] = [
  { label: "In 20 minutes", at: () => addMinutes(new Date(), 20) },
  { label: "In 1 hour", at: () => addHours(new Date(), 1) },
  { label: "In 3 hours", at: () => addHours(new Date(), 3) },
  { label: "Tomorrow", hint: "9:00 AM", at: tomorrow9 },
  { label: "Next week", hint: `${format(nextMonday9(), "EEE")} 9:00 AM`, at: nextMonday9 },
];

const UNITS: Record<string, number> = {
  s: 1_000, sec: 1_000, secs: 1_000, second: 1_000, seconds: 1_000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
  w: 604_800_000, week: 604_800_000, weeks: 604_800_000,
};

function parseClock(s: string): { h: number; m: number } | null {
  const x = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(s.trim());
  if (!x) return null;
  let h = Number(x[1]);
  const m = Number(x[2] ?? 0);
  const ap = x[3]?.toLowerCase();
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || m > 59) return null;
  return { h, m };
}

/**
 * Parses what follows "/remind me": "to call Rauf in 10 minutes",
 * "standup at 9:30am", "check the report tomorrow", "pay rent tomorrow at 10am",
 * "in 2 hours to stretch". Returns null if no time could be found.
 */
export function parseRemind(input: string, now = new Date()): { what: string; at: Date } | null {
  let s = input.trim().replace(/^me\s+/i, "");
  let at: Date | null = null;

  const take = (re: RegExp, fn: (m: RegExpExecArray) => Date | null) => {
    if (at) return;
    const m = re.exec(s);
    if (!m) return;
    const d = fn(m);
    if (!d) return;
    at = d;
    s = (s.slice(0, m.index) + s.slice(m.index + m[0].length)).trim();
  };

  take(/\bin\s+(\d+(?:\.\d+)?)\s*([a-z]+)\b/i, (m) => {
    const unit = UNITS[m[2].toLowerCase()];
    return unit ? new Date(now.getTime() + Number(m[1]) * unit) : null;
  });
  take(/\b(?:in\s+)?(an?|one)\s+(hour|minute|day|week)\b/i, (m) => new Date(now.getTime() + UNITS[m[2].toLowerCase()]));
  take(/\btomorrow(?:\s+at\s+([0-9:]+\s*(?:am|pm)?))?\b/i, (m) => {
    const c = m[1] ? parseClock(m[1]) : { h: 9, m: 0 };
    return c ? set(addDays(now, 1), { hours: c.h, minutes: c.m, seconds: 0, milliseconds: 0 }) : null;
  });
  take(/\bnext week\b/i, () => at9(nextMonday(now)));
  take(/\bat\s+([0-9:]+\s*(?:am|pm)?)\b/i, (m) => {
    const c = parseClock(m[1]);
    if (!c) return null;
    let d = set(now, { hours: c.h, minutes: c.m, seconds: 0, milliseconds: 0 });
    if (d.getTime() <= now.getTime()) d = addDays(d, 1);
    return d;
  });

  if (!at) return null;
  const what = s
    .replace(/^to\s+/i, "")
    .replace(/\s+to\s*$/i, "")
    .replace(/^["“]|["”]$/g, "")
    .trim();
  return what ? { what, at } : null;
}
