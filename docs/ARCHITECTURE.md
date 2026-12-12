# Architecture

<p align="center">
  <img src="../.github/assets/architecture.svg" alt="Architecture: browser calls POST /api (Next.js rewrite) to the Rust server, which queries PostgreSQL and fans out LISTEN/NOTIFY across server nodes; the server pushes WebSocket invalidations back to the browser, and huddles carry WebRTC audio to LiveKit using a token the Rust server issues." width="880">
</p>

- `POST /api/rpc/{namespace.function}`: one endpoint per UI function
  (`messages.get`, `huddles.join`, ...). Names match `src/lib/backend/api.ts`.
- Live updates: after any change the server pushes `invalidate` to the
  workspace's members; the client refetches the queries on screen.
- Auth: argon2id password hashes, 12h httpOnly session cookie, short-lived
  WebSocket tickets, origin check on WebSocket.
- Every change is written to the append-only `audit_log` table; edited and
  deleted messages keep their previous text in `message_edits`.
- Uploads: images, PDF, Office, text, zip, audio/video clips (type checked
  against the file bytes), 25 MB max, served only to users who can see the
  message.
- Incoming webhooks (Admin console → Apps): `POST /api/hooks/<token>` with
  `{"text": "..."}` posts into the chosen channel as the app (Slack-compatible
  body and replies: `ok`, `no_text`, `no_service`, `channel_is_archived`).
  Only a SHA-256 of the token is stored; it is redacted from request logs.

```sh
curl -X POST -H 'Content-Type: application/json' \
  -d '{"text":"Nightly batch *finished* <https://ci.acmecorp.local/42|run 42>"}' \
  https://chat.acmecorp.local/api/hooks/<token>
```

See the [Operations guide](OPERATIONS.md) for SSO, directory sync,
compliance, HA and every other optional subsystem.
