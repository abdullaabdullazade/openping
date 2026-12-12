"use client";

// Channel classification labels (Slack Enterprise): admins define labels such
// as Internal or Confidential; a labelled channel shows a coloured banner.

import { useState } from "react";
import { toast } from "sonner";
import { Trash2 } from "lucide-react";

import { api, type Classification } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { ChannelView, Id } from "@/lib/backend/types";
import { useConfirm } from "@/hooks/use-confirm";

const NONE: Classification[] = [];

export function useClassifications(workspaceId: Id<"workspaces"> | undefined) {
  const data = useQuery(api.classifications.list, workspaceId ? { workspaceId } : "skip");
  return { items: data?.items ?? NONE, defaultId: data?.defaultId ?? null, loaded: !!data };
}

/** black or white text, whichever reads better on the label colour */
const ink = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.299 * r + 0.587 * g + 0.114 * b > 160 ? "#1d1c1d" : "#ffffff";
};

export function ClassificationBanner({ channel }: { channel: ChannelView }) {
  const { items } = useClassifications(channel.workspaceId);
  const c = channel.classificationId ? items.find((x) => x.id === channel.classificationId) : undefined;
  if (!c) return null;
  return (
    <div
      className="flex h-6 shrink-0 items-center justify-center gap-2 px-4 text-[12px] font-bold tracking-wide"
      style={{ backgroundColor: c.color, color: ink(c.color) }}
      data-classification-banner={c.name}
      title={c.description || c.name}
    >
      {c.name}
      {c.description && <span className="truncate font-normal tracking-normal opacity-90">· {c.description}</span>}
    </div>
  );
}

/** channel settings (admins) */
export function ClassificationSelect({ channel }: { channel: ChannelView }) {
  const { items } = useClassifications(channel.workspaceId);
  const set = useMutation(api.channels.setClassification);
  if (!items.length) return null;
  return (
    <div className="mb-3 rounded-lg border bg-white px-5 py-4">
      <p className="text-[15px] font-bold text-[#1d1c1d]">Classification</p>
      <p className="mt-0.5 text-[13px] text-[#616061]">Shown as a banner at the top of the channel</p>
      <select
        aria-label="Channel classification"
        value={channel.classificationId ?? ""}
        onChange={(e) =>
          set({ id: channel._id, classificationId: e.target.value || null }).then(
            () => toast.success("Classification updated"),
            (err) => toast.error(err instanceof Error ? err.message : "Couldn't change the classification")
          )
        }
        className="mt-2 h-9 w-full rounded-md border border-[#868686] bg-white px-2 text-[14px] text-[#1d1c1d]"
      >
        <option value="">No label</option>
        {items.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </div>
  );
}

const PALETTE = ["#2bac76", "#1264a3", "#e8912d", "#e01e5a", "#4a154b", "#616061"];

/** admin console tab */
export function ClassificationAdmin({ workspaceId }: { workspaceId: Id<"workspaces"> }) {
  const { items, defaultId, loaded } = useClassifications(workspaceId);
  const save = useMutation(api.admin.classificationSave);
  const remove = useMutation(api.admin.classificationRemove);
  const setDefault = useMutation(api.admin.classificationDefault);
  const [name, setName] = useState("");
  const [color, setColor] = useState(PALETTE[0]);
  const [description, setDescription] = useState("");
  const [ConfirmDelete, confirmDelete] = useConfirm("Delete this label?", "Channels using it will have no label.");
  const err = (e: unknown, f: string) => toast.error(e instanceof Error && e.message ? e.message : f);
  if (!loaded) return null;

  return (
    <div className="max-w-[760px] space-y-4 px-5 py-4" data-admin-classification>
      <ConfirmDelete />
      <section className="rounded-lg border border-[#dddddd] p-5">
        <h2 className="text-[17px] font-bold text-[#1d1c1d]">Channel classification</h2>
        <p className="mt-1 text-[14px] text-[#616061]">
          Labels tell people how sensitive a channel is. A labelled channel shows a coloured banner at the top.
        </p>
        <form
          className="mt-4 flex flex-wrap items-center gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await save({ workspaceId, name, color, description });
              toast.success(`Label "${name.trim()}" added`);
              setName("");
              setDescription("");
            } catch (e) {
              err(e, "Couldn't add the label");
            }
          }}
        >
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Label, e.g. Confidential"
            aria-label="Label name"
            maxLength={40}
            className="h-9 w-48 rounded-md border border-[#868686] bg-white px-3 text-[14px] text-[#1d1c1d] outline-none focus:border-[#1264a3]"
          />
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What it means (optional)"
            aria-label="Label description"
            maxLength={200}
            className="h-9 min-w-0 flex-1 rounded-md border border-[#868686] bg-white px-3 text-[14px] text-[#1d1c1d] outline-none focus:border-[#1264a3]"
          />
          <div className="flex gap-1" role="radiogroup" aria-label="Label colour">
            {PALETTE.map((p) => (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={color === p}
                aria-label={p}
                onClick={() => setColor(p)}
                className="size-7 rounded-full ring-offset-2"
                style={{ backgroundColor: p, boxShadow: color === p ? `0 0 0 2px #fff, 0 0 0 4px ${p}` : undefined }}
              />
            ))}
          </div>
          <button
            disabled={!name.trim()}
            className="h-9 rounded-md bg-[#007a5a] px-4 text-[14px] font-bold text-white hover:bg-[#148567] disabled:opacity-50"
          >
            Add label
          </button>
        </form>
        {items.length > 0 && (
          <ul className="mt-4 divide-y divide-[#dddddd] rounded-md border border-[#dddddd]">
            {items.map((c) => (
              <li key={c.id} className="flex items-center gap-3 px-3 py-2 text-[14px]" data-classification={c.name}>
                <span
                  className="rounded px-2 py-0.5 text-[12px] font-bold tracking-wide"
                  style={{ backgroundColor: c.color, color: ink(c.color) }}
                >
                  {c.name}
                </span>
                <span className="min-w-0 flex-1 truncate text-[#616061]">{c.description}</span>
                <button
                  onClick={async () => {
                    if (!(await confirmDelete())) return;
                    remove({ workspaceId, id: c.id }).catch((e) => err(e, "Couldn't delete"));
                  }}
                  aria-label={`Delete label ${c.name}`}
                  className="rounded p-1.5 text-[#616061] hover:bg-[#f8f8f8] hover:text-[#e01e5a]"
                >
                  <Trash2 className="size-4" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {items.length > 0 && (
        <section className="rounded-lg border border-[#dddddd] p-5">
          <label className="text-[15px] font-bold text-[#1d1c1d]">
            Default for new channels
            <select
              aria-label="Default classification"
              value={defaultId ?? ""}
              onChange={(e) =>
                setDefault({ workspaceId, id: e.target.value || null }).then(
                  () => toast.success("Default label saved"),
                  (e) => err(e, "Couldn't save")
                )
              }
              className="mt-2 block h-9 w-64 rounded-md border border-[#868686] bg-white px-2 text-[14px] font-normal text-[#1d1c1d]"
            >
              <option value="">No label</option>
              {items.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        </section>
      )}
    </div>
  );
}
