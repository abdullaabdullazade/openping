// Domain types shared by the UI and the backend client.
// These mirror the future Go API contract. When the Go backend lands,
// keep these in sync with the OpenAPI spec (or generate them from it).

export type TableName =
  | "users"
  | "workspaces"
  | "members"
  | "channels"
  | "conversations"
  | "messages"
  | "reactions"
  | "saved"
  | "huddles"
  | "_storage";

/** Branded string id, e.g. Id<"channels">. */
export type Id<T extends TableName> = string & { __table: T };

interface Base<T extends TableName> {
  _id: Id<T>;
  _creationTime: number;
}

export interface UserDoc extends Base<"users"> {
  name?: string;
  email?: string;
  image?: string;
  /** IANA time zone, e.g. "Asia/Baku" */
  timezone?: string;
}

export interface WorkspaceDoc extends Base<"workspaces"> {
  name: string;
  userId: Id<"users">;
  joinCode: string;
}

export interface MemberDoc extends Base<"members"> {
  userId: Id<"users">;
  workspaceId: Id<"workspaces">;
  role: "admin" | "member" | "guest";
  /** job title shown on the profile */
  title?: string;
  /** custom status, e.g. 🌴 "On vacation" */
  statusEmoji?: string;
  statusText?: string;
  statusExpiresAt?: number | null;
  /** manually set to away */
  away?: boolean;
}

export interface ChannelDoc extends Base<"channels"> {
  name: string;
  workspaceId: Id<"workspaces">;
  isPrivate?: boolean;
  topic?: string;
  description?: string;
  createdBy?: Id<"members"> | null;
  /** set when archived (read-only, hidden from the sidebar) */
  archivedAt?: number | null;
  /** Slack "Posting permissions": who can start messages */
  posting?: "everyone" | "admins";
  /** admins-only channels: can everyone still reply in threads? */
  threadReplies?: boolean;
  /** classification label shown as a banner */
  classificationId?: string | null;
}

/** A channel as the current member sees it. */
export type ChannelView = ChannelDoc & { isMember: boolean; memberCount: number; /** newest top-level message (or creation) */ lastActivity?: number };

/** Non-image attachment on a message. */
export interface FileInfo {
  url: string;
  name: string;
  contentType: string;
  size: number;
}

export interface ConversationDoc extends Base<"conversations"> {
  workspaceId: Id<"workspaces">;
  memberOneId: Id<"members">;
  memberTwoId: Id<"members">;
}

/**
 * Where a message lives: a channel or a DM (exactly one of the two), and
 * optionally the thread root inside it.
 */
export type MessagePlace = Partial<{
  channelId: Id<"channels">;
  conversationId: Id<"conversations">;
  parentMessageId: Id<"messages">;
}>;

export interface MessageDoc extends Base<"messages">, MessagePlace {
  body: string;
  image?: Id<"_storage">;
  memberId: Id<"members">;
  workspaceId: Id<"workspaces">;
  updatedAt?: number;
  /** posted by an app (incoming webhook): shown under this name with an APP tag */
  appName?: string;
}

export interface ReactionDoc extends Base<"reactions"> {
  workspaceId: Id<"workspaces">;
  messageId: Id<"messages">;
  memberId: Id<"members">;
  value: string;
}

/** "Later" - a member's saved messages. */
export interface SavedDoc extends Base<"saved"> {
  workspaceId: Id<"workspaces">;
  memberId: Id<"members">;
  messageId: Id<"messages">;
}

/** Active audio huddle in a channel or DM. */
export interface HuddleDoc extends Base<"huddles">, Omit<MessagePlace, "parentMessageId"> {
  workspaceId: Id<"workspaces">;
  memberIds: Id<"members">[];
}

export interface StorageDoc extends Base<"_storage"> {
  url: string;
}

interface DocMap {
  users: UserDoc;
  workspaces: WorkspaceDoc;
  members: MemberDoc;
  channels: ChannelDoc;
  conversations: ConversationDoc;
  messages: MessageDoc;
  reactions: ReactionDoc;
  saved: SavedDoc;
  huddles: HuddleDoc;
  _storage: StorageDoc;
}

export type Doc<T extends TableName> = DocMap[T];

/** A message waiting to be sent at `sendAt` ("Schedule message"). */
export interface ScheduledView {
  _id: string;
  body: string;
  hasFile: boolean;
  channelId?: Id<"channels"> | null;
  conversationId?: Id<"conversations"> | null;
  parentMessageId?: Id<"messages"> | null;
  sendAt: number;
  /** why it could not be sent (it waits for a new time or "Send now") */
  error?: string | null;
  channelName?: string | null;
  /** the other person, for DMs */
  memberId?: Id<"members"> | null;
  memberName?: string | null;
}

/** "/remind" or "Remind me about this". */
export interface ReminderView {
  _id: string;
  text: string;
  remindAt: number;
  messageId?: Id<"messages"> | null;
  fired: boolean;
  completed: boolean;
  channelId?: Id<"channels"> | null;
  conversationId?: Id<"conversations"> | null;
  parentMessageId?: Id<"messages"> | null;
  /** DM reminders: the other person */
  memberId?: Id<"members"> | null;
}
