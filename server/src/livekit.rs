//! LiveKit access tokens (self-hosted SFU). Token = HS256 JWT signed with
//! the API secret; the browser uses it to join the huddle's audio room.

use jsonwebtoken::{encode, EncodingKey, Header};
use serde::Serialize;

use crate::util::now_ms;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VideoGrant {
    room: String,
    room_join: bool,
    can_publish: bool,
    can_subscribe: bool,
    can_publish_data: bool,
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

pub fn token(key: &str, secret: &str, room: &str, identity: &str, name: &str) -> anyhow::Result<String> {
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
        },
    };
    Ok(encode(&Header::default(), &claims, &EncodingKey::from_secret(secret.as_bytes()))?)
}
