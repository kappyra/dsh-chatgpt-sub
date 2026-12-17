# Security review

Date: 2026-12-17

Target: `dsh-chatgpt-sub` (DSH plugin, Node ESM). The workspace checkout is the
fork build 0.11.2; its `origin` remote is `https://github.com/songoao25/dsh-chatgpt-sub`
and its `fork` remote is `kappyra/dsh-chatgpt-sub`. The review covers the source
in `src/`, the committed build in `lib/`, the tests, the install scripts, the CI
workflows, and the OpenAI Sign in with ChatGPT documentation.

## Method

Five rounds:

1. Baseline: read every source file, the docs, the workflows, and the install
   scripts; ran the full test suite (all green before any change).
2. Hardening: implemented the controls listed below and added regression tests.
3. OCR round 1: `ocr review` in native mode, then OCR's delegation mode
   (`ocr delegate preview` / `rule`) after native mode reported no configured
   LLM provider. Reviewed all 21 reviewable files (the `lib/` entries are the
   generated copies of `src/`, verified by rebuilding).
4. Fixes: applied the confirmed round-1 findings and re-ran the suite.
5. OCR round 2 on the final state, followed by the final build and full test
   run.

OCR note: native OCR could not run on this machine because no OCR LLM provider
is configured (`all file reviews failed - check your LLM configuration`). The
delegation workflow of the same OCR CLI was used instead: OCR selected the
files and resolved the review rules, and the host model performed the review.
Round 1 and round 2 were both run this way.

## Findings

| ID | Severity | Area | Finding | Status |
|---|---|---|---|---|
| F1 | Medium | Local proxy | Bearer token compared with `Array.includes` (not constant time), a timing oracle on the loopback port | Fixed: SHA-256 + `timingSafeEqual` |
| F2 | Medium | Settings RPC | Mutating RPCs relied only on host authentication; no CSRF or content-type check | Fixed: custom header + JSON content type + cross-site rejection |
| F3 | Medium | OAuth callback | No `Host` validation (DNS rebinding), state compared with `!==`, no browser security headers | Fixed: exact loopback Host, constant-time state, CSP/frame/referrer/nosniff headers |
| F4 | Medium | ID token | No `azp`, `iat`, `nbf`, JWK `use`/`alg` checks; nonce compared with `!==`; HTTP JWKS override allowed off-loopback | Fixed |
| F5 | Medium | Session identity | Refresh/rebind replaced the stored account without checking `sub`, so a mixed-up token response could switch accounts | Fixed: mismatch is terminal and requires an explicit unbind |
| F6 | Medium | Logging | No central redaction; a future error string could put a token into a log or the settings page | Fixed: redacting log sinks, RPC error redaction, update-log redaction |
| F7 | Low | Files at rest | Update state/log used default permissions; bind/session files were trusted with whatever mode they had | Fixed: `0600` writes; loose modes tightened on read |
| F8 | Low | Browser launch | Authorization URL interpolated into a shell command with partial escaping and no scheme/host allowlist | Fixed: URL allowlist + platform-aware quoting |
| F9 | Low | Unbind | Remote revocation result ignored | Fixed: local cleanup continues, unconfirmed revocation is logged |
| F10 | Low | Redactor | Could throw on exotic values and turned Date/Error/Buffer values into `{}` | Fixed |
| F11 | Low | File modes | A non-regular file at a credential path could be `chmod`ed | Fixed: regular files only |
| F12 | Low | RPC | POST bodies accepted with any content type | Fixed: `application/json` required |

## Accepted risks and recommendations

| ID | Risk | Decision |
|---|---|---|
| R1 | No cross-process lock around rotating refresh tokens; two DSH instances sharing a data directory could race | In-process refreshes are serialized. Recommendation: add a lock file if multi-instance use becomes supported (OpenAI documents this requirement). |
| R2 | The previous access token stays in memory for 2 minutes after rotation | Accepted: in-flight requests need it; it is never written anywhere. |
| R3 | Account email and plan are stored in clear in `siwc-bind.json` | Accepted: `0600`, no tokens, masked in the UI. |
| R4 | The optional Codex quota keep-alive shares a rotating refresh token with Codex CLI and uses an undocumented usage endpoint | Accepted and documented; conservative idle check, opt-out with `DSH_CHATGPT_CODEX_QUOTA_KEEP=off`. |
| R5 | GitHub Actions are pinned by tag, not commit SHA | Recommendation for the upstream repository (supply chain). |
| R6 | No overall request timeout on long-lived proxy streams | Accepted: model streams can be long; client disconnects abort the upstream request. |
| R7 | Any local process that knows the current access token can use the proxy | Accepted: the token is the boundary, and it rotates. |
| R8 | `docs/INSTALL.md` and many legacy source comments are Chinese | English-first policy added to `CONTRIBUTING.md`; new and changed content is English. Full translation is tracked as follow-up. |

## Verified controls

- PKCE S256, fresh `state` and `nonce` per attempt, one-shot callback, loopback
  listener only.
- ID token: RS256-only, JWKS key `use`/`alg`, issuer, audience, authorized
  party, expiry, issued-at, not-before, nonce (constant time), subject.
- Tokens never appear in URLs, logs, RPC responses, or the route configuration.
  The route references `CHATGPT_SIWC_TOKEN` by name.
- Credential files: atomic writes, `0600`, directories `0700`.
- Proxy: loopback only, fixed upstream, two allowed paths, bearer required,
  constant-time comparison, browser-origin requests rejected, body size capped.
- RPC: POST + JSON + custom header for every mutating method; redacted errors.
- Update engine: `sha512` integrity, package identity and semver, payload path
  allowlist, traversal and symlink refusal, rollback. Automatic updates are off
  by default in this fork.

## Verification

`node scripts/build.mjs` followed by `node tests/run-all.mjs`: all tests pass,
including the new `tests/test-security-hardening.mjs` (redaction, constant-time
comparison, origin classification, shell quoting, URL trust, OAuth page
headers, and proxy authentication/origin rejection).
