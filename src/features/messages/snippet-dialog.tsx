"use client";

// Slack "Create a text snippet": title + monospace content. The snippet is
// attached to the message as a .txt file and shown as a code card.

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

export function SnippetDialog({
  open,
  onOpenChange,
  onCreate,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onCreate: (f: File) => void;
}) {
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");

  const create = () => {
    if (!content.trim()) return;
    const base = (title.trim() || "Untitled").replace(/[\\/:*?"<>|]/g, "").slice(0, 80) || "Untitled";
    const name = /\.(txt|md|json|csv|log)$/i.test(base) ? base : `${base}.txt`;
    onCreate(new File([content], name, { type: "text/plain" }));
    setTitle("");
    setContent("");
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[640px] gap-3" data-snippet-dialog>
        <DialogHeader>
          <DialogTitle>Create a text snippet</DialogTitle>
        </DialogHeader>
        <label className="text-sm font-bold text-[#1d1c1d]">
          Title <span className="font-normal text-[#616061]">(optional)</span>
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Untitled" className="mt-1" />
        </label>
        <label className="text-sm font-bold text-[#1d1c1d]">
          Content
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) create();
              // Tab inserts a tab like Slack's snippet editor
              if (e.key === "Tab" && !e.shiftKey) {
                e.preventDefault();
                const t = e.currentTarget;
                const { selectionStart: a, selectionEnd: b } = t;
                setContent(content.slice(0, a) + "\t" + content.slice(b));
                requestAnimationFrame(() => t.setSelectionRange(a + 1, a + 1));
              }
            }}
            spellCheck={false}
            autoFocus
            aria-label="Snippet content"
            className="mt-1 block h-[260px] w-full resize-y rounded-md border border-[#1d1c1d]/30 bg-[#f8f8f8] p-3 font-mono text-[13px] leading-5 text-[#1d1c1d] outline-none focus:border-[#1264a3]"
          />
        </label>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={create} disabled={!content.trim()} className="bg-[#007a5a] text-white hover:bg-[#148567]">
            Create snippet
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
