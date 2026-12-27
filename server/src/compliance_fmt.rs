//! Compliance export formats (what archiving / e-discovery systems ingest):
//! - Actiance XML (Smarsh Vantage "FileDump"/"Conversation" schema, laid out
//!   like Mattermost's Actiance export),
//! - Global Relay (one RFC 5322 MIME message per channel per day),
//! - CSV (one row per message, edit and deletion).
//!
//! Pure functions over an [`Export`]: no database, no I/O except through the
//! `fetch` (attachment bytes) and `sink` (archive entry) callbacks.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use data_encoding::BASE64;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ChannelKind {
    Public,
    Private,
    Direct,
}

impl ChannelKind {
    /// Mattermost/Actiance wording, also used in CSV and mail headers.
    pub fn label(self) -> &'static str {
        match self {
            ChannelKind::Public => "public",
            ChannelKind::Private => "private",
            ChannelKind::Direct => "direct",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Channel {
    pub id: String,
    /// "general", or "Leyla, Demo" for a DM
    pub name: String,
    pub kind: ChannelKind,
}

#[derive(Clone, Debug, Default)]
pub struct User {
    pub id: String,
    pub email: String,
    pub name: String,
}

#[derive(Clone, Debug)]
pub struct FileRef {
    pub id: String,
    pub name: String,
    pub content_type: String,
    pub size: i64,
}

impl FileRef {
    /// Path of the attachment inside the archive.
    pub fn zip_path(&self) -> String {
        format!("files/{}/{}", self.id, safe_name(&self.name))
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PostKind {
    /// the message as it is now (`edited` when it was changed since)
    Message { edited: bool },
    /// a previous version, replaced at `at` by `by`
    PreviousVersion,
    /// removed at `at` by `by`; text is the last version
    Deleted,
}

#[derive(Clone, Debug)]
pub struct Post {
    pub id: String,
    /// creation time for messages; edit/deletion time for history rows
    pub at: i64,
    /// when the message was first written (same as `at` for live messages)
    pub created_at: i64,
    pub updated_at: Option<i64>,
    pub channel_id: String,
    pub thread_root: Option<String>,
    pub author: User,
    /// who edited/deleted it (history rows)
    pub by: Option<User>,
    /// posted by an integration (incoming webhook) under this name
    pub app_name: Option<String>,
    pub text: String,
    pub file: Option<FileRef>,
    pub kind: PostKind,
}

#[derive(Clone, Debug, Default)]
pub struct Export {
    pub id: String,
    pub workspace_id: String,
    pub workspace_name: String,
    pub from: i64,
    pub to: i64,
    pub generated_at: i64,
    pub channels: Vec<Channel>,
    /// sorted by `at`
    pub posts: Vec<Post>,
    /// channel id -> (member, joined at)
    pub members: HashMap<String, Vec<(User, i64)>>,
}

impl Export {
    fn channel(&self, id: &str) -> Option<&Channel> {
        self.channels.iter().find(|c| c.id == id)
    }

    /// Channels that have activity in the range, in a stable order.
    fn active_channels(&self) -> Vec<&Channel> {
        let used: BTreeSet<&str> = self.posts.iter().map(|p| p.channel_id.as_str()).collect();
        let mut v: Vec<&Channel> = self.channels.iter().filter(|c| used.contains(c.id.as_str())).collect();
        v.sort_by(|a, b| (a.kind.label(), &a.name, &a.id).cmp(&(b.kind.label(), &b.name, &b.id)));
        v
    }

    /// Everyone who took part in a channel: members who joined before the end
    /// of the range plus anyone who posted, with when they entered.
    fn participants(&self, channel: &str, posts: &[&Post], start: i64) -> Vec<(User, i64)> {
        let mut out: BTreeMap<String, (User, i64)> = BTreeMap::new();
        for (u, joined) in self.members.get(channel).into_iter().flatten() {
            if *joined < self.to {
                out.insert(u.id.clone(), (u.clone(), (*joined).max(start)));
            }
        }
        for p in posts {
            let e = out.entry(p.author.id.clone()).or_insert_with(|| (p.author.clone(), p.at));
            e.1 = e.1.min(p.at).max(start);
        }
        let mut v: Vec<(User, i64)> = out.into_values().collect();
        v.sort_by(|a, b| (a.1, &a.0.email).cmp(&(b.1, &b.0.email)));
        v
    }
}

pub type Fetch<'a> = dyn FnMut(&FileRef) -> Option<Vec<u8>> + 'a;
pub type Sink<'a> = dyn FnMut(&str, &[u8]) -> anyhow::Result<()> + 'a;
/// Stream an attachment straight into the archive entry `path` (never whole
/// in memory); Ok(false) = the file is missing.
pub type Attach<'a> = dyn FnMut(&FileRef, &str) -> anyhow::Result<bool> + 'a;

/// Totals reported back to the job (and the manifest).
#[derive(Default, Debug, Clone, Copy)]
pub struct Stats {
    pub messages: usize,
    pub files: usize,
    pub missing_files: usize,
}

// ---- shared helpers ----------------------------------------------------------------

/// A file name that is safe as a single archive path segment.
pub fn safe_name(raw: &str) -> String {
    let s: String = raw
        .chars()
        .map(|c| if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { '_' } else { c })
        .collect();
    let s = s.trim().trim_start_matches('.').to_string();
    let s: String = s.chars().take(120).collect();
    if s.is_empty() { "file".into() } else { s }
}

fn ts(ms: i64) -> time::OffsetDateTime {
    time::OffsetDateTime::from_unix_timestamp_nanos(ms as i128 * 1_000_000).unwrap_or(time::OffsetDateTime::UNIX_EPOCH)
}

pub fn iso(ms: i64) -> String {
    ts(ms).format(&time::format_description::well_known::Rfc3339).unwrap_or_default()
}

/// "2026-12-04" (UTC)
pub fn day_of(ms: i64) -> String {
    let t = ts(ms);
    format!("{:04}-{:02}-{:02}", t.year(), u8::from(t.month()), t.day())
}

/// RFC 5322 date, always UTC: "Fri, 04 Dec 2026 10:00:00 +0000"
pub fn rfc5322_date(ms: i64) -> String {
    const DAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let t = ts(ms);
    format!(
        "{}, {:02} {} {:04} {:02}:{:02}:{:02} +0000",
        DAYS[t.weekday().number_days_from_monday() as usize],
        t.day(),
        MONTHS[u8::from(t.month()) as usize - 1],
        t.year(),
        t.hour(),
        t.minute(),
        t.second()
    )
}

fn hhmm(ms: i64) -> String {
    let t = ts(ms);
    format!("{:02}:{:02}:{:02}", t.hour(), t.minute(), t.second())
}

fn display_name(u: &User) -> &str {
    if u.name.trim().is_empty() { &u.email } else { &u.name }
}

fn channel_title(c: &Channel) -> String {
    match c.kind {
        ChannelKind::Direct => format!("DM: {}", c.name),
        _ => format!("#{}", c.name),
    }
}

// ---- XML (Actiance) ----------------------------------------------------------------

/// Escape text for XML 1.0 element content and attribute values. Characters
/// XML 1.0 cannot carry at all (most C0 controls, U+FFFE/U+FFFF) are dropped
/// so the document always parses.
pub fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            // keep line structure inside attributes and content
            '\t' | '\n' | '\r' => out.push(c),
            c if (c as u32) < 0x20 || c == '\u{FFFE}' || c == '\u{FFFF}' => {}
            c => out.push(c),
        }
    }
    out
}

fn el(out: &mut String, indent: usize, name: &str, value: &str) {
    out.push_str(&"  ".repeat(indent));
    out.push_str(&format!("<{name}>{}</{name}>\n", xml_escape(value)));
}

fn secs(ms: i64) -> String {
    (ms / 1000).to_string()
}

fn user_type(p: &Post) -> &'static str {
    if p.app_name.is_some() { "bot" } else { "user" }
}

/// Actiance XML: `actiance_export.xml` plus every attachment under `files/`.
pub fn write_actiance(x: &Export, attach: &mut Attach, sink: &mut Sink) -> anyhow::Result<Stats> {
    let mut stats = Stats::default();
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<FileDump xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\">\n");
    for ch in x.active_channels() {
        let posts: Vec<&Post> = x.posts.iter().filter(|p| p.channel_id == ch.id).collect();
        let start = posts.first().map(|p| p.at).unwrap_or(x.from).max(x.from);
        let end = posts.last().map(|p| p.at).unwrap_or(x.to);
        let people = x.participants(&ch.id, &posts, start);
        out.push_str(&format!("  <Conversation Perspective=\"{}\">\n", xml_escape(&channel_title(ch))));
        el(&mut out, 2, "RoomID", &format!("{} - {} - {}", ch.kind.label(), ch.name, ch.id));
        el(&mut out, 2, "StartTimeUTC", &secs(start));
        for (u, at) in &people {
            out.push_str("    <ParticipantEntered>\n");
            el(&mut out, 3, "LoginName", &u.email);
            el(&mut out, 3, "UserType", "user");
            el(&mut out, 3, "DateTimeUTC", &secs(*at));
            el(&mut out, 3, "CorporateEmailID", &u.email);
            out.push_str("    </ParticipantEntered>\n");
        }
        for p in &posts {
            stats.messages += 1;
            out.push_str("    <Message>\n");
            el(&mut out, 3, "MessageId", &p.id);
            el(&mut out, 3, "LoginName", &p.author.email);
            el(&mut out, 3, "UserType", user_type(p));
            el(&mut out, 3, "DateTimeUTC", &secs(p.at));
            el(&mut out, 3, "Content", &p.text);
            el(&mut out, 3, "PreviewsPost", p.thread_root.as_deref().unwrap_or(""));
            match p.kind {
                PostKind::Message { edited: true } => {
                    el(&mut out, 3, "UpdateAt", &secs(p.updated_at.unwrap_or(p.at)));
                    el(&mut out, 3, "UpdatedType", "EditedNewMsg");
                }
                PostKind::Message { edited: false } => {}
                PostKind::PreviousVersion => {
                    el(&mut out, 3, "UpdatedType", "EditedOriginalMsg");
                    el(&mut out, 3, "EditedNewMsgId", &p.id);
                }
                PostKind::Deleted => el(&mut out, 3, "UpdatedType", "Deleted"),
            }
            out.push_str("    </Message>\n");
            if let (Some(f), PostKind::Message { .. }) = (&p.file, p.kind) {
                let path = f.zip_path();
                for (tag, done) in [("FileTransferStarted", false), ("FileTransferEnded", true)] {
                    out.push_str(&format!("    <{tag}>\n"));
                    el(&mut out, 3, "LoginName", &p.author.email);
                    el(&mut out, 3, "UserType", user_type(p));
                    el(&mut out, 3, "UserFullName", display_name(&p.author));
                    el(&mut out, 3, "DateTimeUTC", &secs(p.at));
                    el(&mut out, 3, "UserFileName", &f.name);
                    el(&mut out, 3, "FileName", &path);
                    el(&mut out, 3, "CorporateEmailID", &p.author.email);
                    if done {
                        el(&mut out, 3, "Status", "Completed");
                    }
                    out.push_str(&format!("    </{tag}>\n"));
                }
                if attach(f, &path)? {
                    stats.files += 1;
                } else {
                    stats.missing_files += 1;
                }
            }
        }
        for (u, _) in &people {
            out.push_str("    <ParticipantLeft>\n");
            el(&mut out, 3, "LoginName", &u.email);
            el(&mut out, 3, "UserType", "user");
            el(&mut out, 3, "DateTimeUTC", &secs(end));
            el(&mut out, 3, "CorporateEmailID", &u.email);
            out.push_str("    </ParticipantLeft>\n");
        }
        el(&mut out, 2, "EndTimeUTC", &secs(end));
        out.push_str("  </Conversation>\n");
    }
    out.push_str("</FileDump>\n");
    sink("actiance_export.xml", out.as_bytes())?;
    Ok(stats)
}

// ---- CSV -----------------------------------------------------------------------------

pub const CSV_HEADER: &str = "Post Id,Post Created At,Post Type,Post Updated At,Changed At,Changed By,Channel Id,Channel Name,Channel Type,Thread Root Id,User Id,User Email,User Name,User Type,Message,Edited,Deleted,Attachment Names";

pub fn csv_field(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

/// `posts.csv` (UTF-8 with BOM so Excel reads it) plus attachments under `files/`.
pub fn write_csv(x: &Export, attach: &mut Attach, sink: &mut Sink) -> anyhow::Result<Stats> {
    let mut stats = Stats::default();
    let mut out = format!("\u{feff}{CSV_HEADER}\r\n");
    for p in &x.posts {
        stats.messages += 1;
        let ch = x.channel(&p.channel_id);
        let (kind, edited, deleted) = match p.kind {
            PostKind::Message { edited } => ("message", edited, false),
            PostKind::PreviousVersion => ("previous_version", true, false),
            PostKind::Deleted => ("deleted", false, true),
        };
        let changed = !matches!(p.kind, PostKind::Message { .. });
        let row = [
            csv_field(&p.id),
            csv_field(&iso(p.created_at)),
            csv_field(kind),
            csv_field(&p.updated_at.map(iso).unwrap_or_default()),
            csv_field(&if changed { iso(p.at) } else { String::new() }),
            csv_field(p.by.as_ref().map(|u| u.email.as_str()).unwrap_or("")),
            csv_field(&p.channel_id),
            csv_field(ch.map(|c| c.name.as_str()).unwrap_or("")),
            csv_field(ch.map(|c| c.kind.label()).unwrap_or("")),
            csv_field(p.thread_root.as_deref().unwrap_or("")),
            csv_field(&p.author.id),
            csv_field(&p.author.email),
            csv_field(p.app_name.as_deref().unwrap_or(&p.author.name)),
            csv_field(user_type(p)),
            csv_field(&p.text),
            csv_field(if edited { "true" } else { "false" }),
            csv_field(if deleted { "true" } else { "false" }),
            csv_field(p.file.as_ref().map(|f| f.name.as_str()).unwrap_or("")),
        ];
        out.push_str(&row.join(","));
        out.push_str("\r\n");
        if let (Some(f), PostKind::Message { .. }) = (&p.file, p.kind) {
            if attach(f, &f.zip_path())? {
                stats.files += 1;
            } else {
                stats.missing_files += 1;
            }
        }
    }
    sink("posts.csv", out.as_bytes())?;
    Ok(stats)
}

// ---- Global Relay (EML) ----------------------------------------------------------------

/// RFC 2047 encoded-word(s) for a header value when it isn't plain ASCII.
/// Long values are split into several words (each at most 75 characters),
/// never inside a UTF-8 sequence.
pub fn header_text(s: &str) -> String {
    let s: String = s.chars().filter(|c| !c.is_control()).collect();
    if s.chars().all(|c| c.is_ascii() && !c.is_ascii_control()) && !s.contains("=?") {
        return s;
    }
    let mut words = Vec::new();
    let mut chunk = String::new();
    for c in s.chars() {
        // 45 raw bytes -> 60 base64 chars + 12 for "=?UTF-8?B?" and "?=" = 72
        if chunk.len() + c.len_utf8() > 45 {
            words.push(format!("=?UTF-8?B?{}?=", BASE64.encode(chunk.as_bytes())));
            chunk.clear();
        }
        chunk.push(c);
    }
    if !chunk.is_empty() {
        words.push(format!("=?UTF-8?B?{}?=", BASE64.encode(chunk.as_bytes())));
    }
    words.join("\r\n ")
}

/// `"Display Name" <addr>` with the name encoded/quoted as needed.
pub fn mailbox(u: &User) -> String {
    let addr: String = u.email.chars().filter(|c| !c.is_control() && !matches!(c, '<' | '>' | ',' | ' ')).collect();
    let name = display_name(u);
    if name == u.email || name.is_empty() {
        return format!("<{addr}>");
    }
    let enc = header_text(name);
    if enc.starts_with("=?") {
        format!("{enc} <{addr}>")
    } else {
        format!("\"{}\" <{addr}>", name.replace('\\', "\\\\").replace('"', "\\\""))
    }
}

fn b64_lines(data: &[u8]) -> String {
    let enc = BASE64.encode(data);
    let mut out = String::with_capacity(enc.len() + enc.len() / 76 * 2 + 2);
    for chunk in enc.as_bytes().chunks(76) {
        out.push_str(std::str::from_utf8(chunk).unwrap_or(""));
        out.push_str("\r\n");
    }
    out
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

/// RFC 2231 filename* value.
fn pct(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

fn ascii_name(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_graphic() && c != '"' && c != '\\' || c == ' ' { c } else { '_' }).collect()
}

fn post_label(p: &Post) -> &'static str {
    match p.kind {
        PostKind::Message { edited: true } => " (edited)",
        PostKind::Message { edited: false } => "",
        PostKind::PreviousVersion => " [previous version, replaced]",
        PostKind::Deleted => " [deleted]",
    }
}

/// One conversation-day as a MIME message (multipart/mixed: text + HTML
/// alternatives, then the attachments).
pub fn channel_day_eml(
    x: &Export,
    ch: &Channel,
    day: &str,
    posts: &[&Post],
    fetch: &mut Fetch,
    stats: &mut Stats,
) -> String {
    let start = posts.first().map(|p| p.at).unwrap_or(x.from);
    let end = posts.last().map(|p| p.at).unwrap_or(start);
    let people = x.participants(&ch.id, posts, start);
    let posters: Vec<&User> = {
        let mut seen = BTreeSet::new();
        posts.iter().map(|p| &p.author).filter(|u| seen.insert(u.id.clone())).collect()
    };
    let from = posters.first().copied().or(people.first().map(|p| &p.0)).cloned().unwrap_or_default();
    let boundary = format!("=_os_mixed_{}", x.id);
    let alt = format!("=_os_alt_{}", x.id);
    let title = channel_title(ch);

    // bodies
    let mut text = format!(
        "Conversation: {title}\r\nChannel type: {}\r\nChannel id: {}\r\nWorkspace: {}\r\nDay (UTC): {day}\r\n\r\nParticipants:\r\n",
        ch.kind.label(),
        ch.id,
        x.workspace_name
    );
    let mut html = format!(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>{}</title></head><body>\
         <h2>{}</h2><p>Channel type: {}<br>Channel id: {}<br>Workspace: {}<br>Day (UTC): {day}</p>\
         <h3>Participants</h3><table border=\"1\" cellpadding=\"4\"><tr><th>Name</th><th>Email</th><th>Entered (UTC)</th><th>Messages</th></tr>",
        html_escape(&title),
        html_escape(&title),
        ch.kind.label(),
        html_escape(&ch.id),
        html_escape(&x.workspace_name)
    );
    for (u, at) in &people {
        let n = posts.iter().filter(|p| p.author.id == u.id).count();
        text.push_str(&format!("  {} <{}> entered {} ({n} messages)\r\n", display_name(u), u.email, iso(*at)));
        html.push_str(&format!(
            "<tr><td>{}</td><td>{}</td><td>{}</td><td>{n}</td></tr>",
            html_escape(display_name(u)),
            html_escape(&u.email),
            iso(*at)
        ));
    }
    text.push_str("\r\nMessages:\r\n");
    html.push_str("</table><h3>Messages</h3><table border=\"1\" cellpadding=\"4\"><tr><th>Time (UTC)</th><th>From</th><th>Message</th><th>Attachment</th></tr>");
    let mut attachments: Vec<(&FileRef, Vec<u8>)> = Vec::new();
    for p in posts {
        stats.messages += 1;
        let who = p.app_name.clone().unwrap_or_else(|| display_name(&p.author).to_string());
        let thread = p.thread_root.as_ref().map(|r| format!(" (reply in thread {r})")).unwrap_or_default();
        let by = p.by.as_ref().filter(|_| !matches!(p.kind, PostKind::Message { .. })).map(|u| format!(" by {}", u.email)).unwrap_or_default();
        text.push_str(&format!("[{}] {} <{}>{}{thread}{by}: {}\r\n", hhmm(p.at), who, p.author.email, post_label(p), p.text.replace('\n', "\r\n    ")));
        let file = p.file.as_ref().filter(|_| matches!(p.kind, PostKind::Message { .. }));
        if let Some(f) = file {
            text.push_str(&format!("    attachment: {} ({} bytes)\r\n", f.name, f.size));
        }
        html.push_str(&format!(
            "<tr><td>{}</td><td>{} &lt;{}&gt;</td><td>{}{}{}{}</td><td>{}</td></tr>",
            hhmm(p.at),
            html_escape(&who),
            html_escape(&p.author.email),
            html_escape(&p.text).replace('\n', "<br>"),
            html_escape(post_label(p)),
            html_escape(&thread),
            html_escape(&by),
            file.map(|f| html_escape(&f.name)).unwrap_or_default()
        ));
        if let Some(f) = file {
            match fetch(f) {
                Some(b) => {
                    stats.files += 1;
                    attachments.push((f, b));
                }
                None => stats.missing_files += 1,
            }
        }
    }
    html.push_str("</table></body></html>");

    // headers
    let to: Vec<String> = people.iter().map(|(u, _)| mailbox(u)).collect();
    let mut m = String::new();
    m.push_str(&format!("From: {}\r\n", mailbox(&from)));
    m.push_str(&format!("To: {}\r\n", if to.is_empty() { mailbox(&from) } else { to.join(",\r\n ") }));
    m.push_str(&format!("Date: {}\r\n", rfc5322_date(start)));
    m.push_str(&format!("Subject: {}\r\n", header_text(&format!("OpenPing Compliance Export: {title} ({day})"))));
    m.push_str(&format!("Message-ID: <{}.{}.{}@openping.compliance>\r\n", x.id, ch.id, day));
    m.push_str("MIME-Version: 1.0\r\n");
    m.push_str("X-GlobalRelay-MsgType: Chat\r\n");
    m.push_str(&format!("X-OpenPing-ChannelType: {}\r\n", ch.kind.label()));
    m.push_str(&format!("X-OpenPing-ChannelID: {}\r\n", ch.id));
    m.push_str(&format!("X-OpenPing-ChannelName: {}\r\n", header_text(&ch.name)));
    m.push_str(&format!("X-OpenPing-Workspace: {}\r\n", header_text(&x.workspace_name)));
    m.push_str(&format!("X-OpenPing-StartTime: {}\r\n", iso(start)));
    m.push_str(&format!("X-OpenPing-EndTime: {}\r\n", iso(end)));
    m.push_str(&format!("X-OpenPing-MessageCount: {}\r\n", posts.len()));
    m.push_str(&format!("Content-Type: multipart/mixed; boundary=\"{boundary}\"\r\n\r\n"));
    m.push_str("This is a multi-part message in MIME format.\r\n");
    // text + html alternatives
    m.push_str(&format!("--{boundary}\r\nContent-Type: multipart/alternative; boundary=\"{alt}\"\r\n\r\n"));
    m.push_str(&format!("--{alt}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n"));
    m.push_str(&b64_lines(text.as_bytes()));
    m.push_str(&format!("--{alt}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n"));
    m.push_str(&b64_lines(html.as_bytes()));
    m.push_str(&format!("--{alt}--\r\n"));
    for (f, bytes) in attachments {
        let ct: String = f.content_type.chars().filter(|c| c.is_ascii_graphic() && *c != '"' && *c != ';').collect();
        let ct = if ct.contains('/') { ct } else { "application/octet-stream".into() };
        m.push_str(&format!(
            "--{boundary}\r\nContent-Type: {ct}; name=\"{a}\"\r\nContent-Disposition: attachment; filename=\"{a}\"; filename*=UTF-8''{p}\r\nContent-Transfer-Encoding: base64\r\nX-OpenPing-FileID: {id}\r\n\r\n",
            a = ascii_name(&f.name),
            p = pct(&f.name),
            id = f.id
        ));
        m.push_str(&b64_lines(&bytes));
    }
    m.push_str(&format!("--{boundary}--\r\n"));
    m
}

/// Global Relay: `globalrelay/<day>/<channel>-<id>.eml`, one per channel per UTC day.
pub fn write_globalrelay(x: &Export, fetch: &mut Fetch, sink: &mut Sink) -> anyhow::Result<Stats> {
    let mut stats = Stats::default();
    for ch in x.active_channels() {
        let mut by_day: BTreeMap<String, Vec<&Post>> = BTreeMap::new();
        for p in x.posts.iter().filter(|p| p.channel_id == ch.id) {
            by_day.entry(day_of(p.at)).or_default().push(p);
        }
        for (day, posts) in by_day {
            let eml = channel_day_eml(x, ch, &day, &posts, fetch, &mut stats);
            sink(&format!("globalrelay/{day}/{}-{}.eml", safe_name(&ch.name), ch.id), eml.as_bytes())?;
        }
    }
    Ok(stats)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Format {
    Actiance,
    GlobalRelay,
    Csv,
}

impl Format {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "actiance" => Some(Format::Actiance),
            "globalrelay" | "global_relay" | "global-relay" => Some(Format::GlobalRelay),
            "csv" => Some(Format::Csv),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Format::Actiance => "actiance",
            Format::GlobalRelay => "globalrelay",
            Format::Csv => "csv",
        }
    }
}

/// Write every entry of the archive for `format`, then `manifest.json`.
/// Actiance / CSV stream attachments into their own entries (`attach`);
/// Global Relay embeds them in the EML, so it reads each one (`fetch`).
pub fn write_all(x: &Export, format: Format, fetch: &mut Fetch, attach: &mut Attach, sink: &mut Sink) -> anyhow::Result<Stats> {
    let stats = match format {
        Format::Actiance => write_actiance(x, attach, sink)?,
        Format::GlobalRelay => write_globalrelay(x, fetch, sink)?,
        Format::Csv => write_csv(x, attach, sink)?,
    };
    let manifest = serde_json::json!({
        "exportId": x.id, "format": format.as_str(), "workspaceId": x.workspace_id, "workspace": x.workspace_name,
        "from": iso(x.from), "to": iso(x.to), "generatedAt": iso(x.generated_at),
        "messages": stats.messages, "attachments": stats.files, "missingAttachments": stats.missing_files,
    });
    sink("manifest.json", serde_json::to_string_pretty(&manifest)?.as_bytes())?;
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(id: &str, name: &str) -> User {
        User { id: id.into(), email: format!("{id}@acmecorp.example"), name: name.into() }
    }

    /// Two channels (one with a hostile name), an edit, a deletion, an attachment.
    fn sample() -> Export {
        let leyla = user("leyla", "Leyla Əliyeva");
        let rauf = user("rauf", "Rauf \"R\" <script>");
        let ch = Channel { id: "c1".into(), name: "general & <ops>".into(), kind: ChannelKind::Public };
        let dm = Channel { id: "d1".into(), name: "Leyla, Rauf".into(), kind: ChannelKind::Direct };
        let file = FileRef { id: "f1".into(), name: "Hesabat Q3.pdf".into(), content_type: "application/pdf".into(), size: 9 };
        let base = 1_764_892_800_000; // 2025-12-05T00:00:00Z
        let post = |id: &str, at: i64, ch: &str, who: &User, text: &str, kind: PostKind| Post {
            id: id.into(),
            at,
            created_at: at,
            updated_at: None,
            channel_id: ch.into(),
            thread_root: None,
            author: who.clone(),
            by: None,
            app_name: None,
            text: text.into(),
            file: None,
            kind,
        };
        let mut p1 = post("m1", base + 1000, "c1", &leyla, "Salam <b>all</b> & \"team\" \u{1}\u{8}", PostKind::Message { edited: true });
        p1.updated_at = Some(base + 5000);
        let mut p2 = post("m2", base + 2000, "c1", &rauf, "see attached", PostKind::Message { edited: false });
        p2.file = Some(file);
        p2.thread_root = Some("m1".into());
        let mut prev = post("m1", base + 5000, "c1", &leyla, "Salam old ]]> text", PostKind::PreviousVersion);
        prev.created_at = base + 1000;
        prev.by = Some(leyla.clone());
        let mut del = post("m3", base + 90_000_000, "d1", &rauf, "oops", PostKind::Deleted);
        del.by = Some(rauf.clone());
        let mut members = HashMap::new();
        members.insert("c1".to_string(), vec![(leyla.clone(), 0), (rauf.clone(), base + 10)]);
        Export {
            id: "exp1".into(),
            workspace_id: "ws".into(),
            workspace_name: "Acmecorp".into(),
            from: base,
            to: base + 2 * 86_400_000,
            generated_at: base + 3 * 86_400_000,
            channels: vec![ch, dm],
            posts: vec![p1, p2, prev, del],
            members,
        }
    }

    fn collect(format: Format) -> (BTreeMap<String, Vec<u8>>, Stats) {
        let x = sample();
        let files = std::cell::RefCell::new(BTreeMap::new());
        let fetch = |f: &FileRef| (f.id == "f1").then(|| b"%PDF-1.7\n".to_vec());
        let stats = write_all(
            &x,
            format,
            &mut |f: &FileRef| fetch(f),
            &mut |f: &FileRef, path: &str| Ok(fetch(f).map(|data| files.borrow_mut().insert(path.to_string(), data)).is_some()),
            &mut |path: &str, data: &[u8]| {
                files.borrow_mut().insert(path.to_string(), data.to_vec());
                Ok(())
            },
        )
        .unwrap();
        (files.into_inner(), stats)
    }

    // ---- a tiny strict XML parser: enough to prove the document is well-formed
    // and to read it back (elements, attributes, text, entities; no DTDs)
    #[derive(Debug)]
    struct Node {
        name: String,
        attrs: Vec<(String, String)>,
        children: Vec<Node>,
        text: String,
    }

    impl Node {
        fn all<'a>(&'a self, name: &str) -> Vec<&'a Node> {
            self.children.iter().filter(|c| c.name == name).collect()
        }
        fn get(&self, name: &str) -> &str {
            self.children.iter().find(|c| c.name == name).map(|c| c.text.as_str()).unwrap_or_else(|| panic!("no <{name}>"))
        }
    }

    fn unescape(s: &str) -> String {
        let mut out = String::new();
        let mut rest = s;
        while let Some(i) = rest.find('&') {
            out.push_str(&rest[..i]);
            let end = rest[i..].find(';').expect("unterminated entity") + i;
            out.push_str(match &rest[i + 1..end] {
                "amp" => "&",
                "lt" => "<",
                "gt" => ">",
                "quot" => "\"",
                "apos" => "'",
                e => panic!("unknown entity {e}"),
            });
            rest = &rest[end + 1..];
        }
        assert!(!rest.contains('<'), "raw < in text");
        out.push_str(rest);
        out
    }

    fn parse_xml(doc: &str) -> Node {
        let body = doc.strip_prefix("<?xml version=\"1.0\" encoding=\"UTF-8\"?>").expect("xml declaration").trim();
        for c in body.chars() {
            let ok = matches!(c, '\t' | '\n' | '\r') || (c >= ' ' && c != '\u{FFFE}' && c != '\u{FFFF}');
            assert!(ok, "character not allowed in XML 1.0: {:?}", c);
        }
        let mut stack: Vec<Node> = vec![Node { name: String::new(), attrs: vec![], children: vec![], text: String::new() }];
        let mut rest = body;
        while !rest.is_empty() {
            if let Some(after) = rest.strip_prefix("</") {
                let end = after.find('>').unwrap();
                let name = &after[..end];
                let node = stack.pop().unwrap();
                assert_eq!(node.name, name, "mismatched close tag");
                stack.last_mut().unwrap().children.push(node);
                rest = &after[end + 1..];
            } else if let Some(after) = rest.strip_prefix('<') {
                let end = after.find('>').unwrap();
                let tag = &after[..end];
                let self_close = tag.ends_with('/');
                let tag = tag.trim_end_matches('/');
                let (name, mut attrs_src) = tag.split_once(' ').unwrap_or((tag, ""));
                assert!(!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == ':'));
                let mut attrs = vec![];
                loop {
                    attrs_src = attrs_src.trim_start();
                    if attrs_src.is_empty() {
                        break;
                    }
                    let (k, v) = attrs_src.split_once("=\"").expect("attribute");
                    let close = v.find('"').unwrap();
                    attrs.push((k.to_string(), unescape(&v[..close])));
                    attrs_src = &v[close + 1..];
                }
                let node = Node { name: name.into(), attrs, children: vec![], text: String::new() };
                if self_close {
                    stack.last_mut().unwrap().children.push(node);
                } else {
                    stack.push(node);
                }
                rest = &after[end + 1..];
            } else {
                let end = rest.find('<').unwrap_or(rest.len());
                stack.last_mut().unwrap().text.push_str(&unescape(&rest[..end]));
                rest = &rest[end..];
            }
        }
        assert_eq!(stack.len(), 1, "unclosed elements");
        let mut root = stack.pop().unwrap();
        assert_eq!(root.children.len(), 1, "one root element");
        root.children.pop().unwrap()
    }

    #[test]
    fn xml_escaping() {
        assert_eq!(xml_escape("a<b>&\"'"), "a&lt;b&gt;&amp;&quot;&apos;");
        assert_eq!(xml_escape("bell\u{7}tab\tok\u{FFFF}"), "belltab\tok");
        assert_eq!(xml_escape("Şəki ]]>"), "Şəki ]]&gt;");
    }

    #[test]
    fn actiance_is_well_formed_and_reads_back() {
        let (files, stats) = collect(Format::Actiance);
        let doc = String::from_utf8(files["actiance_export.xml"].clone()).unwrap();
        // a real XML parser accepts it too
        let real = roxmltree::Document::parse(&doc).expect("well-formed XML");
        assert_eq!(real.descendants().filter(|n| n.has_tag_name("Message")).count(), 4);
        let root = parse_xml(&doc);
        assert_eq!(root.name, "FileDump");
        let convs = root.all("Conversation");
        assert_eq!(convs.len(), 2);
        let general = convs.iter().find(|c| c.get("RoomID").ends_with(" - c1")).unwrap();
        assert_eq!(general.get("RoomID"), "public - general & <ops> - c1");
        assert_eq!(general.attrs[0], ("Perspective".to_string(), "#general & <ops>".to_string()));
        assert_eq!(general.get("StartTimeUTC"), "1764892801");
        let msgs = general.all("Message");
        assert_eq!(msgs.len(), 3);
        // control characters dropped, markup preserved as text
        assert_eq!(msgs[0].get("Content"), "Salam <b>all</b> & \"team\" ");
        assert_eq!(msgs[0].get("LoginName"), "leyla@acmecorp.example");
        assert_eq!(msgs[0].get("UpdatedType"), "EditedNewMsg");
        assert_eq!(msgs[1].get("PreviewsPost"), "m1");
        assert_eq!(msgs[2].get("UpdatedType"), "EditedOriginalMsg");
        assert_eq!(msgs[2].get("Content"), "Salam old ]]> text");
        assert_eq!(general.all("ParticipantEntered").len(), 2);
        assert_eq!(general.all("ParticipantLeft").len(), 2);
        let ft = general.all("FileTransferEnded");
        assert_eq!(ft[0].get("FileName"), "files/f1/Hesabat Q3.pdf");
        assert_eq!(ft[0].get("Status"), "Completed");
        let dm = convs.iter().find(|c| c.get("RoomID").ends_with(" - d1")).unwrap();
        assert_eq!(dm.all("Message")[0].get("UpdatedType"), "Deleted");
        // attachment bundled, manifest written
        assert_eq!(files["files/f1/Hesabat Q3.pdf"], b"%PDF-1.7\n");
        assert_eq!((stats.messages, stats.files, stats.missing_files), (4, 1, 0));
        let manifest: serde_json::Value = serde_json::from_slice(&files["manifest.json"]).unwrap();
        assert_eq!(manifest["format"], "actiance");
    }

    /// Split a MIME entity into (headers, body), unfolding header lines.
    fn split_entity(s: &str) -> (Vec<(String, String)>, String) {
        let (head, body) = s.split_once("\r\n\r\n").expect("blank line after headers");
        let mut headers: Vec<(String, String)> = vec![];
        for line in head.split("\r\n") {
            assert!(line.len() <= 998, "header line too long");
            assert!(line.is_ascii(), "8-bit header: {line}");
            if line.starts_with(' ') || line.starts_with('\t') {
                headers.last_mut().unwrap().1.push_str(line);
            } else {
                let (k, v) = line.split_once(':').expect("header name");
                headers.push((k.to_string(), v.trim().to_string()));
            }
        }
        (headers, body.to_string())
    }

    fn header<'a>(h: &'a [(String, String)], k: &str) -> &'a str {
        h.iter().find(|(n, _)| n.eq_ignore_ascii_case(k)).map(|(_, v)| v.as_str()).unwrap_or_else(|| panic!("no {k}"))
    }

    fn boundary_of(ct: &str) -> String {
        ct.split("boundary=\"").nth(1).unwrap().trim_end_matches('"').to_string()
    }

    fn parts(body: &str, boundary: &str) -> Vec<String> {
        let delim = format!("--{boundary}");
        let end = format!("--{boundary}--");
        assert!(body.contains(&end), "closing boundary");
        let inner = body.split(&end).next().unwrap();
        inner.split(&delim).skip(1).map(|p| p.trim_start_matches("\r\n").to_string()).collect()
    }

    fn decode_words(v: &str) -> String {
        v.split_whitespace()
            .map(|w| {
                let b = w.strip_prefix("=?UTF-8?B?").and_then(|w| w.strip_suffix("?=")).unwrap_or_else(|| panic!("not an encoded word: {w}"));
                String::from_utf8(BASE64.decode(b.as_bytes()).unwrap()).unwrap()
            })
            .collect()
    }

    #[test]
    fn header_encoding() {
        assert_eq!(header_text("plain ascii"), "plain ascii");
        let enc = header_text("Hesabat: Şəhər filialı — çox uzun başlıq, bir neçə söz olan mövzu sətri");
        for w in enc.split("\r\n ") {
            assert!(w.len() <= 75 && w.starts_with("=?UTF-8?B?") && w.ends_with("?="));
        }
        assert_eq!(decode_words(&enc), "Hesabat: Şəhər filialı — çox uzun başlıq, bir neçə söz olan mövzu sətri");
        // header injection: CR/LF are stripped
        assert_eq!(header_text("x\r\nBcc: evil@x"), "xBcc: evil@x");
        assert_eq!(mailbox(&user("rauf", "Rauf \"R\"")), "\"Rauf \\\"R\\\"\" <rauf@acmecorp.example>");
        assert!(mailbox(&user("leyla", "Leyla Əliyeva")).starts_with("=?UTF-8?B?"));
        assert_eq!(rfc5322_date(1_764_892_801_000), "Fri, 05 Dec 2025 00:00:01 +0000");
    }

    #[test]
    fn globalrelay_eml_structure() {
        let (files, stats) = collect(Format::GlobalRelay);
        let names: Vec<&String> = files.keys().collect();
        assert!(names.contains(&&"globalrelay/2025-12-05/general & _ops_-c1.eml".to_string()), "{names:?}");
        assert!(names.contains(&&"globalrelay/2025-12-06/Leyla, Rauf-d1.eml".to_string()), "{names:?}");
        let eml = String::from_utf8(files["globalrelay/2025-12-05/general & _ops_-c1.eml"].clone()).unwrap();
        assert!(eml.is_ascii(), "7-bit message");
        assert!(!eml.replace("\r\n", "").contains('\n'), "bare LF");
        let (h, body) = split_entity(&eml);
        assert_eq!(header(&h, "X-GlobalRelay-MsgType"), "Chat");
        assert_eq!(header(&h, "MIME-Version"), "1.0");
        assert_eq!(header(&h, "X-OpenPing-ChannelType"), "public");
        assert_eq!(header(&h, "Date"), "Fri, 05 Dec 2025 00:00:01 +0000");
        assert!(header(&h, "To").contains("rauf@acmecorp.example") && header(&h, "To").contains("leyla@acmecorp.example"));
        assert_eq!(header(&h, "Subject"), "OpenPing Compliance Export: #general & <ops> (2025-12-05)");
        let mixed = parts(&body, &boundary_of(header(&h, "Content-Type")));
        assert_eq!(mixed.len(), 2, "alternatives + one attachment");
        let (ah, abody) = split_entity(&mixed[0]);
        let alts = parts(&abody, &boundary_of(header(&ah, "Content-Type")));
        assert_eq!(alts.len(), 2);
        let decode = |p: &str| {
            let (_, b) = split_entity(p);
            String::from_utf8(BASE64.decode(b.replace("\r\n", "").as_bytes()).unwrap()).unwrap()
        };
        let text = decode(&alts[0]);
        assert!(text.contains("Salam <b>all</b>") && text.contains("(edited)") && text.contains("[previous version, replaced]"));
        let html = decode(&alts[1]);
        assert!(html.contains("Salam &lt;b&gt;all&lt;/b&gt;") && !html.contains("<script>"));
        let (fh, fbody) = split_entity(&mixed[1]);
        assert!(header(&fh, "Content-Disposition").contains("filename*=UTF-8''Hesabat%20Q3.pdf"));
        assert_eq!(BASE64.decode(fbody.replace("\r\n", "").as_bytes()).unwrap(), b"%PDF-1.7\n");
        assert_eq!((stats.messages, stats.files), (4, 1));
    }

    #[test]
    fn csv_rows() {
        let (files, stats) = collect(Format::Csv);
        let csv = String::from_utf8(files["posts.csv"].clone()).unwrap();
        let lines: Vec<&str> = csv.trim_end().split("\r\n").collect();
        assert_eq!(lines[0].trim_start_matches('\u{feff}'), CSV_HEADER);
        assert_eq!(lines.len(), 5);
        assert!(lines[1].contains("\"Salam <b>all</b> & \"\"team\"\" \u{1}\u{8}\"") && lines[1].contains("\"true\",\"false\""));
        assert!(lines[2].contains("\"Hesabat Q3.pdf\""));
        assert!(lines[3].starts_with("\"m1\",") && lines[3].contains("\"previous_version\""));
        assert!(lines[4].contains("\"deleted\"") && lines[4].contains("\"direct\""));
        assert!(files.contains_key("files/f1/Hesabat Q3.pdf"));
        assert_eq!(stats.messages, 4);
    }

    #[test]
    fn names_are_safe_paths() {
        assert_eq!(safe_name("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(safe_name("..\\x"), "_x");
        assert_eq!(safe_name(""), "file");
        assert_eq!(Format::parse("Global-Relay"), Some(Format::GlobalRelay));
        assert_eq!(Format::parse("pdf"), None);
    }
}
