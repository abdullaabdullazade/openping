"use client";

// Slack's built-in slash commands. Typing "/" at the start of a message shows
// them; Enter runs the command instead of sending a message.

import { toast } from "sonner";

import { invalidateAll, rpc } from "@/lib/backend/remote";
import { describeTime, parseRemind } from "@/lib/when";

export type SlashContext = {
  workspaceId: string;
  channelId?: string;
  conversationId?: string;
  parentMessageId?: string;
};

export type SlashCommand = { name: string; usage: string; description: string; channelOnly?: boolean };

export const COMMANDS: SlashCommand[] = [
  { name: "remind", usage: "me [what] [when]", description: "Set a reminder" },
  { name: "status", usage: "[emoji] [text] or clear", description: "Set or clear your status" },
  { name: "away", usage: "", description: "Toggle your “away” status" },
  { name: "active", usage: "", description: "Set yourself as active" },
  { name: "msg", usage: "@someone [message]", description: "Send a direct message" },
  { name: "topic", usage: "[text]", description: "Set the channel topic", channelOnly: true },
  { name: "invite", usage: "@someone", description: "Invite people to this channel", channelOnly: true },
  { name: "leave", usage: "", description: "Leave the channel", channelOnly: true },
  { name: "join", usage: "#channel", description: "Join a channel" },
  { name: "shrug", usage: "[message]", description: "Append ¯\\_(ツ)_/¯ to your message" },
  { name: "me", usage: "[action]", description: "Display action text" },
];

export const commandsFor = (ctx: SlashContext) =>
  COMMANDS.filter((c) => !c.channelOnly || (ctx.channelId && !ctx.parentMessageId));

const call = async <R>(name: string, args: unknown) => {
  const r = await rpc<R>(name, args);
  invalidateAll();
  return r;
};

const delta = (ops: { insert: string; attributes?: Record<string, unknown> }[]) =>
  JSON.stringify({ ops: [...ops, { insert: "\n" }] });

type Member = { _id: string; user: { name?: string } };
type Channel = { _id: string; name: string; isMember: boolean; isPrivate: boolean };

async function findMembers(workspaceId: string, text: string) {
  const all = await rpc<Member[]>("members.get", { workspaceId });
  // longest names first so "@Aysel Məmmədova" wins over "@Aysel"
  const sorted = [...all].sort((a, b) => (b.user.name ?? "").length - (a.user.name ?? "").length);
  const found: Member[] = [];
  let rest = text;
  for (const m of sorted) {
    const full = (m.user.name ?? "").toLowerCase();
    if (!full) continue;
    const first = full.split(/\s+/)[0];
    const lower = rest.toLowerCase();
    for (const n of [full, first]) {
      const i = lower.indexOf(`@${n}`);
      if (i >= 0) {
        found.push(m);
        rest = rest.slice(0, i) + rest.slice(i + n.length + 1);
        break;
      }
    }
  }
  return { found, rest: rest.trim() };
}

export type SlashResult =
  /** not a command: send as a normal message */
  | { kind: "none" }
  /** done (or failed with a toast): clear the composer unless keep */
  | { kind: "handled"; keep?: boolean }
  /** send this message body instead (e.g. /shrug, /me) */
  | { kind: "send"; body: string };

/** Runs `text` if it is a slash command. */
export async function runSlash(text: string, ctx: SlashContext, router: { push: (u: string) => void }): Promise<SlashResult> {
  const m = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return { kind: "none" };
  const name = m[1].toLowerCase();
  const arg = (m[2] ?? "").trim();
  const cmd = commandsFor(ctx).find((c) => c.name === name);
  if (!cmd) {
    toast.error(`“/${name}” is not a valid command`, {
      description: "Messages that start with “/” are read as commands. Add a space before the “/” to send it as a message.",
    });
    return { kind: "handled", keep: true };
  }
  const ws = ctx.workspaceId;
  try {
    switch (name) {
      case "remind": {
        const r = parseRemind(arg);
        if (!r) {
          toast.error("Couldn't understand that reminder", {
            description: "Try: /remind me to call Rauf in 10 minutes · /remind me standup tomorrow at 9:30am",
          });
          return { kind: "handled", keep: true };
        }
        await call("reminders.create", { workspaceId: ws, text: r.what, remindAt: r.at.getTime() });
        toast.success(`I'll remind you “${r.what}” ${describeTime(r.at)}`);
        return { kind: "handled" };
      }
      case "status": {
        if (!arg || arg.toLowerCase() === "clear") {
          await call("members.setStatus", { workspaceId: ws, emoji: "", text: "", expiresAt: null });
          toast.success("Status cleared");
          return { kind: "handled" };
        }
        const em = /^(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*)\s*/u.exec(arg);
        const emoji = em ? em[1] : "💬";
        const t = em ? arg.slice(em[0].length) : arg;
        await call("members.setStatus", { workspaceId: ws, emoji, text: t, expiresAt: null });
        toast.success(`Status set: ${emoji} ${t}`.trim());
        return { kind: "handled" };
      }
      case "away":
      case "active": {
        const me = await rpc<{ away?: boolean } | null>("members.current", { workspaceId: ws });
        const away = name === "away" ? !me?.away : false;
        await call("members.setAway", { workspaceId: ws, away });
        toast.success(away ? "You are now away" : "You are now active");
        return { kind: "handled" };
      }
      case "topic": {
        await call("channels.update", { id: ctx.channelId, topic: arg });
        toast.success(arg ? "Topic updated" : "Topic cleared");
        return { kind: "handled" };
      }
      case "invite": {
        const { found } = await findMembers(ws, arg);
        if (!found.length) {
          toast.error("Who should be invited?", { description: "Try: /invite @Aysel" });
          return { kind: "handled", keep: true };
        }
        await call("channels.addMembers", { id: ctx.channelId, memberIds: found.map((x) => x._id) });
        toast.success(`Added ${found.map((x) => x.user.name).join(", ")}`);
        return { kind: "handled" };
      }
      case "leave": {
        await call("channels.leave", { id: ctx.channelId });
        toast.success("You left the channel");
        router.push(`/workspace/${ws}`);
        return { kind: "handled" };
      }
      case "join": {
        const want = arg.replace(/^#/, "").trim().toLowerCase();
        const chans = await rpc<Channel[]>("channels.get", { workspaceId: ws });
        const ch = chans.find((c) => c.name.toLowerCase() === want);
        if (!ch) {
          toast.error(`No channel named #${want || "…"}`);
          return { kind: "handled", keep: true };
        }
        if (!ch.isMember) await call("channels.join", { id: ch._id });
        router.push(`/workspace/${ws}/channel/${ch._id}`);
        return { kind: "handled" };
      }
      case "msg": {
        const { found, rest } = await findMembers(ws, arg);
        const to = found[0];
        if (!to) {
          toast.error("Who is it for?", { description: "Try: /msg @Aysel hello" });
          return { kind: "handled", keep: true };
        }
        const conversationId = await call<string>("conversations.createOrGet", { workspaceId: ws, memberId: to._id });
        if (rest) await call("messages.create", { workspaceId: ws, conversationId, body: delta([{ insert: rest }]) });
        router.push(`/workspace/${ws}/member/${to._id}`);
        return { kind: "handled" };
      }
      case "shrug":
        return { kind: "send", body: delta([{ insert: `${arg ? `${arg} ` : ""}¯\\_(ツ)_/¯` }]) };
      case "me":
        if (!arg) return { kind: "handled", keep: true };
        return { kind: "send", body: delta([{ insert: arg, attributes: { italic: true } }]) };
    }
  } catch (e) {
    toast.error(e instanceof Error && e.message ? e.message : `/${name} failed`);
    return { kind: "handled", keep: true };
  }
  return { kind: "none" };
}
