# Security Policy

## Supported versions

| Version | Status |
|---|---|
| Latest release on the default branch (0.11.x / 0.12.x) | Supported |
| Older releases | Not supported |

Fixes ship as a new release. Because this repository is a fork that installs from
git, update by reinstalling from the repository address and restarting DSH.

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Use GitHub's private reporting flow instead: repository **Security** tab →
**Report a vulnerability** (private security advisory). If that is unavailable,
open a public issue that only asks the maintainers to contact you privately,
without details, tokens, or logs.

We aim to:

- acknowledge a report within **48 hours**;
- assess severity and agree on a disclosure timeline with the reporter;
- publish a patched release and credit the reporter (unless they prefer to stay
  anonymous).

Never include access tokens, refresh tokens, authorization URLs, or a copy of
`~/.codex/auth.json` in a report. The redacted update log and the error code on
the plugin page are enough to reproduce most problems.

## What this plugin handles

| Data | Where it lives | Protection |
|---|---|---|
| ChatGPT OAuth access / refresh / ID tokens | DSH credential store under `chatgpt-sub/session`; fallback `~/.dsh/dsh-chatgpt-sub/siwc-session.json` | DSH store, or directory `0700` + file `0600`, atomic replace |
| Access token for the model route | DSH credentials as `CHATGPT_SIWC_TOKEN` | never written into the route configuration |
| Host identifier | `~/.dsh/dsh-chatgpt-sub/host-id` | `0600`; an opaque `urn:uuid:`, not a credential |
| Account display metadata (masked email, plan, model list) | `~/.dsh/dsh-chatgpt-sub/siwc-bind.json` | `0600`; no tokens |
| Optional Codex CLI login | `~/.codex/auth.json` | read and refreshed only when it already exists; never created by this plugin |

The plugin has **no runtime npm dependencies** and sends no telemetry.

## Security design

### Sign-in

- OAuth 2.0 authorization code flow with **PKCE S256**, a fresh random `state`,
  a fresh OIDC `nonce`, and the official OpenAI endpoints only.
- The callback listener binds to **127.0.0.1** on an ephemeral port and accepts
  only `GET/HEAD /auth/callback` with the exact `Host` it is listening on, the
  expected `state` (constant-time comparison), and a single use per attempt.
- The ID token is verified before anything is stored: RS256 signature against
  the published JWKS, key `use`/`alg`, issuer, audience, authorized party,
  expiry, issue/not-before time (with clock skew), nonce, and subject.
- The JWKS URL must be HTTPS (loopback excepted for tests).

### Credential handling

- Tokens are never logged, returned to the settings page, put in a URL, or
  written into the route configuration. The authorization URL contains only the
  PKCE challenge, state, and nonce.
- Every host log sink and the update log pass through a redactor that masks
  JWTs, `Bearer` values, `sk-…` keys, token assignments, and sensitive URL
  parameters.
- Files are written atomically (temporary file + rename) with owner-only modes;
  files found with looser modes are tightened on first read.
- A refresh or rebind must keep the same ChatGPT account (`sub`). A different
  account is rejected instead of silently replacing the stored identity, and a
  rebind cannot switch accounts without an explicit unbind.
- Unbinding revokes the refresh token at OpenAI's revocation endpoint, then
  removes the local tokens and route. An unconfirmed remote revocation is
  reported in the host log.

### Local proxy

- Listens on `127.0.0.1` only and forwards only to `https://api.openai.com`.
- Accepts only `/v1/responses` (POST) and `/v1/models` (GET).
- Requires the current access token as a bearer credential, compared in
  constant time. Browser-originated requests (any `Origin` /
  `Sec-Fetch-Site`) are rejected.
- Request bodies are size-limited and normalised before forwarding; the
  upstream origin cannot be chosen by the caller.

### Settings RPC

- Mutating methods require `POST`, `Content-Type: application/json`, and the
  `x-dsh-chatgpt-sub: 1` header. A cross-origin page cannot set that header
  without a CORS preflight, which the route never approves, so this blocks CSRF
  in addition to DSH's own authentication.
- Error payloads are redacted before they reach the page.

### Updates

- Automatic updates are **off by default in this fork** because the npm package
  name is shared with upstream. `DSH_CHATGPT_SELF_UPDATE=on` opts in.
- A downloaded tarball must match the registry's `sha512` integrity, the
  package name and a valid semantic version, and may only write paths declared
  in `package.json` `files`. Paths escaping the package, path traversal, and
  symbolic-link directories are refused. A failed replacement rolls back.

## Known limitations

- The plugin runs inside DSH with your user account's permissions. Malware, or
  another process running as the same user, can read your DSH data directory and
  process memory; no plugin can prevent that.
- The local proxy trusts any local process that presents the current access
  token. The token is the boundary, and it changes on refresh.
- The optional Codex quota keep-alive uses an internal usage endpoint and shares
  a rotating refresh token with Codex CLI. It is deliberately conservative and
  can be disabled with `DSH_CHATGPT_CODEX_QUOTA_KEEP=off`.
- ChatGPT plan limits and allowed regions are enforced by OpenAI, not by this
  plugin.

## If you think a credential leaked

1. In ChatGPT, open **Settings → Connections** (or **Settings → Usage**) and
   disconnect this app.
2. In the plugin page, click **Unbind**.
3. If `~/.codex/auth.json` may be involved, run `codex logout` and sign in again.
4. Delete `~/.dsh/dsh-chatgpt-sub/` only after unbinding, then sign in again.

## Development security

`npm audit --omit=dev --audit-level=high`, CodeQL, and the full test suite
(including `tests/test-security-hardening.mjs`) run in CI. Pull requests should
keep the English-first documentation policy and add a regression test for every
security control they change.
