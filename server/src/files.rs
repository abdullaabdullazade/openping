//! Attachments stored on local disk (swap for MinIO + ClamAV in production).
//!
//! Only an allow-list of document, image and audio/video types is accepted, and the file's
//! bytes must match its extension (magic bytes) - the client's Content-Type is
//! never trusted. Executables, scripts, HTML/SVG and unknown types are refused.

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::json;

use crate::{
    auth::{audit, AuthUser},
    error::{ApiError, ApiResult},
    util::{new_id, now_ms},
    AppState,
};

pub const MAX_UPLOAD_BYTES: usize = 25 * 1024 * 1024;

/// Image type from magic bytes.
fn sniff_image(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("image/png")
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if b.starts_with(b"GIF8") {
        Some("image/gif")
    } else if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// Audio/video (voice + video clips): container from magic bytes; the
/// extension only picks audio vs video for formats that hold either.
fn sniff_media(name: &str, b: &[u8]) -> Option<&'static str> {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    let audio_ext = matches!(ext.as_str(), "weba" | "m4a" | "oga" | "ogg" | "opus" | "mp3" | "wav");
    if b.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return Some(if audio_ext { "audio/webm" } else { "video/webm" });
    }
    if b.len() > 12 && &b[4..8] == b"ftyp" {
        return Some(if audio_ext { "audio/mp4" } else { "video/mp4" });
    }
    if b.starts_with(b"OggS") {
        return Some("audio/ogg");
    }
    if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WAVE" {
        return Some("audio/wav");
    }
    if ext == "mp3" && (b.starts_with(b"ID3") || (b.len() > 1 && b[0] == 0xFF && (b[1] & 0xE0) == 0xE0)) {
        return Some("audio/mpeg");
    }
    None
}

const ZIP: &[u8] = &[b'P', b'K', 0x03, 0x04];
const OLE: &[u8] = &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];

fn is_text(b: &[u8]) -> bool {
    !b.contains(&0) && std::str::from_utf8(b).is_ok()
}

/// Content type for an allowed upload, or None if the bytes don't match the extension.
pub(crate) fn classify(name: &str, b: &[u8]) -> Option<&'static str> {
    classify_with(name, b, is_text(b))
}

/// `classify` from the first bytes of a file (`b`) and whether the whole
/// file is text (UTF-8 without NUL bytes), for files streamed to disk.
pub(crate) fn classify_with(name: &str, b: &[u8], is_text: bool) -> Option<&'static str> {
    if let Some(img) = sniff_image(b) {
        return Some(img); // images are fine whatever they're called
    }
    if let Some(media) = sniff_media(name, b) {
        return Some(media);
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    let ct = match ext.as_str() {
        "pdf" if b.starts_with(b"%PDF-") => "application/pdf",
        "docx" if b.starts_with(ZIP) => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" if b.starts_with(ZIP) => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" if b.starts_with(ZIP) => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "odt" if b.starts_with(ZIP) => "application/vnd.oasis.opendocument.text",
        "ods" if b.starts_with(ZIP) => "application/vnd.oasis.opendocument.spreadsheet",
        "odp" if b.starts_with(ZIP) => "application/vnd.oasis.opendocument.presentation",
        "zip" if b.starts_with(ZIP) => "application/zip",
        "doc" if b.starts_with(OLE) => "application/msword",
        "xls" if b.starts_with(OLE) => "application/vnd.ms-excel",
        "ppt" if b.starts_with(OLE) => "application/vnd.ms-powerpoint",
        "rtf" if b.starts_with(b"{\\rtf") => "application/rtf",
        "csv" if is_text => "text/csv",
        "txt" | "log" | "md" if is_text => "text/plain",
        "json" if is_text => "application/json",
        _ => return None,
    };
    Some(ct)
}

/// Keep a readable file name but nothing that could act as a path or header trick.
pub(crate) fn clean_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let s: String = base.chars().filter(|c| !c.is_control() && !matches!(c, '"' | '<' | '>' | '|' | ':' | '*' | '?')).collect();
    let s = s.trim().trim_start_matches('.').to_string();
    let s: String = s.chars().rev().take(200).collect::<Vec<_>>().into_iter().rev().collect();
    if s.is_empty() { "file".into() } else { s }
}

/// RFC 5987 encoding for Content-Disposition filename*.
pub(crate) fn pct(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

#[derive(Deserialize)]
pub struct UploadQuery {
    name: Option<String>,
}

/// Upload limit: UPLOAD_MAX_MB (default 25). Federated attachments keep
/// MAX_UPLOAD_BYTES. clamd's StreamMaxLength must be at least this.
pub fn max_upload_bytes() -> u64 {
    static M: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    *M.get_or_init(|| {
        std::env::var("UPLOAD_MAX_MB").ok().and_then(|v| v.trim().parse::<u64>().ok()).filter(|m| *m > 0).map(|m| m * 1024 * 1024).unwrap_or(MAX_UPLOAD_BYTES as u64)
    })
}

/// Bytes kept for type sniffing (magic bytes are in the first few).
const HEAD_BYTES: usize = 4096;

/// UTF-8 + no-NUL check fed chunk by chunk (text types are checked whole,
/// without holding the file).
struct TextCheck {
    ok: bool,
    /// an incomplete UTF-8 sequence at the end of the last chunk
    carry: Vec<u8>,
}

impl TextCheck {
    fn new() -> Self {
        TextCheck { ok: true, carry: Vec::new() }
    }
    fn feed(&mut self, chunk: &[u8]) {
        if !self.ok {
            return;
        }
        if chunk.contains(&0) {
            self.ok = false;
            return;
        }
        // a character split across chunks: prepend its first bytes (rare copy)
        let joined;
        let buf: &[u8] = if self.carry.is_empty() {
            chunk
        } else {
            let mut j = std::mem::take(&mut self.carry);
            j.extend_from_slice(chunk);
            joined = j;
            &joined
        };
        match std::str::from_utf8(buf) {
            Ok(_) => {}
            Err(e) if e.error_len().is_none() => self.carry = buf[e.valid_up_to()..].to_vec(),
            Err(_) => self.ok = false,
        }
    }
    fn finish(&self) -> bool {
        self.ok && self.carry.is_empty()
    }
}

/// A received upload on disk, deleted when dropped unless it was moved away.
pub(crate) struct TempUpload(pub(crate) std::path::PathBuf);

impl Drop for TempUpload {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn too_large(max: u64) -> Response {
    let body = json!({ "error": format!("File too large (max {} MB)", max / (1024 * 1024)) });
    (StatusCode::PAYLOAD_TOO_LARGE, Json(body)).into_response()
}

/// Uploads up to this size stay in memory; bigger ones spill to a temporary
/// file (so memory per upload is bounded whatever the file size).
const IN_MEMORY_MAX: usize = 2 * 1024 * 1024;

/// A received upload: small ones in memory, big ones on disk.
enum Received {
    Memory(Vec<u8>),
    Disk(TempUpload, tokio::io::BufWriter<tokio::fs::File>),
}

impl Received {
    async fn write(&mut self, dir: &std::path::Path, chunk: &[u8]) -> std::io::Result<()> {
        use tokio::io::AsyncWriteExt;
        if let Received::Memory(buf) = self {
            if buf.len() + chunk.len() <= IN_MEMORY_MAX {
                buf.extend_from_slice(chunk);
                return Ok(());
            }
            // spill: the bytes so far go to a new temporary file
            let tmp = TempUpload(dir.join(format!("up-{}", new_id())));
            let file = match tokio::fs::File::create(&tmp.0).await {
                Ok(f) => f,
                Err(_) => {
                    // the folder can vanish under us (cleanup, a remount): try once more
                    tokio::fs::create_dir_all(dir).await?;
                    tokio::fs::File::create(&tmp.0).await?
                }
            };
            let mut out = tokio::io::BufWriter::with_capacity(256 * 1024, file);
            out.write_all(buf).await?;
            *self = Received::Disk(tmp, out);
        }
        match self {
            Received::Disk(_, out) => out.write_all(chunk).await,
            Received::Memory(_) => unreachable!(),
        }
    }
}

/// Upload: the body is streamed in (size limit, SHA-256, type sniffing and
/// the text check on the way), kept in memory up to IN_MEMORY_MAX and
/// otherwise in a temporary file in the private incoming folder, scanned by
/// ClamAV, then streamed into storage. Nothing is stored or recorded unless
/// every check passes; the temporary file is always removed.
pub async fn upload(
    State(st): State<AppState>,
    AuthUser(uid): AuthUser,
    Query(qs): Query<UploadQuery>,
    req_headers: HeaderMap,
    body: Body,
) -> ApiResult<Response> {
    use futures::StreamExt;
    use sha2::{Digest, Sha256};
    use tokio::io::AsyncWriteExt;

    let max = max_upload_bytes();
    let declared = req_headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok());
    if declared.is_some_and(|n| n > max) {
        return Ok(too_large(max));
    }
    let name = clean_name(qs.name.as_deref().unwrap_or("image"));
    let dir = st.cfg.storage.incoming_dir();
    let mut received = Received::Memory(Vec::with_capacity(declared.unwrap_or(0).min(IN_MEMORY_MAX as u64) as usize));
    let mut hash = Sha256::new();
    let mut head: Vec<u8> = Vec::with_capacity(HEAD_BYTES);
    let mut text = TextCheck::new();
    let mut size: u64 = 0;
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        // a client that goes away mid-upload: nothing is kept
        let chunk = chunk.map_err(|e| ApiError::BadRequest(format!("Upload interrupted: {e}")))?;
        size += chunk.len() as u64;
        if size > max {
            return Ok(too_large(max));
        }
        if head.len() < HEAD_BYTES {
            let take = (HEAD_BYTES - head.len()).min(chunk.len());
            head.extend_from_slice(&chunk[..take]);
        }
        text.feed(&chunk);
        hash.update(&chunk);
        received.write(&dir, &chunk).await.map_err(|e| ApiError::Internal(e.into()))?;
    }
    if let Received::Disk(_, out) = &mut received {
        out.flush().await.map_err(|e| ApiError::Internal(e.into()))?;
    }
    if size == 0 {
        return Err(ApiError::BadRequest("Empty file".into()));
    }
    let sha256: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    let Some(ct) = classify_with(&name, &head, text.finish()) else {
        return Err(ApiError::BadRequest(
            "This file type isn't allowed. Allowed: images, audio/video clips, PDF, Word, Excel, PowerPoint, OpenDocument, CSV, TXT, ZIP".into(),
        ));
    };
    let (memory, disk) = match received {
        Received::Memory(b) => (Some(b), None),
        Received::Disk(tmp, out) => {
            drop(out);
            (None, Some(tmp))
        }
    };
    // antivirus before the file is stored (a big one only sat in the private incoming folder)
    if let Some(av) = &st.cfg.av {
        let src = match (&memory, &disk) {
            (Some(b), _) => crate::av::Source::Bytes(b),
            (None, Some(tmp)) => crate::av::Source::File(&tmp.0, size),
            (None, None) => unreachable!(),
        };
        match av.scan(src).await {
            Ok(crate::av::Verdict::Clean) => {}
            Ok(crate::av::Verdict::Infected(sig)) => {
                audit(&st.db, Some(&uid), "files.blocked", json!({ "name": name, "signature": sig, "size": size, "sha256": sha256 })).await;
                return Err(ApiError::BadRequest(format!("This file was blocked: a virus was found ({sig})")));
            }
            Err(e) => {
                tracing::error!("antivirus scan failed: {e:#}");
                if av.required {
                    if crate::av::is_size_limit(&e) {
                        return Err(ApiError::BadRequest("This file is too large to be checked for viruses.".into()));
                    }
                    return Err(ApiError::BadRequest("Files can't be checked for viruses right now. Try again in a few minutes.".into()));
                }
            }
        }
    }
    let id = new_id();
    match (&memory, &disk) {
        (Some(b), _) => st.cfg.storage.put(&id, b).await,
        (None, Some(tmp)) => st.cfg.storage.put_file(&id, &tmp.0, Some(&sha256), true).await,
        (None, None) => unreachable!(),
    }
    .map_err(ApiError::Internal)?;
    drop(disk);
    sqlx::query("INSERT INTO files (id, created_at, user_id, content_type, size_bytes, name) VALUES ($1,$2,$3,$4,$5,$6)")
        .bind(&id)
        .bind(now_ms())
        .bind(&uid)
        .bind(ct)
        .bind(size as i64)
        .bind(&name)
        .execute(&st.db)
        .await?;
    audit(&st.db, Some(&uid), "files.upload", json!({ "fileId": id, "size": size, "type": ct, "name": name, "sha256": sha256 })).await;
    Ok(Json(json!({ "storageId": id })).into_response())
}

#[derive(Deserialize)]
pub struct DownloadQuery {
    /// a small version of a picture, this wide (thumbs.rs)
    w: Option<u32>,
}

pub async fn download(
    State(st): State<AppState>,
    AuthUser(uid): AuthUser,
    Path(id): Path<String>,
    Query(qs): Query<DownloadQuery>,
    req_headers: HeaderMap,
) -> ApiResult<Response> {
    if !valid_id(&id) {
        return Err(ApiError::NotFound("Not found".into()));
    }
    // Access: uploader; anyone sharing a workspace with someone using it as
    // their profile photo; members of a workspace using it as a custom emoji; or a member who can see a message that uses the file
    // (DM participants only; private channels: their members only).
    let row: Option<(String, String, i64)> = sqlx::query_as(
        r#"SELECT f.content_type, f.name, f.size_bytes FROM files f
           WHERE f.id = $1 AND (
             f.user_id = $2 OR EXISTS (
               SELECT 1 FROM users owner
               JOIN members a ON a.user_id = owner.id
               JOIN members b ON b.workspace_id = a.workspace_id AND b.user_id = $2
               WHERE owner.id = f.user_id AND owner.image = '/api/files/' || f.id
             ) OR EXISTS (
               -- a workspace's custom emoji: any member of that workspace
               SELECT 1 FROM custom_emoji ce
               JOIN members me ON me.workspace_id = ce.workspace_id AND me.user_id = $2
               WHERE ce.file_id = f.id
             ) OR EXISTS (
               SELECT 1 FROM messages m
               JOIN members me ON me.workspace_id = m.workspace_id AND me.user_id = $2
               LEFT JOIN messages root ON root.id = m.parent_message_id
               LEFT JOIN conversations c ON c.id = coalesce(m.conversation_id, root.conversation_id)
               LEFT JOIN channels ch ON ch.id = coalesce(m.channel_id, root.channel_id)
               WHERE m.image = f.id
                 AND (c.id IS NULL OR me.id IN (c.member_one_id, c.member_two_id))
                 AND (ch.id IS NULL OR NOT ch.is_private OR EXISTS (
                       SELECT 1 FROM channel_members x WHERE x.channel_id = ch.id AND x.member_id = me.id))))"#,
    )
    .bind(&id)
    .bind(&uid)
    .fetch_optional(&st.db)
    .await?;
    let Some((mut ct, name, size)) = row else {
        return Err(ApiError::NotFound("Not found".into()));
    };
    let small = match qs.w {
        Some(w) => crate::thumbs::small(&st.cfg.storage, &id, &ct, size, w).await,
        None => None,
    };
    if let Some((small_ct, _)) = &small {
        ct = small_ct.to_string();
    }
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, ct.parse().unwrap());
    h.insert(header::CACHE_CONTROL, "private, max-age=86400".parse().unwrap());
    h.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    h.insert(header::CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox".parse().unwrap());
    // images render inline; documents are always downloaded, never opened in the app's origin
    let name = if name.is_empty() { "file".to_string() } else { name };
    let ascii: String = name.chars().map(|c| if c.is_ascii_graphic() || c == ' ' { c } else { '_' }).collect();
    let disposition = format!(
        "{}; filename=\"{}\"; filename*=UTF-8''{}",
        if ct.starts_with("image/") || ct.starts_with("audio/") || ct.starts_with("video/") { "inline" } else { "attachment" },
        ascii.replace('"', ""),
        pct(&name)
    );
    if let Ok(v) = disposition.parse() {
        h.insert(header::CONTENT_DISPOSITION, v);
    }
    if let Some((_, bytes)) = small {
        return Ok((h, bytes).into_response());
    }
    // media players seek with Range requests (and need them to read a clip's
    // length): only the asked-for bytes are read (an S3 Range GET / a seek)
    let range = req_headers.get(header::RANGE).and_then(|v| v.to_str().ok()).and_then(crate::storage::RangeSpec::parse);
    let obj = st.cfg.storage.open(&id, range).await.map_err(ApiError::Internal)?.ok_or_else(|| ApiError::NotFound("Not found".into()))?;
    h.insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
    h.insert(header::CONTENT_LENGTH, obj.len().into());
    let status = match obj.range {
        Some((start, end)) => {
            if let Ok(v) = format!("bytes {start}-{end}/{}", obj.total).parse() {
                h.insert(header::CONTENT_RANGE, v);
            }
            StatusCode::PARTIAL_CONTENT
        }
        None => StatusCode::OK,
    };
    Ok((status, h, Body::from_stream(obj.body)).into_response())
}

/// Single "bytes=a-b" / "bytes=a-" / "bytes=-n" range → inclusive (start, end).
#[cfg(test)]
fn parse_range(v: &str, len: u64) -> Option<(u64, u64)> {
    crate::storage::RangeSpec::parse(v)?.resolve(len)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allow_list() {
        assert_eq!(classify("a.pdf", b"%PDF-1.7 ..."), Some("application/pdf"));
        assert_eq!(classify("x.png", &[0x89, b'P', b'N', b'G', 0, 0]), Some("image/png"));
        assert!(classify("report.xlsx", &[b'P', b'K', 3, 4, 0]).is_some());
        assert_eq!(classify("data.csv", b"a,b\n1,2\n"), Some("text/csv"));
        // wrong bytes for the extension, executables, html: refused
        assert_eq!(classify("fake.pdf", b"MZ\x90\x00"), None);
        assert_eq!(classify("setup.exe", b"MZ\x90\x00"), None);
        assert_eq!(classify("page.html", b"<script>alert(1)</script>"), None);
        assert_eq!(classify("img.svg", b"<svg onload=alert(1)>"), None);
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 10), Some((0, 9)));
        assert_eq!(parse_range("bytes=2-4", 10), Some((2, 4)));
        assert_eq!(parse_range("bytes=-3", 10), Some((7, 9)));
        assert_eq!(parse_range("bytes=5-100", 10), Some((5, 9)));
        assert_eq!(parse_range("bytes=10-", 10), None);
        assert_eq!(parse_range("bytes=0-1,3-4", 10), None);
    }

    #[tokio::test]
    async fn small_uploads_stay_in_memory_big_ones_spill() {
        use tokio::io::AsyncWriteExt;
        let dir = std::env::temp_dir().join(format!("os-spill-{}", new_id()));
        let mut r = Received::Memory(Vec::new());
        r.write(&dir, &[1u8; 1000]).await.unwrap();
        assert!(matches!(&r, Received::Memory(b) if b.len() == 1000));
        assert!(!dir.exists(), "nothing on disk for a small upload");
        let chunk = vec![7u8; 64 * 1024];
        let mut want = vec![1u8; 1000];
        while want.len() <= IN_MEMORY_MAX {
            r.write(&dir, &chunk).await.unwrap();
            want.extend_from_slice(&chunk);
        }
        let path = match &mut r {
            Received::Disk(tmp, out) => {
                out.flush().await.unwrap();
                tmp.0.clone()
            }
            Received::Memory(_) => panic!("should have spilled"),
        };
        assert_eq!(tokio::fs::read(&path).await.unwrap(), want);
        drop(r);
        assert!(!path.exists(), "temp file removed on drop");
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[test]
    fn streamed_text_check() {
        let check = |chunks: &[&[u8]]| {
            let mut t = TextCheck::new();
            for c in chunks {
                t.feed(c);
            }
            t.finish()
        };
        let s = "Şəkil – hesabat €\n".as_bytes();
        // every split point, including inside multi-byte characters
        for i in 0..=s.len() {
            for j in i..=s.len() {
                assert!(check(&[&s[..i], &s[i..j], &s[j..]]), "split {i}/{j}");
            }
        }
        assert!(!check(&[b"abc", &[0xC5]]), "ends inside a character");
        assert!(!check(&[b"ab\0c"]), "NUL byte");
        assert!(!check(&[&[0xC5], b"A"]), "broken sequence across chunks");
        assert!(!check(&[&[0xFF, b'a']]), "invalid byte");
        // classify_with agrees with classify on whole files
        assert_eq!(classify_with("a.csv", b"a,b", true), classify("a.csv", b"a,b"));
        assert_eq!(classify_with("a.txt", b"MZ", false), None);
    }

    #[test]
    fn media_clips() {
        let ebml = [0x1A, 0x45, 0xDF, 0xA3, 0x9F];
        assert_eq!(classify("Audio clip.weba", &ebml), Some("audio/webm"));
        assert_eq!(classify("Video clip.webm", &ebml), Some("video/webm"));
        assert_eq!(classify("v.mp4", b"\0\0\0\x18ftypmp42...."), Some("video/mp4"));
        assert_eq!(classify("a.m4a", b"\0\0\0\x18ftypM4A ...."), Some("audio/mp4"));
        assert_eq!(classify("a.ogg", b"OggS\0\x02"), Some("audio/ogg"));
        assert_eq!(classify("song.mp3", b"ID3\x04\0"), Some("audio/mpeg"));
        // a "webm" that isn't one is refused
        assert_eq!(classify("x.webm", b"<html>"), None);
    }

    #[test]
    fn names() {
        assert_eq!(clean_name("../../etc/passwd"), "passwd");
        assert_eq!(clean_name("C:\\x\\Hesabat \"Q3\".pdf"), "Hesabat Q3.pdf");
        assert_eq!(clean_name(""), "file");
        assert_eq!(pct("Şəkil 1.pdf"), "%C5%9E%C9%99kil%201.pdf");
    }
}
