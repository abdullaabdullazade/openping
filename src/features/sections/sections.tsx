"use client";

// Slack custom sidebar sections: your own named groups of channels and DMs.
// Right-click a channel / DM in the sidebar → Move to → a section (or a new one).

import { useState } from "react";
import { toast } from "sonner";

import { api, type SidebarSections } from "@/lib/backend/api";
import { useMutation, useQuery } from "@/lib/backend/react";
import type { Id } from "@/lib/backend/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

const EMPTY: SidebarSections = { sections: [], items: {} };

export const useSections = (workspaceId: Id<"workspaces">) =>
  (useQuery(api.sections.get, { workspaceId }) as SidebarSections | undefined) ?? EMPTY;

/** Name a new section (optionally moving a channel / DM into it) or rename one. */
export function SectionNameDialog({
  workspaceId,
  open,
  onOpenChange,
  section,
  moveTarget,
}: {
  workspaceId: Id<"workspaces">;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  /** rename this section instead of creating one */
  section?: { id: string; name: string };
  /** channel / conversation id to put in the new section */
  moveTarget?: string;
}) {
  const create = useMutation(api.sections.create);
  const rename = useMutation(api.sections.rename);
  const move = useMutation(api.sections.move);
  const [name, setName] = useState(section?.name ?? "");
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const n = name.trim();
    if (!n) return;
    setBusy(true);
    try {
      if (section) {
        await rename({ workspaceId, id: section.id, name: n });
      } else {
        const id = await create({ workspaceId, name: n });
        if (moveTarget) await move({ workspaceId, targetId: moveTarget, sectionId: id });
      }
      setName("");
      onOpenChange(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't save the section");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (v) setName(section?.name ?? "");
        onOpenChange(v);
      }}
    >
      <DialogContent className="max-w-[440px]" data-section-dialog>
        <DialogHeader>
          <DialogTitle>{section ? "Rename section" : "Create a section"}</DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          className="flex flex-col gap-3"
        >
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
            placeholder="e.g. Projects, Team"
            aria-label="Section name"
          />
          <Button type="submit" disabled={!name.trim() || busy} className="self-end bg-[#007a5a] text-white hover:bg-[#148567]">
            {section ? "Save" : "Create"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
