//! Demo data on an empty database. Login: demo@openping.local / demo1234.
//! Disable in production by setting SEED_DEMO=false.

use sqlx::PgPool;

use crate::{auth::hash_password, util::now_ms};

fn delta(t: &str) -> String {
    serde_json::json!({ "ops": [{ "insert": format!("{t}\n") }] }).to_string()
}

pub async fn seed_if_empty(db: &PgPool) -> anyhow::Result<()> {
    if std::env::var("SEED_DEMO").as_deref() == Ok("false") {
        return Ok(());
    }
    let (n,): (i64,) = sqlx::query_as("SELECT count(*) FROM users").fetch_one(db).await?;
    if n > 0 {
        return Ok(());
    }
    tracing::info!("seeding demo data");
    let now = now_ms();
    let min = 60_000i64;
    let day = 24 * 60 * min;
    let hash = hash_password("demo1234")?;
    let mut tx = db.begin().await?;

    let users = [
        ("demo", "Demo User"),
        ("aysel", "Aysel Mammadova"),
        ("rauf", "Rauf Hasanov"),
        ("nigar", "Nigar Aliyeva"),
    ];
    for (k, name) in users {
        sqlx::query("INSERT INTO users (id, created_at, name, email, password_hash) VALUES ($1,$2,$3,$4,$5)")
            .bind(format!("u_{k}"))
            .bind(now - 30 * day)
            .bind(name)
            .bind(format!("{k}@openping.local"))
            .bind(&hash)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("INSERT INTO workspaces (id, created_at, name, user_id, join_code) VALUES ('ws_main',$1,'Acmecorp','u_demo','eb2026')")
        .bind(now - 30 * day)
        .execute(&mut *tx)
        .await?;
    for (k, _) in users {
        sqlx::query("INSERT INTO members (id, created_at, user_id, workspace_id, role) VALUES ($1,$2,$3,'ws_main',$4)")
            .bind(format!("m_{k}"))
            .bind(now - 29 * day)
            .bind(format!("u_{k}"))
            .bind(if k == "demo" { "admin" } else { "member" })
            .execute(&mut *tx)
            .await?;
    }
    let channels = [
        ("general", "Company-wide announcements and chat", "This is the one channel that will always include everyone."),
        ("it-support", "Technical issues and requests", "Reach the IT support team"),
        ("finance", "", "Finance team working channel"),
        ("announcements", "Official announcements", "Company-wide official announcements"),
    ];
    for (i, (name, topic, description)) in channels.iter().enumerate() {
        sqlx::query("INSERT INTO channels (id, created_at, name, workspace_id, topic, description, created_by) VALUES ($1,$2,$3,'ws_main',$4,$5,'m_demo')")
            .bind(format!("c_{i}"))
            .bind(now - 28 * day)
            .bind(name)
            .bind(topic)
            .bind(description)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO channel_members (channel_id, member_id, joined_at) SELECT $1, id, $2 FROM members WHERE workspace_id = 'ws_main'")
            .bind(format!("c_{i}"))
            .bind(now - 28 * day)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("INSERT INTO conversations (id, created_at, workspace_id, member_one_id, member_two_id) VALUES ('conv_demo_aysel',$1,'ws_main','m_demo','m_aysel')")
        .bind(now - 60 * min)
        .execute(&mut *tx)
        .await?;

    // (id, member, body, minutes ago, channel, parent, conversation)
    #[allow(clippy::type_complexity)]
    let msgs: [(&str, &str, &str, i64, Option<&str>, Option<&str>, Option<&str>); 9] = [
        ("msg_0", "aysel", "Good morning, team! ☀️", 180, Some("c_0"), None, None),
        ("msg_1", "rauf", "Good morning! There's a sprint meeting today at 11:00.", 170, Some("c_0"), None, None),
        ("msg_reply", "aysel", "Will there be a Zoom link, or is it in the office?", 165, Some("c_0"), Some("msg_1"), None),
        ("msg_2", "nigar", "Noted 👍 I'll share the report before the meeting.", 160, Some("c_0"), None, None),
        ("msg_3", "demo", "Welcome to OpenPing! All of the data stays on your own servers.", 30, Some("c_0"), None, None),
        ("msg_mention", "rauf", "@Demo can you check the latest version of the report?", 20, Some("c_1"), None, None),
        ("msg_demo_reply", "nigar", "Nice! Everything stays on the local server? 👏", 15, Some("c_0"), Some("msg_3"), None),
        ("dm_1", "aysel", "Hi! Can you send the slides for tomorrow's presentation?", 50, None, None, Some("conv_demo_aysel")),
        ("dm_2", "demo", "Sure, I'll send them after lunch 👍", 45, None, None, Some("conv_demo_aysel")),
    ];
    for (id, who, body, ago, ch, parent, conv) in msgs {
        sqlx::query("INSERT INTO messages (id, created_at, body, member_id, workspace_id, channel_id, parent_message_id, conversation_id, text) VALUES ($1,$2,$3,$4,'ws_main',$5,$6,$7,$8)")
            .bind(id)
            .bind(now - ago * min)
            .bind(delta(body))
            .bind(format!("m_{who}"))
            .bind(ch)
            .bind(parent)
            .bind(conv)
            .bind(body)
            .execute(&mut *tx)
            .await?;
    }
    for (id, msg, who, value, ago) in [
        ("r_1", "msg_1", "nigar", "👍", 100),
        ("r_2", "msg_1", "aysel", "👍", 99),
        ("r_3", "msg_3", "aysel", "🎉", 10),
    ] {
        sqlx::query("INSERT INTO reactions (id, created_at, workspace_id, message_id, member_id, value) VALUES ($1,$2,'ws_main',$3,$4,$5)")
            .bind(id)
            .bind(now - ago * min)
            .bind(msg)
            .bind(format!("m_{who}"))
            .bind(value)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}
