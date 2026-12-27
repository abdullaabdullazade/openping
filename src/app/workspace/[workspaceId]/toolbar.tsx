// Purple top bar: back / forward / history on the left, the workspace search
// (Ctrl/Cmd+K) in the middle and the shortcuts sheet on the right.

import { Fragment, useEffect, useMemo, useReducer, useState } from "react";
import { defaultFilter } from "cmdk";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowRight, Clock, HelpCircle, Search } from "lucide-react";

import { formatWhen, messageHref, type MessageLocation } from "@/components/feed/message-card";
import { Button } from "@/components/ui/button";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useGetChannels } from "@/features/channels/api/use-get-channels";
import { ChannelIcon } from "@/features/channels/components/channel-details";
import { useGetMembers } from "@/features/members/api/use-get-members";
import { useGetWorkspace } from "@/features/workspaces/api/use-get-workspace";
import { useHistoryList, useTrackHistory } from "@/hooks/use-history";
import { usePanel } from "@/hooks/use-panel";
import { useWorkspaceId } from "@/hooks/use-workspace-id";
import { api } from "@/lib/backend/api";
import { useQuery } from "@/lib/backend/react";
import { deltaToText } from "@/lib/delta";

const barButton = "size-7 rounded-md flex items-center justify-center text-white/80 hover:bg-white/15";

const SHORTCUTS = [
  ["Search channels & people", "Ctrl + K"],
  ["Send message", "Enter"],
  ["New line", "Shift + Enter"],
  ["Bold / Italic / Strike", "Ctrl + B / I / Shift+X"],
  ["Close thread panel", "Esc"],
] as const;

/** Bold the matched part, like Slack search results. */
const Highlight = ({ text, term }: { text: string; term: string }) => {
  const i = term ? text.toLowerCase().indexOf(term.toLowerCase()) : -1;
  if (i < 0) return <>{text}</>;
  const start = Math.max(0, i - 40);
  return (
    <>
      {start > 0 && "…"}
      {text.slice(start, i)}
      <mark className="bg-[#fff3c4] font-bold rounded-sm">{text.slice(i, i + term.length)}</mark>
      {text.slice(i + term.length)}
    </>
  );
};

// Slack-style "Recent searches": kept per workspace on this device (max 8)
const recentKey = (ws: string) => `openping.recentSearches.${ws}`;
const readRecent = (ws: string): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(recentKey(ws)) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 8) : [];
  } catch {
    return [];
  }
};
const saveRecent = (ws: string, q: string) => {
  const t = q.trim();
  if (t.length < 2) return;
  const next = [t, ...readRecent(ws).filter((x) => x.toLowerCase() !== t.toLowerCase())].slice(0, 8);
  localStorage.setItem(recentKey(ws), JSON.stringify(next));
};

const MAX_PEOPLE = 50;

const Toolbar = () => {
  const router = useRouter();
  const workspaceId = useWorkspaceId();
  const { data: workspace } = useGetWorkspace({ id: workspaceId });
  const { data: channels } = useGetChannels({ workspaceId });
  const { data: members } = useGetMembers({ workspaceId });

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  // the palette ranks what it's given with this same filter: give it the best
  // matches, not a row for each of a thousand people
  const people = useMemo(() => {
    const q = query.trim();
    if (!open || !members) return [];
    if (!q) return members.slice(0, MAX_PEOPLE);
    return members
      .map((m) => ({ m, score: defaultFilter(m.user.name ?? "", q) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_PEOPLE)
      .map((x) => x.m);
  }, [open, members, query]);
  // read straight from storage while search is open; "Clear" just re-renders
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const recent = open ? readRecent(workspaceId) : [];
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);
  const found = useQuery(
    api.search.messages,
    open && debounced.length >= 2 ? { workspaceId, query: debounced, tzOffset: new Date().getTimezoneOffset() } : "skip"
  );
  useTrackHistory();
  const history = useHistoryList();
  const { onClose: closePanel } = usePanel();

  /** Leave the search palette and navigate. */
  const openPath = (path: string) => {
    setOpen(false);
    router.push(path);
  };

  // Ctrl/Cmd+K opens search, Esc closes the thread/profile panel
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      } else if (e.key === "Escape" && !e.shiftKey && !document.querySelector("[role=dialog]")) {
        closePanel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closePanel]);

  const historyLabel = (path: string) => {
    const id = path.split("/").pop();
    if (path.includes("/channel/")) return `# ${channels?.find((c) => c._id === id)?.name ?? "channel"}`;
    return members?.find((m) => m._id === id)?.user.name ?? "Direct message";
  };

  return (
    <div className="flex h-10 items-center justify-between bg-[#481349] p-1.5">
      <div className="flex flex-1 items-center justify-end gap-x-1 pr-3">
        <button onClick={() => router.back()} className={barButton} title="Back">
          <ArrowLeft className="size-4" />
        </button>
        <button onClick={() => router.forward()} className={barButton} title="Forward">
          <ArrowRight className="size-4" />
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger className={`${barButton} outline-none`} title="History">
            <Clock className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuLabel>Recent</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {history.length === 0 && <p className="px-2 py-1.5 text-sm text-muted-foreground">Nothing yet</p>}
            {history.map((path) => (
              <DropdownMenuItem key={path} onClick={() => router.push(path)}>
                {historyLabel(path)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="min-w-[280px] max-w-[642px] shrink grow-[2]">
        <Button size="sm" onClick={() => setOpen(true)} className="h-7 w-full justify-start bg-white/20 px-2 hover:bg-white/25">
          <Search className="mr-2 size-4 text-white" />
          <span className="text-xs text-white">{`Search ${workspace?.name}`}</span>
        </Button>
        <CommandDialog open={open} onOpenChange={setOpen}>
          <CommandInput placeholder={`Search ${workspace?.name ?? ""}`} value={query} onValueChange={setQuery} />
          <CommandList className="max-h-[420px]">
            <CommandEmpty>
              {query.trim().length < 2 ? (
                <span className="block space-y-1">
                  <span className="block">Type to search messages, channels and people</span>
                  <span className="block text-xs text-[#616061]">
                    Narrow it down: <code>in:#general</code> <code>from:@aysel</code> <code>from:me</code> <code>has:file</code>{" "}
                    <code>has:link</code> <code>has:pin</code> <code>on:2026-12-01</code> <code>before:</code> <code>after:</code>
                  </span>
                </span>
              ) : (
                "No results"
              )}
            </CommandEmpty>
            {!query.trim() && recent.length > 0 && (
              <CommandGroup
                heading={
                  <span className="flex items-center justify-between">
                    Recent searches
                    <button
                      type="button"
                      className="font-normal text-[#1264a3] hover:underline"
                      onClick={() => {
                        localStorage.removeItem(recentKey(workspaceId));
                        rerender();
                      }}
                    >
                      Clear
                    </button>
                  </span>
                }
                data-recent-searches
              >
                {recent.map((r) => (
                  <CommandItem key={r} value={`recent ${r}`} onSelect={() => setQuery(r)}>
                    <Clock className="mr-2 size-3.5 text-muted-foreground" />
                    {r}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {!!found?.length && (
              <CommandGroup heading="Messages">
                {found.map(({ message, location }) => (
                  <CommandItem
                    key={message._id}
                    value={`message ${debounced} ${message._id}`}
                    onSelect={() => {
                      saveRecent(workspaceId, debounced);
                      openPath(messageHref(workspaceId, location as MessageLocation, message));
                    }}
                    className="flex-col items-start gap-0.5"
                  >
                    <div className="text-xs text-muted-foreground">
                      <b className="text-foreground">{message.user.name}</b> · {location.label} · {formatWhen(message._creationTime)}
                    </div>
                    <div className="text-sm line-clamp-2">
                      <Highlight text={deltaToText(message.body)} term={debounced} />
                    </div>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            <CommandGroup heading="Channels">
              {channels?.map((c) => (
                <CommandItem
                  key={c._id}
                  value={`channel ${c.name}`}
                  onSelect={() => openPath(`/workspace/${workspaceId}/channel/${c._id}`)}
                >
                  <ChannelIcon isPrivate={c.isPrivate} className="mr-1 size-3.5" /> {c.name}
                  {!c.isMember && <span className="ml-auto text-xs text-muted-foreground">Not joined</span>}
                </CommandItem>
              ))}
            </CommandGroup>
            <CommandSeparator />
            <CommandGroup heading="People">
              {people.map((m) => (
                <CommandItem key={m._id} onSelect={() => openPath(`/workspace/${workspaceId}/member/${m._id}`)}>
                  {m.user.name}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </CommandDialog>
      </div>

      <div className="ml-auto flex flex-1 items-center justify-end pr-2">
        <Dialog>
          <DialogTrigger className={barButton} title="Help">
            <HelpCircle className="size-4" />
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Keyboard shortcuts</DialogTitle>
            </DialogHeader>
            <div className="grid grid-cols-[1fr_auto] gap-y-2 text-sm">
              {SHORTCUTS.map(([what, keys]) => (
                <Fragment key={what}>
                  <span>{what}</span>
                  <kbd className="px-1.5 py-0.5 rounded border bg-muted text-xs font-mono">{keys}</kbd>
                </Fragment>
              ))}
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
};

export default Toolbar;
