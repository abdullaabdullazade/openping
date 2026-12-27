//! Where uploaded files live: the local upload folder, or an S3-compatible
//! object store (MinIO / RustFS / Ceph on-prem) when S3_ENDPOINT is set.
//!
//! Env: S3_ENDPOINT (e.g. http://minio:9000), S3_BUCKET, S3_ACCESS_KEY,
//! S3_SECRET_KEY, S3_REGION (default us-east-1), S3_PART_SIZE_MB (multipart
//! part size, default 64; bigger files are sent as a multipart upload).
//! Requests are signed with AWS Signature V4, path-style (what MinIO expects),
//! always with the real SHA-256 of the payload (never UNSIGNED-PAYLOAD), so
//! the store rejects anything that was changed in transit. Files written
//! before the switch are still read from the local folder.
//!
//! Large files never sit in memory: reads are streamed (`open`, with a byte
//! range passed straight through as an S3 Range GET or a seek on disk) and
//! writes go from a file on disk (`put_file`) in 64 KiB chunks.

use std::{
    io::SeekFrom,
    path::{Path, PathBuf},
    pin::Pin,
};

use axum::body::Bytes;
use futures::{Stream, StreamExt, TryStreamExt};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

#[derive(Clone, Debug)]
pub struct S3 {
    endpoint: reqwest::Url,
    bucket: String,
    region: String,
    access_key: String,
    secret_key: String,
    part_size: u64,
}

#[derive(Clone, Debug)]
pub struct Storage {
    local: PathBuf,
    s3: Option<S3>,
}

/// A body streamed in chunks.
pub type ByteStream = Pin<Box<dyn Stream<Item = std::io::Result<Bytes>> + Send>>;

/// An open stored file: its full length and the bytes asked for.
pub struct Object {
    /// size of the whole file
    pub total: u64,
    /// inclusive byte range being returned; None = the whole file
    pub range: Option<(u64, u64)>,
    pub body: ByteStream,
}

impl Object {
    /// Number of bytes `body` yields.
    pub fn len(&self) -> u64 {
        match self.range {
            Some((a, b)) => b - a + 1,
            None => self.total,
        }
    }
}

/// One HTTP byte range ("bytes=a-b", "bytes=a-", "bytes=-n"). Only single
/// ranges are supported; anything else is served as the whole file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RangeSpec {
    From(u64),
    FromTo(u64, u64),
    Suffix(u64),
}

impl RangeSpec {
    pub fn parse(v: &str) -> Option<Self> {
        let spec = v.trim().strip_prefix("bytes=")?;
        if spec.contains(',') {
            return None;
        }
        let (a, b) = spec.split_once('-')?;
        let num = |s: &str| -> Option<u64> { (!s.is_empty() && s.bytes().all(|c| c.is_ascii_digit())).then(|| s.parse().ok()).flatten() };
        match (a.is_empty(), b.is_empty()) {
            (true, false) => Some(RangeSpec::Suffix(num(b)?)),
            (false, true) => Some(RangeSpec::From(num(a)?)),
            (false, false) => {
                let (a, b) = (num(a)?, num(b)?);
                (a <= b).then_some(RangeSpec::FromTo(a, b))
            }
            (true, true) => None,
        }
    }

    /// Inclusive (start, end) within a file of `len` bytes; None = not satisfiable.
    pub fn resolve(self, len: u64) -> Option<(u64, u64)> {
        if len == 0 {
            return None;
        }
        let (start, end) = match self {
            RangeSpec::Suffix(n) => (len.saturating_sub(n), len - 1),
            RangeSpec::From(a) => (a, len - 1),
            RangeSpec::FromTo(a, b) => (a, b.min(len - 1)),
        };
        (start <= end && start < len).then_some((start, end))
    }

    /// Canonical header value (never the client's raw text).
    fn header(self) -> String {
        match self {
            RangeSpec::From(a) => format!("bytes={a}-"),
            RangeSpec::FromTo(a, b) => format!("bytes={a}-{b}"),
            RangeSpec::Suffix(n) => format!("bytes=-{n}"),
        }
    }
}

/// "bytes a-b/total" → (a, b, total)
fn parse_content_range(v: &str) -> Option<(u64, u64, u64)> {
    let rest = v.trim().strip_prefix("bytes ")?;
    let (range, total) = rest.split_once('/')?;
    let (a, b) = range.split_once('-')?;
    let (a, b, total) = (a.parse().ok()?, b.parse().ok()?, total.parse().ok()?);
    (a <= b && b < total).then_some((a, b, total))
}

const CHUNK: usize = 64 * 1024;

/// Stream `len` bytes of `file` from where it is now.
fn file_stream(file: tokio::fs::File, len: u64) -> ByteStream {
    Box::pin(tokio_util::io::ReaderStream::with_capacity(file.take(len), CHUNK))
}

/// SHA-256 of `len` bytes of a file from `offset`, read in chunks.
async fn hash_file_range(path: &Path, offset: u64, len: u64) -> anyhow::Result<String> {
    let mut f = tokio::fs::File::open(path).await?;
    f.seek(SeekFrom::Start(offset)).await?;
    let mut f = f.take(len);
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut n_total = 0u64;
    loop {
        let n = f.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        n_total += n as u64;
        h.update(&buf[..n]);
    }
    anyhow::ensure!(n_total == len, "{} changed while it was being stored", path.display());
    Ok(hex(&h.finalize()))
}

impl Storage {
    pub fn from_env(local: PathBuf) -> anyhow::Result<Self> {
        let get = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        let s3 = match get("S3_ENDPOINT") {
            None => None,
            Some(ep) => Some(S3 {
                endpoint: reqwest::Url::parse(ep.trim_end_matches('/'))?,
                bucket: get("S3_BUCKET").unwrap_or_else(|| "openping".into()),
                region: get("S3_REGION").unwrap_or_else(|| "us-east-1".into()),
                access_key: get("S3_ACCESS_KEY").ok_or_else(|| anyhow::anyhow!("S3_ACCESS_KEY missing"))?,
                secret_key: get("S3_SECRET_KEY").ok_or_else(|| anyhow::anyhow!("S3_SECRET_KEY missing"))?,
                // S3 parts: at least 5 MiB (except the last), at most 10 000 of them
                part_size: get("S3_PART_SIZE_MB").and_then(|v| v.parse::<u64>().ok()).unwrap_or(64).clamp(5, 4096) * 1024 * 1024,
            }),
        };
        Ok(Storage { local, s3 })
    }

    pub fn describe(&self) -> String {
        match &self.s3 {
            Some(s) => format!("object storage {} bucket {}", s.endpoint, s.bucket),
            None => format!("local folder {}", self.local.display()),
        }
    }

    /// Folder for files on their way in (uploads being received). Inside the
    /// upload folder so a finished upload is moved, not copied, into place;
    /// its name can never be a file id, so nothing in it is ever served.
    pub fn incoming_dir(&self) -> PathBuf {
        self.local.join(".incoming")
    }

    /// Create the bucket if it isn't there yet.
    pub async fn init(&self) -> anyhow::Result<()> {
        std::fs::create_dir_all(&self.local)?;
        std::fs::create_dir_all(self.incoming_dir())?;
        // leftovers of uploads a crash interrupted (the folder can be shared by
        // several nodes, so only what is clearly abandoned)
        if let Ok(rd) = std::fs::read_dir(self.incoming_dir()) {
            let day = std::time::Duration::from_secs(24 * 3600);
            for e in rd.flatten() {
                let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > day);
                if old {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
        if let Some(s) = &self.s3 {
            let head = s.send(reqwest::Method::HEAD, "", Vec::new()).await?;
            if head.status() == reqwest::StatusCode::NOT_FOUND {
                let r = s.send(reqwest::Method::PUT, "", Vec::new()).await?;
                anyhow::ensure!(r.status().is_success(), "create bucket: {}", r.status());
                tracing::info!("created bucket {}", s.bucket);
            } else {
                anyhow::ensure!(head.status().is_success(), "bucket {}: {}", s.bucket, head.status());
            }
        }
        Ok(())
    }

    /// Store a small in-memory file.
    pub async fn put(&self, id: &str, data: &[u8]) -> anyhow::Result<()> {
        match &self.s3 {
            Some(s) => {
                let r = s.send(reqwest::Method::PUT, id, data.to_vec()).await?;
                anyhow::ensure!(r.status().is_success(), "store {id}: {}", r.status());
                Ok(())
            }
            None => {
                let part = self.local.join(format!(".{id}.part"));
                tokio::fs::write(&part, data).await?;
                Ok(tokio::fs::rename(&part, self.local.join(id)).await?)
            }
        }
    }

    /// Store the file at `path` under `id`, streaming it (never whole in
    /// memory). `sha256` is the file's hex digest if the caller already has
    /// it. With `consume` the source file is moved (local folder) or deleted
    /// after a successful upload.
    pub async fn put_file(&self, id: &str, path: &Path, sha256: Option<&str>, consume: bool) -> anyhow::Result<()> {
        match &self.s3 {
            Some(s) => {
                s.put_file(id, path, sha256).await?;
                if consume {
                    let _ = tokio::fs::remove_file(path).await;
                }
                Ok(())
            }
            None => {
                let dest = self.local.join(id);
                if consume && tokio::fs::rename(path, &dest).await.is_ok() {
                    return Ok(());
                }
                // another drive / keep the source: copy, then move into place atomically
                let part = self.local.join(format!(".{id}.part"));
                if let Err(e) = tokio::fs::copy(path, &part).await {
                    let _ = tokio::fs::remove_file(&part).await;
                    return Err(e.into());
                }
                tokio::fs::rename(&part, &dest).await?;
                if consume {
                    let _ = tokio::fs::remove_file(path).await;
                }
                Ok(())
            }
        }
    }

    /// Open a stored file for streaming, optionally just a byte range. None
    /// when the file doesn't exist. A range that can't be satisfied is
    /// ignored (the whole file is returned).
    pub async fn open(&self, id: &str, range: Option<RangeSpec>) -> anyhow::Result<Option<Object>> {
        if let Some(s) = &self.s3 {
            if let Some(o) = s.open(id, range).await? {
                return Ok(Some(o));
            }
        }
        // local folder (also: files uploaded before object storage was turned on)
        let mut file = match tokio::fs::File::open(self.local.join(id)).await {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let total = file.metadata().await?.len();
        let range = range.and_then(|r| r.resolve(total));
        let len = match range {
            Some((a, b)) => {
                file.seek(SeekFrom::Start(a)).await?;
                b - a + 1
            }
            None => total,
        };
        Ok(Some(Object { total, range, body: file_stream(file, len) }))
    }

    /// Whole file in memory. Only for files known to be small; prefer `open`.
    pub async fn get(&self, id: &str) -> anyhow::Result<Option<Vec<u8>>> {
        let Some(o) = self.open(id, None).await? else { return Ok(None) };
        let mut out = Vec::with_capacity(o.total.min(64 * 1024 * 1024) as usize);
        let mut body = o.body;
        while let Some(chunk) = body.next().await {
            out.extend_from_slice(&chunk?);
        }
        Ok(Some(out))
    }

    /// Copy a stored file into `dest` on disk (streaming). false = not found.
    pub async fn download_to(&self, id: &str, dest: &Path) -> anyhow::Result<bool> {
        let Some(o) = self.open(id, None).await? else { return Ok(false) };
        let mut reader = tokio_util::io::StreamReader::new(o.body);
        let mut out = tokio::fs::File::create(dest).await?;
        let n = tokio::io::copy(&mut reader, &mut out).await?;
        tokio::io::AsyncWriteExt::flush(&mut out).await?;
        anyhow::ensure!(n == o.total, "{id}: got {n} of {} bytes", o.total);
        Ok(true)
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn hmac(key: &[u8], msg: &str) -> Vec<u8> {
    let mut m = Hmac::<Sha256>::new_from_slice(key).expect("hmac key");
    m.update(msg.as_bytes());
    m.finalize().into_bytes().to_vec()
}

/// (YYYYMMDD'T'HHMMSS'Z', YYYYMMDD)
fn amz_now() -> (String, String) {
    let t = time::OffsetDateTime::now_utc();
    let day = format!("{:04}{:02}{:02}", t.year(), u8::from(t.month()), t.day());
    (format!("{day}T{:02}{:02}{:02}Z", t.hour(), t.minute(), t.second()), day)
}

/// SigV4 URI encoding: everything but A-Z a-z 0-9 - _ . ~ as %XX.
fn uri_encode(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// Canonical query string: sorted, every key and value encoded.
fn canonical_query(q: &[(&str, String)]) -> String {
    let mut v: Vec<(String, String)> = q.iter().map(|(k, v)| (uri_encode(k), uri_encode(v))).collect();
    v.sort();
    v.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&")
}

const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// Text between <tag> and </tag> (S3's small XML replies).
fn xml_tag(xml: &str, tag: &str) -> Option<String> {
    let doc = roxmltree::Document::parse(xml).ok()?;
    doc.descendants().find(|n| n.tag_name().name() == tag).and_then(|n| n.text()).map(|t| t.to_string())
}

impl S3 {
    /// Signed request. `payload` is the hex SHA-256 of `body`; `headers` are
    /// sent unsigned (Range, Content-Length).
    #[allow(clippy::too_many_arguments)]
    async fn request(
        &self,
        http: &reqwest::Client,
        method: reqwest::Method,
        key: &str,
        query: &[(&str, String)],
        payload: &str,
        headers: &[(&str, String)],
        body: reqwest::Body,
    ) -> anyhow::Result<reqwest::Response> {
        let path = if key.is_empty() { format!("/{}", self.bucket) } else { format!("/{}/{}", self.bucket, key) };
        let mut url = self.endpoint.clone();
        url.set_path(&path);
        let qs = canonical_query(query);
        url.set_query(if qs.is_empty() { None } else { Some(&qs) });
        let host = match url.port() {
            Some(p) => format!("{}:{p}", url.host_str().unwrap_or("")),
            None => url.host_str().unwrap_or("").to_string(),
        };
        let (stamp, day) = amz_now();
        let signed_headers = format!("host:{host}\nx-amz-content-sha256:{payload}\nx-amz-date:{stamp}\n");
        let signed = "host;x-amz-content-sha256;x-amz-date";
        // keys are [A-Za-z0-9_/.] so the path needs no extra escaping
        let canonical = format!("{method}\n{path}\n{qs}\n{signed_headers}\n{signed}\n{payload}");
        let scope = format!("{day}/{}/s3/aws4_request", self.region);
        let to_sign = format!("AWS4-HMAC-SHA256\n{stamp}\n{scope}\n{}", hex(&Sha256::digest(canonical.as_bytes())));
        let k = hmac(format!("AWS4{}", self.secret_key).as_bytes(), &day);
        let k = hmac(&k, &self.region);
        let k = hmac(&k, "s3");
        let k = hmac(&k, "aws4_request");
        let sig = hex(&hmac(&k, &to_sign));
        let auth = format!("AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed}, Signature={sig}", self.access_key);
        let mut req = http
            .request(method, url)
            .header("x-amz-date", stamp)
            .header("x-amz-content-sha256", payload)
            .header("authorization", auth);
        for (k, v) in headers {
            req = req.header(*k, v);
        }
        Ok(req.body(body).send().await?)
    }

    /// Small request with an in-memory body.
    async fn send(&self, method: reqwest::Method, key: &str, body: Vec<u8>) -> anyhow::Result<reqwest::Response> {
        let payload = hex(&Sha256::digest(&body));
        self.request(client(), method, key, &[], &payload, &[], body.into()).await
    }

    async fn open(&self, key: &str, range: Option<RangeSpec>) -> anyhow::Result<Option<Object>> {
        let mut range = range;
        loop {
            let headers: Vec<(&str, String)> = range.map(|r| ("range", r.header())).into_iter().collect();
            let r = self.request(stream_client(), reqwest::Method::GET, key, &[], EMPTY_SHA256, &headers, reqwest::Body::from(Vec::new())).await?;
            let status = r.status();
            if status == reqwest::StatusCode::NOT_FOUND {
                return Ok(None);
            }
            if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && range.is_some() {
                // like a local file: an unsatisfiable range gets the whole file
                range = None;
                continue;
            }
            anyhow::ensure!(status.is_success(), "read {key}: {status}");
            let (total, served) = if status == reqwest::StatusCode::PARTIAL_CONTENT {
                let cr = r.headers().get(reqwest::header::CONTENT_RANGE).and_then(|v| v.to_str().ok()).unwrap_or("");
                let (a, b, total) = parse_content_range(cr).ok_or_else(|| anyhow::anyhow!("read {key}: bad Content-Range {cr:?}"))?;
                (total, Some((a, b)))
            } else {
                let len = r.content_length().ok_or_else(|| anyhow::anyhow!("read {key}: no Content-Length"))?;
                (len, None)
            };
            let body = r.bytes_stream().map_err(std::io::Error::other);
            return Ok(Some(Object { total, range: served, body: Box::pin(body) }));
        }
    }

    /// Stream a file from disk to the bucket: one PUT up to the part size,
    /// a multipart upload above it.
    async fn put_file(&self, key: &str, path: &Path, sha256: Option<&str>) -> anyhow::Result<()> {
        let size = tokio::fs::metadata(path).await?.len();
        if size <= self.part_size {
            let payload = match sha256 {
                Some(h) => h.to_string(),
                None => hash_file_range(path, 0, size).await?,
            };
            self.put_range(key, path, 0, size, &payload, &[]).await?;
            return Ok(());
        }
        // multipart: start, send the parts, complete (abort on any failure)
        let r = self.request(client(), reqwest::Method::POST, key, &[("uploads", String::new())], EMPTY_SHA256, &[], Vec::new().into()).await?;
        let status = r.status();
        let text = r.text().await?;
        anyhow::ensure!(status.is_success(), "start multipart upload of {key}: {status} {text}");
        let upload_id = xml_tag(&text, "UploadId").filter(|u| !u.is_empty()).ok_or_else(|| anyhow::anyhow!("start multipart upload of {key}: no UploadId"))?;
        let result = self.put_parts(key, path, size, &upload_id).await;
        if result.is_err() {
            let q = [("uploadId", upload_id.clone())];
            let _ = self.request(client(), reqwest::Method::DELETE, key, &q, EMPTY_SHA256, &[], Vec::new().into()).await;
        }
        result
    }

    async fn put_parts(&self, key: &str, path: &Path, size: u64, upload_id: &str) -> anyhow::Result<()> {
        let mut etags = Vec::new();
        let mut offset = 0u64;
        let mut n = 1u32;
        while offset < size {
            let len = self.part_size.min(size - offset);
            let payload = hash_file_range(path, offset, len).await?;
            let q = [("partNumber", n.to_string()), ("uploadId", upload_id.to_string())];
            let etag = self.put_range(key, path, offset, len, &payload, &q).await?;
            etags.push((n, etag));
            offset += len;
            n += 1;
        }
        let mut xml = String::from("<CompleteMultipartUpload>");
        for (n, etag) in &etags {
            let etag = etag.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
            xml.push_str(&format!("<Part><PartNumber>{n}</PartNumber><ETag>{etag}</ETag></Part>"));
        }
        xml.push_str("</CompleteMultipartUpload>");
        let payload = hex(&Sha256::digest(xml.as_bytes()));
        let q = [("uploadId", upload_id.to_string())];
        let r = self.request(client(), reqwest::Method::POST, key, &q, &payload, &[], xml.into_bytes().into()).await?;
        let status = r.status();
        let text = r.text().await?;
        // S3 can answer 200 and still report an error in the body
        anyhow::ensure!(status.is_success() && !text.contains("<Error>"), "complete multipart upload of {key}: {status} {text}");
        Ok(())
    }

    /// PUT `len` bytes of the file from `offset`; returns the ETag.
    async fn put_range(&self, key: &str, path: &Path, offset: u64, len: u64, payload: &str, query: &[(&str, String)]) -> anyhow::Result<String> {
        let mut f = tokio::fs::File::open(path).await?;
        f.seek(SeekFrom::Start(offset)).await?;
        let body = reqwest::Body::wrap_stream(file_stream(f, len));
        let headers = [("content-length", len.to_string())];
        let r = self.request(stream_client(), reqwest::Method::PUT, key, query, payload, &headers, body).await?;
        let status = r.status();
        let etag = r.headers().get(reqwest::header::ETAG).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        if !status.is_success() {
            let text = r.text().await.unwrap_or_default();
            anyhow::bail!("store {key}: {status} {}", text.chars().take(300).collect::<String>());
        }
        Ok(etag)
    }
}

/// Small requests: the whole exchange within 2 minutes.
fn client() -> &'static reqwest::Client {
    static C: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    C.get_or_init(|| reqwest::Client::builder().timeout(std::time::Duration::from_secs(120)).build().expect("http client"))
}

/// Streamed bodies (a download to a slow client can take an hour): no total
/// deadline, but the store must answer and keep sending.
fn stream_client() -> &'static reqwest::Client {
    static C: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .read_timeout(std::time::Duration::from_secs(120))
            .build()
            .expect("http client")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    // AWS documentation example signing key derivation
    #[test]
    fn signing_key() {
        let k = hmac(b"AWS4wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "20120215");
        let k = hmac(&k, "us-east-1");
        let k = hmac(&k, "iam");
        let k = hmac(&k, "aws4_request");
        assert_eq!(hex(&k), "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d");
    }

    #[test]
    fn empty_payload_hash() {
        assert_eq!(hex(&Sha256::digest(b"")), EMPTY_SHA256);
    }

    #[test]
    fn query_canonical_form() {
        // sorted by key, values encoded (upload ids can hold + / =)
        let q = [("uploadId", "a+b/c=".to_string()), ("partNumber", "2".to_string())];
        assert_eq!(canonical_query(&q), "partNumber=2&uploadId=a%2Bb%2Fc%3D");
        assert_eq!(canonical_query(&[("uploads", String::new())]), "uploads=");
    }

    #[test]
    fn ranges() {
        assert_eq!(RangeSpec::parse("bytes=0-"), Some(RangeSpec::From(0)));
        assert_eq!(RangeSpec::parse("bytes=2-4"), Some(RangeSpec::FromTo(2, 4)));
        assert_eq!(RangeSpec::parse("bytes=-3"), Some(RangeSpec::Suffix(3)));
        assert_eq!(RangeSpec::parse("bytes=4-2"), None);
        assert_eq!(RangeSpec::parse("bytes=+1-2"), None);
        assert_eq!(RangeSpec::parse("bytes=-"), None);
        assert_eq!(RangeSpec::parse("bytes=0-1,3-4"), None);
        assert_eq!(RangeSpec::parse("items=0-1"), None);
        assert_eq!(RangeSpec::FromTo(2, 4).header(), "bytes=2-4");
        assert_eq!(RangeSpec::Suffix(3).resolve(10), Some((7, 9)));
        assert_eq!(RangeSpec::Suffix(30).resolve(10), Some((0, 9)));
        assert_eq!(RangeSpec::From(10).resolve(10), None);
        assert_eq!(RangeSpec::FromTo(5, 100).resolve(10), Some((5, 9)));
        assert_eq!(parse_content_range("bytes 0-1023/209715220"), Some((0, 1023, 209715220)));
        assert_eq!(parse_content_range("bytes */100"), None);
        assert_eq!(parse_content_range("bytes 5-200/100"), None);
    }

    #[test]
    fn upload_id_from_xml() {
        let x = r#"<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>b</Bucket><Key>k</Key><UploadId>abc+/=</UploadId></InitiateMultipartUploadResult>"#;
        assert_eq!(xml_tag(x, "UploadId").as_deref(), Some("abc+/="));
    }

    #[tokio::test]
    async fn local_ranges_and_put_file() {
        let dir = std::env::temp_dir().join(format!("os-storage-test-{}", crate::util::new_id()));
        let st = Storage { local: dir.clone(), s3: None };
        st.init().await.unwrap();
        let src = dir.join("src.bin");
        let data: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        tokio::fs::write(&src, &data).await.unwrap();
        st.put_file("f1", &src, None, false).await.unwrap();
        assert!(src.exists(), "copy keeps the source");
        st.put_file("f2", &src, None, true).await.unwrap();
        assert!(!src.exists(), "consume moves it");
        assert_eq!(st.get("f1").await.unwrap().unwrap(), data);
        assert_eq!(st.get("f2").await.unwrap().unwrap(), data);
        let o = st.open("f1", RangeSpec::parse("bytes=100000-100009")).await.unwrap().unwrap();
        assert_eq!((o.total, o.range, o.len()), (200_000, Some((100_000, 100_009)), 10));
        let got: Vec<u8> = o.body.try_fold(Vec::new(), |mut v, c| async move { v.extend_from_slice(&c); Ok(v) }).await.unwrap();
        assert_eq!(got, &data[100_000..100_010]);
        // unsatisfiable: whole file
        let o = st.open("f1", RangeSpec::parse("bytes=500000-")).await.unwrap().unwrap();
        assert_eq!((o.range, o.len()), (None, 200_000));
        assert!(st.open("missing", None).await.unwrap().is_none());
        let back = dir.join("back.bin");
        assert!(st.download_to("f1", &back).await.unwrap());
        assert_eq!(tokio::fs::read(&back).await.unwrap(), data);
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
}
