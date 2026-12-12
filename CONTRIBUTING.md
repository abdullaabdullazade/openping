# Contributing to OpenPing

Thanks for considering a contribution. OpenPing is young and the codebase
is still small enough to read in an afternoon — that's the best way to
start.

## Community

[Discord](https://discord.gg/sWPB3xZ8W) — questions, feedback, discussion.

## Before you write code

- For anything bigger than a small fix, open an issue first describing what
  you want to change and why. This avoids wasted work if the direction
  doesn't fit.
- Check open issues and PRs for overlap.
- Security vulnerabilities go through [SECURITY.md](SECURITY.md), never a
  public issue or PR.

## Development setup

```bash
npm install
npm run infra                         # Postgres :4210, LiveKit :4280
cp server/.env.example server/.env
npm run server                        # Rust API :4200 (migrates + seeds demo data)
npm run dev                           # web :4100
```

See the [README](README.md) for the optional profiles (SSO, LDAP,
antivirus, S3, SIEM, recording) if you're touching one of those areas.

## Making changes

- **Server (Rust):** `cd server && cargo fmt && cargo clippy && cargo test`.
  Most features have unit tests next to the code (`mod tests` at the bottom
  of the file) — add to those rather than only testing by hand.
- **Web (TypeScript):** `npm run lint`. Keep components close to the
  feature they belong to (`src/features/<name>/`), not in a shared grab-bag.
- **End-to-end:** `e2e/*.mjs` are Playwright-driven scripts exercising full
  flows (SSO, SAML, LDAP, compliance export, huddles...) against a running
  instance. Each file's header comment says what to start before running it.
- Match the existing code style; this codebase deliberately avoids
  unnecessary abstraction layers and comments that restate the code.

## Pull requests

- Keep PRs focused — one feature or fix per PR.
- Describe *why*, not just *what*, in the PR description.
- Make sure `cargo test` and `npm run lint` pass before requesting review.
- New backend behavior should come with a test; new database schema changes
  need a new migration file (never edit a migration that's already merged).

## Commit messages

Short, imperative, no fluff: `fix: reject expired SAML assertions on skew
boundary`, not `Fixed a bug with SAML stuff`.

## Code of conduct

Be respectful. Disagree about code, not about people. Maintainers may
close issues or PRs that don't meet this bar without further explanation.
