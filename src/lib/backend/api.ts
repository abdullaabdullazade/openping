// Backend API surface used by the UI.
//
// In "server" mode (default) each function is called by name on the Rust
// server (server/src/rpc.rs), which enforces the rules. The handlers below
// are the in-browser mock used in "mock" mode (NEXT_PUBLIC_BACKEND=mock) and
// document the same rules.

import * as s from "./store";
import type { ChannelView, Doc, FileInfo, Id, MessagePlace, ReminderView, ScheduledView } from "./types";

export interface FunctionRef<Args, Result> {
  kind: "query" | "mutation";
  /** RPC name on the Rust server, e.g. "messages.get" (set below). */
  name: string;
  handler: (args: Args) => Result;
  /** type-only helper, mirrors Convex's `_returnType` */
  _returnType: Result;
  _args: Args;
}

const query = <A, R>(handler: (args: A) => R) =>
  ({ kind: "query", handler }) as FunctionRef<A, R>;
const mutation = <A, R>(handler: (args: A) => R) =>
  ({ kind: "mutation", handler: (a: A) => {
    const r = handler(a);
    s.commit();
    return r;
  } }) as FunctionRef<A, R>;

export interface PaginationOpts {
  numItems: number;
  cursor: string | null;
}
export interface PaginationResult<T> {
  page: T[];
  isDone: boolean;
  continueCursor: string;
}

// ---- helpers -----------------------------------------------------------------

const authUserId = () => s.getSessionUserId();
const requireUser = () => {
  const id = authUserId();
  if (!id || !s.get("users", id)) throw new Error("Unauthorized");
  return id;
};
const memberOf = (workspaceId: Id<"workspaces">, userId: Id<"users">) =>
  s.getDb().members.find(
    (m) => m.workspaceId === workspaceId && m.userId === userId
  ) ?? null;

const generateCode = () =>
  Array.from(
    { length: 6 },
    () => "0123456789abcdefghijklmnopqrstuvwxyz"[Math.floor(Math.random() * 36)]
  ).join("");

const storageUrl = (id?: Id<"_storage">) =>
  id ? s.get("_storage", id)?.url : undefined;

function populateReactions(messageId: Id<"messages">) {
  const reactions = s.getDb().reactions.filter((r) => r.messageId === messageId);
  const deduped: (Omit<Doc<"reactions">, "memberId"> & {
    count: number;
    memberIds: Id<"members">[];
  })[] = [];
  for (const r of reactions) {
    const existing = deduped.find((d) => d.value === r.value);
    if (existing) {
      if (!existing.memberIds.includes(r.memberId)) existing.memberIds.push(r.memberId);
      existing.count = existing.memberIds.length;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { memberId, ...rest } = r;
      deduped.push({ ...rest, count: 1, memberIds: [r.memberId] });
    }
  }
  return deduped;
}

function populateThread(messageId: Id<"messages">) {
  const replies = s.getDb().messages.filter((m) => m.parentMessageId === messageId);
  const empty = { threadCount: 0, threadImage: undefined as string | undefined, threadName: "", threadTimestamp: 0 };
  if (replies.length === 0) return empty;
  const last = replies[replies.length - 1];
  const member = s.get("members", last.memberId);
  const user = member ? s.get("users", member.userId) : null;
  if (!user) return empty;
  return {
    threadCount: replies.length,
    threadImage: user.image,
    threadName: user.name ?? "",
    threadTimestamp: last._creationTime,
  };
}

function populateMessage(message: Doc<"messages">) {
  const member = s.get("members", message.memberId);
  const user = member ? s.get("users", member.userId) : null;
  if (!member || !user) return null;
  return {
    ...message,
    image: storageUrl(message.image),
    file: undefined as FileInfo | undefined,
    /** set when pinned to its channel / DM (server only) */
    pinnedBy: undefined as { name: string; memberId: Id<"members"> } | undefined,
    /** "replied to a thread": the thread's first message (server only) */
    broadcastRoot: undefined as { id: Id<"messages">; text: string } | undefined,
    member,
    user,
    reactions: populateReactions(message._id),
    ...populateThread(message._id),
  };
}
type PopulatedMessage = NonNullable<ReturnType<typeof populateMessage>>;

function paginate<T>(items: T[], opts: PaginationOpts): PaginationResult<T> {
  const start = opts.cursor ? Number(opts.cursor) : 0;
  const page = items.slice(start, start + opts.numItems);
  const next = start + page.length;
  return { page, isDone: next >= items.length, continueCursor: String(next) };
}

// ---- users -------------------------------------------------------------------

const users = {
  current: query(// eslint-disable-next-line @typescript-eslint/no-unused-vars
  (_: Record<string, never> = {}) => {
    const id = authUserId();
    return id ? s.get("users", id) : null;
  }),
};

// ---- workspaces --------------------------------------------------------------

const workspaces = {
  /** Join with invite code. Rule: code must match, user must not already be a member. */
  join: mutation((args: { joinCode: string; workspaceId: Id<"workspaces"> }) => {
    const userId = requireUser();
    const ws = s.get("workspaces", args.workspaceId);
    if (!ws) throw new Error("Workspace not found");
    if (ws.joinCode !== args.joinCode.toLowerCase()) throw new Error("Invalid join code.");
    if (memberOf(ws._id, userId)) throw new Error("Already a member of this workspace.");
    s.insert("members", { userId, workspaceId: ws._id, role: "member" });
    return ws._id;
  }),
  /** Admin only. */
  newJoinCode: mutation((args: { id: Id<"workspaces"> }) => {
    const userId = requireUser();
    const m = memberOf(args.id, userId);
    if (!m || m.role !== "admin") throw new Error("Unauthorized");
    s.patch("workspaces", args.id, { joinCode: generateCode() });
    return args.id;
  }),
  /** Creator becomes admin; a #general channel is created. */
  create: mutation((args: { name: string }) => {
    const userId = requireUser();
    const workspaceId = s.insert("workspaces", { name: args.name, userId, joinCode: generateCode() });
    s.insert("members", { userId, workspaceId, role: "admin" });
    s.insert("channels", { name: "general", workspaceId });
    return workspaceId;
  }),
  get: query(// eslint-disable-next-line @typescript-eslint/no-unused-vars
  (_: Record<string, never> = {}) => {
    const userId = authUserId();
    if (!userId) return [];
    return s
      .getDb()
      .members.filter((m) => m.userId === userId)
      .map((m) => s.get("workspaces", m.workspaceId))
      .filter((w): w is Doc<"workspaces"> => !!w);
  }),
  getInfoById: query((args: { id: Id<"workspaces"> }) => {
    const userId = authUserId();
    if (!userId) return null;
    const ws = s.get("workspaces", args.id);
    return { name: ws?.name, isMember: !!memberOf(args.id, userId) };
  }),
  getById: query((args: { id: Id<"workspaces"> }) => {
    const userId = authUserId();
    if (!userId || !memberOf(args.id, userId)) return null;
    return s.get("workspaces", args.id);
  }),
  update: mutation((args: { id: Id<"workspaces">; name: string }) => {
    const userId = requireUser();
    const m = memberOf(args.id, userId);
    if (!m || m.role !== "admin") throw new Error("Unauthorized");
    s.patch("workspaces", args.id, { name: args.name });
    return args.id;
  }),
  /** Admin only. Cascades to members, channels, conversations, messages, reactions. */
  remove: mutation((args: { id: Id<"workspaces"> }) => {
    const userId = requireUser();
    const m = memberOf(args.id, userId);
    if (!m || m.role !== "admin") throw new Error("Unauthorized");
    const d = s.getDb();
    d.members = d.members.filter((x) => x.workspaceId !== args.id);
    d.channels = d.channels.filter((x) => x.workspaceId !== args.id);
    d.conversations = d.conversations.filter((x) => x.workspaceId !== args.id);
    d.messages = d.messages.filter((x) => x.workspaceId !== args.id);
    d.reactions = d.reactions.filter((x) => x.workspaceId !== args.id);
    s.remove("workspaces", args.id);
    return args.id;
  }),
};

// ---- channels ----------------------------------------------------------------

const channelView = (ch: Doc<"channels">): ChannelView => ({
  ...ch,
  isMember: true, // mock: everyone is in every channel
  memberCount: s.getDb().members.filter((m) => m.workspaceId === ch.workspaceId).length,
});

const adminOrCreator = (ch: Doc<"channels">) => {
  const m = memberOf(ch.workspaceId, requireUser());
  if (!m || (m.role !== "admin" && ch.createdBy !== m._id)) throw new Error("Unauthorized");
  return m;
};

const channels = {
  /** Admin only: the channel's classification label (null = none). */
  setClassification: mutation((_args: { id: Id<"channels">; classificationId: string | null }): string => serverOnly()),
  /** Admin only: who can post (Slack "Posting permissions"), and whether others may reply in threads. */
  setPosting: mutation(
    (_args: { id: Id<"channels">; posting: "everyone" | "admins"; threadReplies: boolean }): string => serverOnly()
  ),
  /** Slack "Change to a private / public channel" (creator or admin; server only) */
  setPrivate: mutation((_args: { id: Id<"channels">; isPrivate: boolean }): string => serverOnly()),
  /** Slack "Archive channel" / "Unarchive" (creator or admin; server only) */
  archive: mutation((_args: { id: Id<"channels">; archived: boolean }): string => serverOnly()),
  /** Admin or creator. #general can't be deleted. */
  remove: mutation((args: { id: Id<"channels"> }) => {
    const ch = s.get("channels", args.id);
    if (!ch) throw new Error("Channel not found");
    adminOrCreator(ch);
    if (ch.name === "general") throw new Error("#general can't be deleted");
    const d = s.getDb();
    d.messages = d.messages.filter((x) => x.channelId !== args.id);
    s.remove("channels", args.id);
    return args.id;
  }),
  /** Name: admin or creator. Topic / description: anyone in the channel. */
  update: mutation((args: { id: Id<"channels">; name?: string; topic?: string; description?: string }) => {
    const ch = s.get("channels", args.id);
    if (!ch) throw new Error("Channel not found");
    if (args.name !== undefined) {
      adminOrCreator(ch);
      s.patch("channels", args.id, { name: args.name.trim().replace(/\s+/g, "-").toLowerCase() });
    }
    if (args.topic !== undefined) s.patch("channels", args.id, { topic: args.topic.trim() });
    if (args.description !== undefined) s.patch("channels", args.id, { description: args.description.trim() });
    return args.id;
  }),
  /** Any member. Name is normalised to lower-kebab-case. */
  create: mutation((args: { name: string; workspaceId: Id<"workspaces">; isPrivate?: boolean; description?: string }) => {
    const m = requireMember(args.workspaceId);
    const name = args.name.trim().replace(/\s+/g, "-").toLowerCase();
    if (s.getDb().channels.some((c) => c.workspaceId === args.workspaceId && c.name === name))
      throw new Error("That name is already taken by a channel");
    return s.insert("channels", {
      name,
      workspaceId: args.workspaceId,
      isPrivate: !!args.isPrivate,
      description: args.description ?? "",
      topic: "",
      createdBy: m._id,
    });
  }),
  getById: query((args: { id: Id<"channels"> }): ChannelView | null => {
    const userId = authUserId();
    const ch = s.get("channels", args.id);
    if (!userId || !ch || !memberOf(ch.workspaceId, userId)) return null;
    return channelView(ch);
  }),
  get: query((args: { workspaceId: Id<"workspaces"> }): ChannelView[] => {
    const userId = authUserId();
    if (!userId || !memberOf(args.workspaceId, userId)) return [];
    return s
      .getDb()
      .channels.filter((c) => c.workspaceId === args.workspaceId)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(channelView);
  }),
  // mock: membership isn't tracked, these are no-ops
  join: mutation((args: { id: Id<"channels"> }) => args.id),
  leave: mutation((args: { id: Id<"channels"> }) => args.id),
  members: query((args: { id: Id<"channels"> }) => {
    const ch = s.get("channels", args.id);
    return ch ? s.getDb().members.filter((m) => m.workspaceId === ch.workspaceId).map((m) => m._id) : [];
  }),
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  addMembers: mutation((_: { id: Id<"channels">; memberIds: Id<"members">[] }) => 0),
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  removeMember: mutation((args: { id: Id<"channels">; memberId: Id<"members"> }) => args.id),
};

// ---- members -----------------------------------------------------------------

const members = {
  getById: query((args: { id: Id<"members"> }) => {
    const userId = authUserId();
    const member = s.get("members", args.id);
    if (!userId || !member || !memberOf(member.workspaceId, userId)) return null;
    const user = s.get("users", member.userId);
    return user ? { ...member, user } : null;
  }),
  get: query((args: { workspaceId: Id<"workspaces"> }) => {
    const userId = authUserId();
    if (!userId || !memberOf(args.workspaceId, userId)) return [];
    return s
      .getDb()
      .members.filter((m) => m.workspaceId === args.workspaceId)
      .map((m) => {
        const user = s.get("users", m.userId);
        return user ? { ...m, user } : null;
      })
      .filter((m): m is Doc<"members"> & { user: Doc<"users"> } => !!m);
  }),
  current: query((args: { workspaceId: Id<"workspaces"> }) => {
    const userId = authUserId();
    return userId ? memberOf(args.workspaceId, userId) : null;
  }),
  setStatus: mutation(
    (args: { workspaceId: Id<"workspaces">; emoji: string; text: string; expiresAt?: number | null }) => {
      const m = requireMember(args.workspaceId);
      s.patch("members", m._id, { statusEmoji: args.emoji, statusText: args.text, statusExpiresAt: args.expiresAt ?? null });
      return m._id;
    }
  ),
  setAway: mutation((args: { workspaceId: Id<"workspaces">; away: boolean }) => {
    const m = requireMember(args.workspaceId);
    s.patch("members", m._id, { away: args.away });
    return m._id;
  }),
  updateProfile: mutation((args: { workspaceId: Id<"workspaces">; name?: string; title?: string; image?: string }) => {
    const m = requireMember(args.workspaceId);
    if (args.name !== undefined) s.patch("users", m.userId, { name: args.name.trim() });
    if (args.title !== undefined) s.patch("members", m._id, { title: args.title.trim() });
    if (args.image !== undefined)
      s.patch("users", m.userId, { image: args.image ? storageUrl(args.image as Id<"_storage">) : undefined });
    return m._id;
  }),
  /** Admin only. */
  update: mutation((args: { id: Id<"members">; role: "admin" | "member" | "guest" }) => {
    const userId = requireUser();
    const member = s.get("members", args.id);
    if (!member) throw new Error("Member not found");
    const cur = memberOf(member.workspaceId, userId);
    if (!cur || cur.role !== "admin") throw new Error("Unauthorized");
    s.patch("members", args.id, { role: args.role });
    return args.id;
  }),
  /** Admins cannot be removed. Cascades to the member's messages/reactions/DMs. */
  remove: mutation((args: { id: Id<"members"> }) => {
    const userId = requireUser();
    const member = s.get("members", args.id);
    if (!member) throw new Error("Member not found");
    const cur = memberOf(member.workspaceId, userId);
    if (!cur) throw new Error("Unauthorized");
    if (member.role === "admin") throw new Error("Admin cannot be removed");
    if (cur._id === args.id && cur.role === "admin")
      throw new Error("Cannot remove self if self is an admin.");
    const d = s.getDb();
    d.messages = d.messages.filter((x) => x.memberId !== member._id);
    d.reactions = d.reactions.filter((x) => x.memberId !== member._id);
    d.conversations = d.conversations.filter(
      (x) => x.memberOneId !== member._id && x.memberTwoId !== member._id
    );
    s.remove("members", args.id);
    return args.id;
  }),
};

// ---- conversations (DMs) -----------------------------------------------------

const conversations = {
  createOrGet: mutation((args: { workspaceId: Id<"workspaces">; memberId: Id<"members"> }) => {
    const userId = requireUser();
    const cur = memberOf(args.workspaceId, userId);
    const other = s.get("members", args.memberId);
    if (!cur || !other) throw new Error("Member not found");
    const existing = s.getDb().conversations.find(
      (c) =>
        c.workspaceId === args.workspaceId &&
        ((c.memberOneId === cur._id && c.memberTwoId === other._id) ||
          (c.memberOneId === other._id && c.memberTwoId === cur._id))
    );
    if (existing) return existing._id;
    return s.insert("conversations", {
      workspaceId: args.workspaceId,
      memberOneId: cur._id,
      memberTwoId: other._id,
    });
  }),
};

// ---- messages ----------------------------------------------------------------

const ownMessage = (id: Id<"messages">) => {
  const userId = requireUser();
  const message = s.get("messages", id);
  if (!message) throw new Error("Message not found");
  const m = memberOf(message.workspaceId, userId);
  if (!m || m._id !== message.memberId) throw new Error("Unauthorized");
  return message;
};

const messages = {
  /** your recent messages ("Drafts & Sent" → Sent) */
  sent: query((args: { workspaceId: Id<"workspaces"> }) => {
    const member = requireMember(args.workspaceId);
    return s
      .getDb()
      .messages.filter((m) => m.memberId === member._id)
      .sort((a, b) => b._creationTime - a._creationTime)
      .slice(0, 100)
      .map((m) => {
        const message = populateMessage(m);
        return message ? { message, location: messageLocation(m, member._id) } : null;
      })
      .filter((x): x is NonNullable<typeof x> => !!x);
  }),
  /** Author only. */
  remove: mutation((args: { id: Id<"messages"> }) => {
    ownMessage(args.id);
    s.remove("messages", args.id);
    return args.id;
  }),
  /** Author only. NOTE: the server must keep edit history. */
  update: mutation((args: { id: Id<"messages">; body: string }) => {
    ownMessage(args.id);
    s.patch("messages", args.id, { body: args.body, updatedAt: Date.now() });
    return args.id;
  }),
  getById: query((args: { id: Id<"messages"> }) => {
    const userId = authUserId();
    const message = s.get("messages", args.id);
    if (!userId || !message || !memberOf(message.workspaceId, userId)) return null;
    return populateMessage(message);
  }),
  /** Newest first. Thread replies are excluded unless parentMessageId is given. */
  get: query(
    (args: MessagePlace & { paginationOpts: PaginationOpts }): PaginationResult<PopulatedMessage> => {
      requireUser();
      let conversationId = args.conversationId;
      if (!conversationId && !args.channelId && args.parentMessageId) {
        conversationId = s.get("messages", args.parentMessageId)?.conversationId;
      }
      const rows = s
        .getDb()
        .messages.filter((m) =>
          args.parentMessageId
            ? m.parentMessageId === args.parentMessageId
            : m.channelId === args.channelId &&
              m.conversationId === conversationId &&
              !m.parentMessageId
        )
        .sort((a, b) => b._creationTime - a._creationTime);
      const res = paginate(rows, args.paginationOpts);
      return {
        ...res,
        page: res.page.map(populateMessage).filter((m): m is PopulatedMessage => !!m),
      };
    }
  ),
  getAllWorkspaceMessages: query(
    (args: { workspaceId: Id<"workspaces">; paginationOpts: PaginationOpts }): PaginationResult<PopulatedMessage> => {
      requireUser();
      const rows = s
        .getDb()
        .messages.filter((m) => m.workspaceId === args.workspaceId)
        .sort((a, b) => b._creationTime - a._creationTime);
      const res = paginate(rows, args.paginationOpts);
      return {
        ...res,
        page: res.page.map(populateMessage).filter((m): m is PopulatedMessage => !!m),
      };
    }
  ),
  create: mutation(
    (args: MessagePlace & Pick<Doc<"messages">, "body" | "image" | "workspaceId"> & {
      /** thread reply: also post to the channel (server only) */
      alsoSendToChannel?: boolean;
    }) => {
      const userId = requireUser();
      const member = memberOf(args.workspaceId, userId);
      if (!member) throw new Error("Unauthorized");
      let conversationId = args.conversationId;
      if (!conversationId && !args.channelId && args.parentMessageId) {
        conversationId = s.get("messages", args.parentMessageId)?.conversationId;
      }
      const { body, image, workspaceId, channelId, parentMessageId } = args;
      return s.insert("messages", { memberId: member._id, body, image, workspaceId, channelId, parentMessageId, conversationId });
    }
  ),
};

// ---- reactions ---------------------------------------------------------------

const reactions = {
  /** Adds the reaction, or removes it if this member already reacted with it. */
  toggle: mutation((args: { messageId: Id<"messages">; value: string }) => {
    const userId = requireUser();
    const message = s.get("messages", args.messageId);
    if (!message) throw new Error("Message not found");
    const member = memberOf(message.workspaceId, userId);
    if (!member) throw new Error("Unauthorized");
    const existing = s.getDb().reactions.find(
      (r) => r.messageId === args.messageId && r.memberId === member._id && r.value === args.value
    );
    if (existing) {
      s.remove("reactions", existing._id);
      return existing._id;
    }
    const { _id: messageId, workspaceId } = message;
    return s.insert("reactions", { workspaceId, messageId, memberId: member._id, value: args.value });
  }),
};

// ---- upload ------------------------------------------------------------------

export const MOCK_UPLOAD_URL = "mock-upload://local";

const upload = {
  /** Go backend: return a presigned MinIO/S3 PUT URL. */
  generateUploadURL: mutation(// eslint-disable-next-line @typescript-eslint/no-unused-vars
  (_: Record<string, never> = {}) => {
    requireUser();
    return MOCK_UPLOAD_URL;
  }),
};

// ---- shared: where a message lives (for "jump to message" links) -------------

function messageLocation(message: Doc<"messages">, viewerMemberId?: Id<"members">) {
  const root = message.parentMessageId ? s.get("messages", message.parentMessageId) : null;
  const channelId = message.channelId ?? root?.channelId;
  const conversationId = message.conversationId ?? root?.conversationId;
  if (channelId) {
    const ch = s.get("channels", channelId);
    return { kind: "channel" as const, channelId, label: ch ? `#${ch.name}` : "#deleted" };
  }
  if (conversationId) {
    const conv = s.get("conversations", conversationId);
    const otherId = conv
      ? conv.memberOneId === viewerMemberId ? conv.memberTwoId : conv.memberOneId
      : undefined;
    const other = otherId ? s.get("members", otherId) : null;
    const user = other ? s.get("users", other.userId) : null;
    return { kind: "dm" as const, memberId: otherId, label: user?.name ?? "Direct message" };
  }
  return { kind: "unknown" as const, label: "" };
}

const plainText = (body: string) => {
  try {
    const delta = JSON.parse(body) as { ops?: { insert?: unknown }[] };
    return (delta.ops ?? []).map((o) => (typeof o.insert === "string" ? o.insert : "")).join("").trim();
  } catch {
    return body;
  }
};

const requireMember = (workspaceId: Id<"workspaces">) => {
  const userId = requireUser();
  const member = memberOf(workspaceId, userId);
  if (!member) throw new Error("Unauthorized");
  return member;
};

// ---- saved items ("Later") ---------------------------------------------------

const saved = {
  /** Save / unsave a message for the current member. */
  toggle: mutation((args: { messageId: Id<"messages"> }) => {
    const message = s.get("messages", args.messageId);
    if (!message) throw new Error("Message not found");
    const member = requireMember(message.workspaceId);
    const existing = s.getDb().saved.find(
      (x) => x.messageId === args.messageId && x.memberId === member._id
    );
    if (existing) {
      s.remove("saved", existing._id);
      return false;
    }
    s.insert("saved", { workspaceId: message.workspaceId, memberId: member._id, messageId: message._id });
    return true;
  }),
  ids: query((args: { workspaceId: Id<"workspaces"> }) => {
    const userId = authUserId();
    const member = userId ? memberOf(args.workspaceId, userId) : null;
    if (!member) return [] as Id<"messages">[];
    return s.getDb().saved.filter((x) => x.memberId === member._id).map((x) => x.messageId);
  }),
  list: query((args: { workspaceId: Id<"workspaces"> }) => {
    const member = requireMember(args.workspaceId);
    return s
      .getDb()
      .saved.filter((x) => x.memberId === member._id)
      .sort((a, b) => b._creationTime - a._creationTime)
      .map((x) => {
        const message = s.get("messages", x.messageId);
        const populated = message ? populateMessage(message) : null;
        if (!message || !populated) return null;
        return { savedAt: x._creationTime, message: populated, location: messageLocation(message, member._id) };
      })
      .filter((x): x is NonNullable<typeof x> => !!x);
  }),
};

// ---- activity (mentions, thread replies, reactions) --------------------------

export type ActivityKind = "mention" | "thread" | "reaction";

const activity = {
  /** Things other people did that involve the current member. */
  get: query((args: { workspaceId: Id<"workspaces"> }) => {
    const member = requireMember(args.workspaceId);
    const me = s.get("users", member.userId);
    const myName = me?.name?.toLowerCase() ?? "";
    const myFirst = myName.split(" ")[0];
    const d = s.getDb();
    const wsMessages = d.messages.filter((m) => m.workspaceId === args.workspaceId);
    const mine = new Set(wsMessages.filter((m) => m.memberId === member._id).map((m) => m._id));
    const items: {
      id: string;
      kind: ActivityKind;
      time: number;
      actor: Doc<"users"> | null;
      message: PopulatedMessage;
      value?: string;
      location: ReturnType<typeof messageLocation>;
    }[] = [];
    const actorOf = (memberId: Id<"members">) => {
      const m = s.get("members", memberId);
      return m ? s.get("users", m.userId) : null;
    };

    for (const m of wsMessages) {
      if (m.memberId === member._id) continue;
      const text = plainText(m.body).toLowerCase();
      const pm = populateMessage(m);
      if (!pm) continue;
      if (myFirst && (text.includes(`@${myFirst}`) || text.includes(`@${myName}`) || text.includes("@channel") || text.includes("@here"))) {
        items.push({ id: `mention-${m._id}`, kind: "mention", time: m._creationTime, actor: actorOf(m.memberId), message: pm, location: messageLocation(m, member._id) });
      }
      if (m.parentMessageId && mine.has(m.parentMessageId)) {
        items.push({ id: `thread-${m._id}`, kind: "thread", time: m._creationTime, actor: actorOf(m.memberId), message: pm, location: messageLocation(m, member._id) });
      }
    }
    for (const r of d.reactions) {
      if (r.workspaceId !== args.workspaceId || r.memberId === member._id || !mine.has(r.messageId)) continue;
      const msg = s.get("messages", r.messageId);
      const pm = msg ? populateMessage(msg) : null;
      if (!msg || !pm) continue;
      items.push({ id: `reaction-${r._id}`, kind: "reaction", time: r._creationTime, actor: actorOf(r.memberId), message: pm, value: r.value, location: messageLocation(msg, member._id) });
    }
    return items.sort((a, b) => b.time - a.time);
  }),
};

// ---- DM list ---------------------------------------------------------------

const dms = {
  /** Every other workspace member, with the latest DM message if any. */
  list: query((args: { workspaceId: Id<"workspaces"> }) => {
    const member = requireMember(args.workspaceId);
    const d = s.getDb();
    return d.members
      .filter((m) => m.workspaceId === args.workspaceId && m._id !== member._id)
      .map((other) => {
        const user = s.get("users", other.userId);
        const conv = d.conversations.find(
          (c) =>
            (c.memberOneId === member._id && c.memberTwoId === other._id) ||
            (c.memberOneId === other._id && c.memberTwoId === member._id)
        );
        const last = conv
          ? d.messages
              .filter((m) => m.conversationId === conv._id && !m.parentMessageId)
              .sort((a, b) => b._creationTime - a._creationTime)[0]
          : undefined;
        return {
          memberId: other._id,
          conversationId: conv?._id ?? null,
          user,
          lastMessage: last ? plainText(last.body) : null,
          lastTime: last?._creationTime ?? 0,
          lastFromMe: last ? last.memberId === member._id : false,
        };
      })
      .filter((x) => !!x.user)
      .sort((a, b) => b.lastTime - a.lastTime || (a.user!.name ?? "").localeCompare(b.user!.name ?? ""));
  }),
};

// ---- files -----------------------------------------------------------------

const files = {
  /** Uploaded images, newest first. Optionally scoped to one channel. */
  get: query((args: { workspaceId: Id<"workspaces">; channelId?: Id<"channels"> }) => {
    const member = requireMember(args.workspaceId);
    return s
      .getDb()
      .messages.filter(
        (m) => m.workspaceId === args.workspaceId && m.image && (!args.channelId || m.channelId === args.channelId)
      )
      .filter((m) => {
        // DM files are visible only to the two participants
        if (!m.conversationId) return true;
        const c = s.get("conversations", m.conversationId);
        return !!c && (c.memberOneId === member._id || c.memberTwoId === member._id);
      })
      .sort((a, b) => b._creationTime - a._creationTime)
      .map((m) => ({
        messageId: m._id,
        url: storageUrl(m.image)!,
        name: "image",
        contentType: "image/png",
        size: 0,
        isImage: true,
        time: m._creationTime,
        author: (() => {
          const mm = s.get("members", m.memberId);
          return mm ? s.get("users", mm.userId) : null;
        })(),
        location: messageLocation(m, member._id),
      }));
  }),
};

// ---- huddles ---------------------------------------------------------------
// Mock keeps presence only. Go backend: LiveKit (self-hosted SFU) for audio.

const findHuddle = (a: { channelId?: Id<"channels">; conversationId?: Id<"conversations"> }) =>
  s.getDb().huddles.find(
    (h) => (a.channelId && h.channelId === a.channelId) || (a.conversationId && h.conversationId === a.conversationId)
  ) ?? null;

const huddles = {
  /** Server only: LiveKit credentials for the current huddle. */
  token: query(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    (_: { workspaceId: Id<"workspaces"> }): { url: string; token: string; room: string } => {
      throw new Error("Huddle audio needs the OpenPing server");
    }
  ),
  get: query((args: { channelId?: Id<"channels">; conversationId?: Id<"conversations"> }) => {
    const h = findHuddle(args);
    if (!h) return null;
    return {
      ...h,
      participants: h.memberIds
        .map((id) => {
          const m = s.get("members", id);
          const u = m ? s.get("users", m.userId) : null;
          return m && u ? { memberId: m._id, user: u } : null;
        })
        .filter((x): x is NonNullable<typeof x> => !!x),
    };
  }),
  /** The huddle the current member is in (one at a time, like Slack). */
  current: query((args: { workspaceId: Id<"workspaces"> }) => {
    const userId = authUserId();
    const member = userId ? memberOf(args.workspaceId, userId) : null;
    if (!member) return null;
    const h = s.getDb().huddles.find((x) => x.memberIds.includes(member._id));
    if (!h) return null;
    const label = h.channelId
      ? `#${s.get("channels", h.channelId)?.name ?? ""}`
      : messageLocation({ conversationId: h.conversationId } as Doc<"messages">, member._id).label;
    const canEnd = !!h.conversationId || member.role === "admin" || h.memberIds[0] === member._id;
    return { ...h, label, memberCount: h.memberIds.length, canEnd };
  }),
  join: mutation((args: { workspaceId: Id<"workspaces">; channelId?: Id<"channels">; conversationId?: Id<"conversations"> }) => {
    const member = requireMember(args.workspaceId);
    const d = s.getDb();
    // leave any other huddle first
    for (const h of d.huddles) h.memberIds = h.memberIds.filter((m) => m !== member._id);
    d.huddles = d.huddles.filter((h) => h.memberIds.length > 0);
    const existing = findHuddle(args);
    if (existing) {
      existing.memberIds.push(member._id);
      return existing._id;
    }
    return s.insert("huddles", {
      workspaceId: args.workspaceId,
      channelId: args.channelId,
      conversationId: args.conversationId,
      memberIds: [member._id],
    });
  }),
  /** Ends it for everyone in it. */
  end: mutation((args: { workspaceId: Id<"workspaces">; huddleId: Id<"huddles"> }) => {
    requireMember(args.workspaceId);
    const d = s.getDb();
    d.huddles = d.huddles.filter((h) => h._id !== args.huddleId);
    return null;
  }),
  /** What huddles may carry here (admin.setHuddles); both off = no huddles. */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  policy: query((_: { workspaceId: Id<"workspaces"> }): { audio: boolean; video: boolean } | null => ({ audio: true, video: true })),
  leave: mutation((args: { workspaceId: Id<"workspaces"> }) => {
    const member = requireMember(args.workspaceId);
    const d = s.getDb();
    for (const h of d.huddles) h.memberIds = h.memberIds.filter((m) => m !== member._id);
    d.huddles = d.huddles.filter((h) => h.memberIds.length > 0);
    return null;
  }),
};

// ---- unread / presence / search (mock: minimal, server has the real logic) ---

export type UnreadGroup = {
  targetId: string;
  channelId?: Id<"channels"> | null;
  conversationId?: Id<"conversations"> | null;
  location: unknown;
  messages: ThreadView["root"][];
};
const unread = {
  /** Slack "All unreads": unread messages grouped by channel / DM, newest group first (server only) */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  messages: query((_: { workspaceId: Id<"workspaces"> }) => [] as UnreadGroup[]),
  /** { [channelId | conversationId]: { unread, mentions } } */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  get: query((_: { workspaceId: Id<"workspaces"> }) => ({}) as Record<string, { unread: number; mentions: number }>),
  /** Returns the previous read time (drives the "New messages" divider). */
  markRead: mutation(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    (_: { workspaceId: Id<"workspaces">; channelId?: Id<"channels">; conversationId?: Id<"conversations"> }) => Date.now()
  ),
  /** Shift+Esc: mark every channel and DM read (server only). */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  markAllRead: mutation((_: { workspaceId: Id<"workspaces"> }) => true),
  /** "Mark unread": from this message on. Returns the channel / conversation id. */
  markUnread: mutation((args: { messageId: Id<"messages"> }) => {
    const m = s.get("messages", args.messageId);
    return (m?.channelId ?? m?.conversationId ?? "") as string;
  }),
};

const presence = {
  /** Member ids currently online. */
  get: query((args: { workspaceId: Id<"workspaces"> }) => {
    const userId = authUserId();
    const me = userId ? memberOf(args.workspaceId, userId) : null;
    return me ? [me._id] : ([] as Id<"members">[]);
  }),
};

const search = {
  messages: query((args: { workspaceId: Id<"workspaces">; query: string; tzOffset?: number }) => {
    const member = requireMember(args.workspaceId);
    const q = args.query.trim().toLowerCase();
    if (q.length < 2) return [];
    return s
      .getDb()
      .messages.filter((m) => m.workspaceId === args.workspaceId && plainText(m.body).toLowerCase().includes(q))
      .sort((a, b) => b._creationTime - a._creationTime)
      .slice(0, 50)
      .map((m) => {
        const pm = populateMessage(m);
        return pm ? { message: pm, location: messageLocation(m, member._id) } : null;
      })
      .filter((x): x is NonNullable<typeof x> => !!x);
  }),
};

// ---- scheduled messages / reminders (server only; the demo mode has no clock worker)
const serverOnly = () => {
  throw new Error("Needs the OpenPing server");
};
const scheduled = {
  create: mutation(
    (_args: {
      workspaceId: Id<"workspaces">;
      body: string;
      image?: Id<"_storage">;
      channelId?: Id<"channels">;
      conversationId?: Id<"conversations">;
      parentMessageId?: Id<"messages">;
      sendAt: number;
    }): string => serverOnly()
  ),
  list: query((_args: { workspaceId: Id<"workspaces"> }) => [] as ScheduledView[]),
  remove: mutation((_args: { id: string }): string => serverOnly()),
  sendNow: mutation((_args: { id: string }): string => serverOnly()),
  reschedule: mutation((_args: { id: string; sendAt?: number; body?: string }): string => serverOnly()),
};
export type ConversationPrefs = Record<string, { starred: boolean; muted: boolean; starredAt?: number | null }>;
const prefs = {
  /** { [channelId | conversationId]: { starred, muted } } for the current member */
  get: query((_args: { workspaceId: Id<"workspaces"> }) => ({}) as ConversationPrefs),
  set: mutation(
    (_args: Omit<MessagePlace, "parentMessageId"> & {
      workspaceId: Id<"workspaces">;
      starred?: boolean;
      muted?: boolean;
    }): boolean => serverOnly()
  ),
};
export type ThreadView = {
  root: PopulatedMessage;
  replies: PopulatedMessage[];
  replyCount: number;
  location: { kind: string; label: string; channelId?: Id<"channels">; memberId?: Id<"members"> };
};
const threads = {
  /** Threads I started or replied to, latest reply first (server only). */
  list: query((_args: { workspaceId: Id<"workspaces"> }) => [] as ThreadView[]),
  /** am I following this thread (author / replied / followed, minus unfollowed)? */
  following: query((_args: { messageId: Id<"messages"> }) => false as boolean),
  /** Slack "Get notified about new replies" (true) / "Turn off notifications for replies" (false) */
  follow: mutation((_args: { messageId: Id<"messages">; following: boolean }): boolean => serverOnly()),
};
const dnd = {
  /** { memberId: until } for members who paused notifications (server only) */
  get: query((_args: { workspaceId: Id<"workspaces"> }) => ({}) as Record<string, number>),
  /** until = null resumes notifications */
  set: mutation((_args: { workspaceId: Id<"workspaces">; until: number | null }): string => serverOnly()),
  /** my daily do-not-disturb hours (local minutes after midnight), or null */
  getSchedule: query((_args: Record<string, never>) => null as { startMin: number; endMin: number } | null),
  /** startMin/endMin null = no schedule; tzOffset = new Date().getTimezoneOffset() */
  setSchedule: mutation(
    (_args: { workspaceId: Id<"workspaces">; startMin: number | null; endMin: number | null; tzOffset: number }): string =>
      serverOnly()
  ),
};
const emoji = {
  /** workspace custom emoji, sorted by name (server only) */
  list: query((_args: { workspaceId: Id<"workspaces"> }) =>
    [] as { name: string; url: string; createdBy: string; createdByName?: string; createdAt: number }[]),
  /** returns the stored name */
  add: mutation((_args: { workspaceId: Id<"workspaces">; name: string; fileId: string }): string => serverOnly()),
  remove: mutation((_args: { workspaceId: Id<"workspaces">; name: string }): boolean => serverOnly()),
};
export type Bookmark = { _id: string; _creationTime: number; title: string; url: string; createdBy: string };
const bookmarks = {
  list: query((_args: { channelId?: Id<"channels">; conversationId?: Id<"conversations"> }) => [] as Bookmark[]),
  add: mutation(
    (_args: { channelId?: Id<"channels">; conversationId?: Id<"conversations">; title?: string; url: string }): string =>
      serverOnly()
  ),
  update: mutation((_args: { id: string; title?: string; url: string }): string => serverOnly()),
  remove: mutation((_args: { id: string }): boolean => serverOnly()),
};
export type SidebarSections = { sections: { id: string; name: string }[]; items: Record<string, string> };
const sections = {
  /** my custom sidebar sections + which channel / DM (target id) sits in which */
  get: query((_args: { workspaceId: Id<"workspaces"> }) => ({ sections: [], items: {} }) as SidebarSections),
  create: mutation((_args: { workspaceId: Id<"workspaces">; name: string }): string => serverOnly()),
  rename: mutation((_args: { workspaceId: Id<"workspaces">; id: string; name: string }): string => serverOnly()),
  remove: mutation((_args: { workspaceId: Id<"workspaces">; id: string }): boolean => serverOnly()),
  /** sectionId null = back to the default Channels / Direct messages */
  move: mutation(
    (_args: { workspaceId: Id<"workspaces">; targetId: string; sectionId: string | null }): boolean => serverOnly()
  ),
};
type GroupArgs = {
  workspaceId: Id<"workspaces">;
  handle: string;
  name: string;
  description?: string;
  memberIds: string[];
};
const groups = {
  list: query((_args: { workspaceId: Id<"workspaces"> }) =>
    [] as { _id: string; handle: string; name: string; description: string; createdBy: string; memberIds: string[] }[]),
  create: mutation((_args: GroupArgs): string => serverOnly()),
  update: mutation((_args: GroupArgs & { id: string }): string => serverOnly()),
  remove: mutation((_args: { workspaceId: Id<"workspaces">; id: string }): boolean => serverOnly()),
};
export type InviteView = { token: string; email: string; createdAt: number; expiresAt: number; role?: "member" | "guest" };
const invites = {
  /** pending invitations (admins) */
  list: query((_args: { workspaceId: Id<"workspaces"> }) => [] as InviteView[]),
  /** one personal link per address; existing members come back as { member: true } */
  create: mutation(
    (_args: { workspaceId: Id<"workspaces">; emails: string[]; role?: "member" | "guest"; channelIds?: Id<"channels">[] }): { email: string; token?: string; member?: boolean }[] =>
      serverOnly()
  ),
  revoke: mutation((_args: { workspaceId: Id<"workspaces">; token: string }): boolean => serverOnly()),
  info: query((_args: { token: string }) =>
    null as { workspaceId: string; workspaceName: string; email: string; status: "ok" | "used" | "expired" } | null),
  /** joins the workspace; returns its id */
  accept: mutation((_args: { token: string }): string => serverOnly()),
};
const pins = {
  /** Pin / un-pin a message in its channel or DM. Returns true when now pinned. */
  toggle: mutation((_args: { messageId: Id<"messages"> }): boolean => serverOnly()),
  list: query((_args: { channelId?: Id<"channels">; conversationId?: Id<"conversations"> }) => [] as PopulatedMessage[]),
};
const reminders = {
  create: mutation(
    (_args: { workspaceId: Id<"workspaces">; text?: string; remindAt: number; messageId?: Id<"messages"> }): string =>
      serverOnly()
  ),
  list: query((_args: { workspaceId: Id<"workspaces"> }) => [] as ReminderView[]),
  remove: mutation((_args: { id: string }): string => serverOnly()),
  complete: mutation((_args: { id: string; completed?: boolean }): string => serverOnly()),
  snooze: mutation((_args: { id: string; remindAt: number }): string => serverOnly()),
};

export type AuditEntry = {
  id: number;
  at: number;
  userId: string | null;
  action: string;
  details: Record<string, unknown>;
  ip: string | null;
  name: string | null;
  email: string | null;
};
export type MfaStatus = { enabled: boolean; recoveryLeft: number; requiredBy: string[] };
const mfa = {
  status: query((_args: Record<string, never>) => ({ enabled: false, recoveryLeft: 0, requiredBy: [] }) as MfaStatus),
  /** starts setup: a new secret + its QR (SVG) for the authenticator app */
  setup: mutation((_args: Record<string, never>): { secret: string; uri: string; qr: string } => serverOnly()),
  enable: mutation((_args: { code: string }): { recoveryCodes: string[] } => serverOnly()),
  disable: mutation((_args: { code: string }): boolean => serverOnly()),
  recoveryCodes: mutation((_args: { code: string }): { recoveryCodes: string[] } => serverOnly()),
};
export type Classification = { id: string; name: string; color: string; description: string };
const classifications = {
  list: query((_args: { workspaceId: Id<"workspaces"> }) => ({ items: [] as Classification[], defaultId: null as string | null })),
};
export type LegalHold = { id: string; memberId: string; name: string; email: string; createdAt: number; reason: string };
const admin = {
  sessionPolicy: query(
    (_args: { workspaceId: Id<"workspaces"> }) =>
      ({ sessionHours: null as number | null, ipAllowlist: [] as string[], yourIp: null as string | null })
  ),
  setSessionPolicy: mutation(
    (_args: { workspaceId: Id<"workspaces">; sessionHours: number | null; ipAllowlist: string[] }): boolean => serverOnly()
  ),
  /** ends every session of that person (they sign in again) */
  /** both off: huddles in progress end and nobody can start one */
  setHuddles: mutation(
    (_args: { workspaceId: Id<"workspaces">; audio: boolean; video: boolean }): { audio: boolean; video: boolean } => serverOnly()
  ),
  /** a temporary password, returned once */
  resetPassword: mutation((_args: { workspaceId: Id<"workspaces">; memberId: Id<"members"> }): { password: string } => serverOnly()),
  signOutMember: mutation((_args: { workspaceId: Id<"workspaces">; memberId: Id<"members"> }): boolean => serverOnly()),
  classificationSave: mutation(
    (_args: { workspaceId: Id<"workspaces">; id?: string; name: string; color: string; description?: string }): string => serverOnly()
  ),
  classificationRemove: mutation((_args: { workspaceId: Id<"workspaces">; id: string }): string => serverOnly()),
  classificationDefault: mutation((_args: { workspaceId: Id<"workspaces">; id: string | null }): boolean => serverOnly()),
  retention: query(
    (_args: { workspaceId: Id<"workspaces"> }) =>
      ({ retentionDays: null as number | null, dmRetentionDays: null as number | null, holds: [] as LegalHold[] })
  ),
  setRetention: mutation(
    (_args: { workspaceId: Id<"workspaces">; retentionDays: number | null; dmRetentionDays: number | null }): boolean => serverOnly()
  ),
  holdAdd: mutation((_args: { workspaceId: Id<"workspaces">; memberId: Id<"members">; reason: string }): string => serverOnly()),
  holdRelease: mutation((_args: { workspaceId: Id<"workspaces">; id: string }): string => serverOnly()),
  /** run the policy now (it also runs every hour) */
  applyRetention: mutation((_args: { workspaceId: Id<"workspaces"> }): { deleted: number } => serverOnly()),
  security: query(
    (_args: { workspaceId: Id<"workspaces"> }) =>
      ({ requireMfa: false, withoutMfa: [] as { name: string; email: string }[] })
  ),
  setRequireMfa: mutation((_args: { workspaceId: Id<"workspaces">; on: boolean }): boolean => serverOnly()),
  /** Admin only: the workspace's audit trail, newest first. `before` = an entry id (older page). */
  auditLog: query(
    (_args: { workspaceId: Id<"workspaces">; q?: string; before?: number; limit?: number }) =>
      ({ items: [] as AuditEntry[], next: null as number | null })
  ),
};

export type Webhook = { _id: string; _creationTime: number; channelId: string; name: string; createdBy: string; lastUsedAt: number | null };
/** Slack "Incoming Webhooks" (admins): other systems post into a channel */
const webhooks = {
  list: query((_args: { workspaceId: Id<"workspaces"> }) => [] as Webhook[]),
  /** returns the secret path once (/api/hooks/<token>) */
  create: mutation(
    (_args: { workspaceId: Id<"workspaces">; channelId: Id<"channels">; name: string }): { id: string; path: string } => serverOnly()
  ),
  remove: mutation((_args: { id: string }): string => serverOnly()),
};

export const api = {
  users,
  workspaces,
  channels,
  members,
  conversations,
  messages,
  reactions,
  upload,
  saved,
  activity,
  dms,
  files,
  huddles,
  unread,
  presence,
  search,
  scheduled,
  reminders,
  pins,
  prefs,
  threads,
  dnd,
  emoji,
  bookmarks,
  sections,
  groups,
  invites,
  admin,
  mfa,
  classifications,
  webhooks,
};

// RPC names = "<namespace>.<function>" (same names the Rust server serves)
for (const [ns, fns] of Object.entries(api)) {
  for (const [fn, ref] of Object.entries(fns)) (ref as FunctionRef<unknown, unknown>).name = `${ns}.${fn}`;
}
