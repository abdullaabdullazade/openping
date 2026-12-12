// Demo data so the UI is populated on first launch.
// Demo login: demo@openping.local / demo1234

import type { DB } from "./store";
import type { Id } from "./types";

const id = <T extends string>(s: string) => s as Id<T & never>;

export function seed(db: DB): DB {
  const now = Date.now();
  const min = 60_000;

  const users = [
    { key: "demo", name: "Demo User", email: "demo@openping.local" },
    { key: "aysel", name: "Aysel Mammadova", email: "aysel@openping.local" },
    { key: "rauf", name: "Rauf Hasanov", email: "rauf@openping.local" },
    { key: "nigar", name: "Nigar Aliyeva", email: "nigar@openping.local" },
  ];

  const ws = id<"workspaces">("ws_main");

  for (const u of users) {
    db.users.push({
      _id: id<"users">(`u_${u.key}`),
      _creationTime: now - 30 * 24 * 60 * min,
      name: u.name,
      email: u.email,
    });
    db.passwords[u.email] = "demo1234";
  }

  db.workspaces.push({
    _id: ws,
    _creationTime: now - 30 * 24 * 60 * min,
    name: "Acmecorp",
    userId: id<"users">("u_demo"),
    joinCode: "eb2026",
  });

  for (const u of users) {
    db.members.push({
      _id: id<"members">(`m_${u.key}`),
      _creationTime: now - 29 * 24 * 60 * min,
      userId: id<"users">(`u_${u.key}`),
      workspaceId: ws,
      role: u.key === "demo" ? "admin" : "member",
    });
  }

  const channels = ["general", "it-support", "finance", "announcements"];
  channels.forEach((name, i) => {
    db.channels.push({
      _id: id<"channels">(`c_${i}`),
      _creationTime: now - 28 * 24 * 60 * min,
      name,
      workspaceId: ws,
    });
  });

  const general = id<"channels">("c_0");
  const msgs: Array<[string, string, number]> = [
    ["aysel", "Good morning, team! ☀️", 180],
    ["rauf", "Good morning! There's a sprint meeting today at 11:00.", 170],
    ["nigar", "Noted 👍 I'll share the report before the meeting.", 160],
    ["demo", "Welcome to OpenPing! All of the data stays on your own servers.", 30],
  ];
  msgs.forEach(([who, body, ago], i) => {
    db.messages.push({
      _id: id<"messages">(`msg_${i}`),
      _creationTime: now - ago * min,
      body: JSON.stringify({ ops: [{ insert: `${body}\n` }] }),
      memberId: id<"members">(`m_${who}`),
      workspaceId: ws,
      channelId: general,
    });
  });

  // a thread reply + reactions on the sprint message
  db.messages.push({
    _id: id<"messages">("msg_reply"),
    _creationTime: now - 165 * min,
    body: JSON.stringify({ ops: [{ insert: "Will there be a Zoom link, or is it in the office?\n" }] }),
    memberId: id<"members">("m_aysel"),
    workspaceId: ws,
    parentMessageId: id<"messages">("msg_1"),
    channelId: general,
  });
  db.reactions.push(
    {
      _id: id<"reactions">("r_1"),
      _creationTime: now,
      workspaceId: ws,
      messageId: id<"messages">("msg_1"),
      memberId: id<"members">("m_nigar"),
      value: "👍",
    },
    {
      _id: id<"reactions">("r_2"),
      _creationTime: now,
      workspaceId: ws,
      messageId: id<"messages">("msg_1"),
      memberId: id<"members">("m_aysel"),
      value: "👍",
    }
  );

  // activity for the demo user: a mention, a thread reply and a reaction
  const delta = (t: string) => JSON.stringify({ ops: [{ insert: t + "\n" }] });
  db.messages.push(
    {
      _id: id<"messages">("msg_mention"),
      _creationTime: now - 20 * min,
      body: delta("@Demo can you check the latest version of the report?"),
      memberId: id<"members">("m_rauf"),
      workspaceId: ws,
      channelId: id<"channels">("c_1"),
    },
    {
      _id: id<"messages">("msg_demo_reply"),
      _creationTime: now - 15 * min,
      body: delta("Nice! Everything stays on the local server? 👏"),
      memberId: id<"members">("m_nigar"),
      workspaceId: ws,
      channelId: general,
      parentMessageId: id<"messages">("msg_3"),
    }
  );
  db.reactions.push({
    _id: id<"reactions">("r_3"),
    _creationTime: now - 10 * min,
    workspaceId: ws,
    messageId: id<"messages">("msg_3"),
    memberId: id<"members">("m_aysel"),
    value: "🎉",
  });

  // a direct message conversation
  const conv = id<"conversations">("conv_demo_aysel");
  db.conversations.push({
    _id: conv,
    _creationTime: now - 60 * min,
    workspaceId: ws,
    memberOneId: id<"members">("m_demo"),
    memberTwoId: id<"members">("m_aysel"),
  });
  db.messages.push(
    {
      _id: id<"messages">("dm_1"),
      _creationTime: now - 50 * min,
      body: delta("Hi! Can you send the slides for tomorrow's presentation?"),
      memberId: id<"members">("m_aysel"),
      workspaceId: ws,
      conversationId: conv,
    },
    {
      _id: id<"messages">("dm_2"),
      _creationTime: now - 45 * min,
      body: delta("Sure, I'll send them after lunch 👍"),
      memberId: id<"members">("m_demo"),
      workspaceId: ws,
      conversationId: conv,
    }
  );

  return db;
}
