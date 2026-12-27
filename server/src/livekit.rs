//! LiveKit access tokens (self-hosted SFU). Token = HS256 JWT signed with
//! the API secret; the browser uses it to join the huddle's audio room.

use jsonwebtoken::{encode, EncodingKey, Header};
use serde::Serialize;
use serde_json::{json, Value};

use crate::{util::now_ms, AppState};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VideoGrant {
    room: String,
    room_join: bool,
    can_publish: bool,
    can_subscribe: bool,
    can_publish_data: bool,
    can_publish_sources: Vec<&'static str>,
}

#[derive(Serialize)]
struct Claims {
    iss: String,
    sub: String,
    name: String,
    nbf: i64,
    exp: i64,
    video: VideoGrant,
}

/// Where the server itself reaches LiveKit.
pub fn api_url() -> String {
    let get = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let url = get("LIVEKIT_API_URL").unwrap_or_else(|| {
        let public = get("LIVEKIT_PUBLIC_URL").unwrap_or_else(|| "ws://localhost:4280".into());
        public.replacen("wss://", "https://", 1).replacen("ws://", "http://", 1)
    });
    url.trim_end_matches('/').to_string()
}

/// What a workspace lets its huddles carry; with both off there are none.
#[derive(Clone, Copy, serde::Deserialize, Serialize, sqlx::FromRow)]
pub struct Policy {
    pub audio: bool,
    pub video: bool,
}

impl Policy {
    pub fn off(self) -> bool {
        !self.audio && !self.video
    }
    fn sources(self) -> Vec<&'static str> {
        let mut v = vec!["screen_share", "screen_share_audio"];
        if self.audio {
            v.push("microphone");
        }
        if self.video {
            v.push("camera");
        }
        v
    }
}

/// Disconnect everyone from these ended huddles, in the background. Apps hang
/// up by themselves; this also stops one that missed the news.
pub fn close_rooms(st: &AppState, huddles: Vec<String>) {
    let calls = huddles.into_iter().map(|id| ("DeleteRoom", json!({ "room": room(&id) }))).collect();
    call_rooms(st, calls);
}

/// Apply a changed policy to people already in a huddle: LiveKit drops their
/// microphone / camera and refuses new ones.
pub fn restrict(st: &AppState, people: Vec<(String, String)>, policy: Policy) {
    let sources: Vec<String> = policy.sources().iter().map(|s| s.to_uppercase()).collect();
    let calls = people
        .into_iter()
        .map(|(huddle, member)| {
            let allowed = json!({ "canSubscribe": true, "canPublish": true, "canPublishData": true, "canPublishSources": sources });
            ("UpdateParticipant", json!({ "room": room(&huddle), "identity": member, "permission": allowed }))
        })
        .collect();
    call_rooms(st, calls);
}

pub fn room(huddle: &str) -> String {
    format!("huddle-{huddle}")
}

fn call_rooms(st: &AppState, calls: Vec<(&'static str, Value)>) {
    if calls.is_empty() {
        return;
    }
    let (key, secret) = (st.cfg.livekit_key.clone(), st.cfg.livekit_secret.clone());
    tokio::spawn(async move {
        let http = reqwest::Client::new();
        for (method, body) in calls {
            if let Err(e) = call_room(&http, &key, &secret, method, &body).await {
                tracing::warn!("LiveKit {method} {}: {e:#}", body["room"]);
            }
        }
    });
}

async fn call_room(http: &reqwest::Client, key: &str, secret: &str, method: &str, body: &Value) -> anyhow::Result<()> {
    let now = now_ms() / 1000;
    let grant = json!({ "roomCreate": true, "roomAdmin": true, "room": body["room"] });
    let claims = json!({ "iss": key, "sub": "openping-server", "nbf": now - 10, "exp": now + 60, "video": grant });
    let token = encode(&Header::default(), &claims, &EncodingKey::from_secret(secret.as_bytes()))?;
    let res = http
        .post(format!("{}/twirp/livekit.RoomService/{method}", api_url()))
        .timeout(std::time::Duration::from_secs(5))
        .bearer_auth(token)
        .json(body)
        .send()
        .await?;
    // 404: they hadn't connected to the call yet
    anyhow::ensure!(res.status().is_success() || res.status() == reqwest::StatusCode::NOT_FOUND, "{}", res.status());
    Ok(())
}

pub fn token(key: &str, secret: &str, room: &str, identity: &str, name: &str, policy: Policy) -> anyhow::Result<String> {
    let now = now_ms() / 1000;
    let claims = Claims {
        iss: key.into(),
        sub: identity.into(),
        name: name.into(),
        nbf: now - 10,
        exp: now + 6 * 60 * 60,
        video: VideoGrant {
            room: room.into(),
            room_join: true,
            can_publish: true,
            can_subscribe: true,
            can_publish_data: true, // huddle reactions + chat
            can_publish_sources: policy.sources(),
        },
    };
    Ok(encode(&Header::default(), &claims, &EncodingKey::from_secret(secret.as_bytes()))?)
}
