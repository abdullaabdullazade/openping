"use client";

// Slack's "Custom time" dialog: a date and a time (15-minute steps).

import { useState } from "react";
import { addDays, format, set } from "date-fns";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

const TIMES = Array.from({ length: 96 }, (_, i) => ({ h: Math.floor(i / 4), m: (i % 4) * 15 }));

type Props = {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  title: string;
  confirmLabel: string;
  onPick: (at: Date) => void;
};

// mounted only while open: nothing to render per message / composer otherwise,
// and each opening starts from a fresh "an hour from now"
export function TimePickerDialog(props: Props) {
  return props.open ? <TimePickerDialogOpen {...props} /> : null;
}

function TimePickerDialogOpen({
  open,
  onOpenChange,
  title,
  confirmLabel,
  onPick,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  title: string;
  confirmLabel: string;
  onPick: (at: Date) => void;
}) {
  // next quarter hour, an hour from now
  const [now] = useState(() => Date.now());
  const start = new Date(now + 60 * 60_000);
  const [date, setDate] = useState(format(start, "yyyy-MM-dd"));
  const [time, setTime] = useState(`${start.getHours()}:${Math.ceil(start.getMinutes() / 15) % 4 * 15}`);
  const [h, m] = time.split(":").map(Number);
  const at = set(new Date(`${date}T00:00:00`), { hours: h, minutes: m, seconds: 0, milliseconds: 0 });
  const past = Number.isNaN(at.getTime()) || at.getTime() < now + 60_000;

  const field =
    "h-10 w-full rounded-lg border border-[#868686] px-3 text-[15px] outline-none focus:border-[#1264a3] focus:shadow-[0_0_0_3px_rgba(29,155,209,0.3)]";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[440px] gap-0 p-0">
        <div className="px-7 pb-2 pt-6">
          <DialogTitle className="text-[22px] font-black text-[#1d1c1d]">{title}</DialogTitle>
        </div>
        <div className="grid grid-cols-2 gap-3 px-7 py-4">
          <label className="block">
            <span className="mb-1.5 block text-[15px] font-bold">Date</span>
            <input
              type="date"
              aria-label="Date"
              value={date}
              min={format(new Date(), "yyyy-MM-dd")}
              max={format(addDays(new Date(), 120), "yyyy-MM-dd")}
              onChange={(e) => setDate(e.target.value)}
              className={field}
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-[15px] font-bold">Time</span>
            <select aria-label="Time" value={time} onChange={(e) => setTime(e.target.value)} className={field}>
              {TIMES.map((t) => (
                <option key={`${t.h}:${t.m}`} value={`${t.h}:${t.m}`}>
                  {format(set(new Date(), { hours: t.h, minutes: t.m }), "h:mm a")}
                </option>
              ))}
            </select>
          </label>
          {past && <p className="col-span-2 text-[13px] text-[#e01e5a]">Pick a time in the future.</p>}
        </div>
        <div className="flex justify-end gap-2 border-t px-7 py-4">
          <button onClick={() => onOpenChange(false)} className="h-9 rounded-md border px-4 text-[15px] font-bold hover:bg-[#f8f8f8]">
            Cancel
          </button>
          <button
            disabled={past}
            onClick={() => {
              onPick(at);
              onOpenChange(false);
            }}
            className="h-9 rounded-md bg-[#007a5a] px-4 text-[15px] font-bold text-white hover:bg-[#148567] disabled:bg-[#dddddd] disabled:text-[#868686]"
          >
            {confirmLabel}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
