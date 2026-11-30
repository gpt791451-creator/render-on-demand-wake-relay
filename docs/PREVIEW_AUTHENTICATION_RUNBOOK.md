# Preview authentication and connector acceptance runbook

Updated: 2026-11-30

## Current verified boundary

- Migration branch: `cloudflare-native-migration`
- Pull request: #1, open, not merged.
- Preview URL: `https://cloudflare-native-migration-render-on-demand-wake-relay.gpt791451.workers.dev`
- Hardened Preview version `1.4.1` is now live. GitHub Actions run #85 (`46460201462`) passed 26/26 isolated tests and 5/5 live Preview tests; the live `/health` probe returned `oauthState=ready`, proving the Preview-local SQLite Durable Object was instantiated and its schema initialized.
- Production `main`, its secrets, the legacy Render service, and cron-job.org jobs remain untouched.
- The migration branch is not approved for Production merge or deployment.

## OAuth security changes on this branch

The Worker now uses separate Preview secrets:

- `OAUTH_PASSWORD`: the password entered on the Worker authorization page.
- `JWT_SIGNING_KEY`: independent HMAC signing key for OAuth JWTs.
- `RELAY_ACCESS_TOKEN` is no longer read by the migration-branch Worker. Do not copy it from Production.

A SQLite-backed Durable Object named `OAuthState` stores:
- consumed authorization-code identifiers (single redemption);
- refresh-token identifier hashes and token families;
- refresh rotation state and family revocation state.

The Worker uses `ctx.exports` to access the class. Cloudflare automatically provisions isolated Durable Object namespaces/storage for each Preview; each Preview has separate state. The Preview-only `OAUTH_STATE_PROBE=true` flag makes `/health` execute a read-only state lookup, so live smoke tests verify the Durable Object is actually provisioned and its SQLite schema initializes. Production has no probe flag. The Worker fails closed if the state service is unavailable. Refresh-token reuse revokes the family, and protected calls check that the family remains active.

CORS is an exact allowlist for `https://chatgpt.com` and `https://chat.openai.com`, plus same-origin requests. Unknown origins are rejected; the Worker no longer reflects arbitrary Origin headers.

## FREE ONLY storage and limits

SQLite-backed Durable Objects are available on Workers Free. The current published Free limits include 100,000 Durable Object requests/day, 13,000 GB-s/day, 5 million SQL rows read/day, 100,000 SQL rows written/day, and 5 GB total stored data. If a Free limit is exceeded, operations fail until the quota resets; do not upgrade the account or enable paid billing to recover. Keep the OAuth state volume low and monitor the account's usage before any broader rollout.

References:
- https://developers.cloudflare.com/durable-objects/platform/pricing/
- https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
- https://developers.cloudflare.com/workers/previews/resources/
- https://developers.cloudflare.com/workers/previews/configuration/

## Set only the migration Preview secrets

Run from a trusted terminal authenticated to the correct Cloudflare account, with this repository checked out on branch `cloudflare-native-migration`.

Set two independent values, each at least 32 characters. Do not reuse the same value for both:

```bash
npx wrangler preview secret put OAUTH_PASSWORD --name cloudflare-native-migration --worker-name render-on-demand-wake-relay
npx wrangler preview secret put JWT_SIGNING_KEY --name cloudflare-native-migration --worker-name render-on-demand-wake-relay
```

Wrangler prompts for each value. Generate them locally with a trusted random generator/password manager and enter them only at the local prompt. Never send either value through chat, GitHub, issue comments, logs, URLs, or source files.

Verify names only:

```bash
npx wrangler preview secret list --name cloudflare-native-migration --worker-name render-on-demand-wake-relay
```

The expected list includes `OAUTH_PASSWORD` and `JWT_SIGNING_KEY`. Do not paste any secret values. Do not run `wrangler secret put` without the Preview subcommand; that would target a different environment.

No Preview `CRON_JOB_ORG_API_KEY` is needed for the first authenticated ping. `cronApiConfigured=false` is acceptable.

## Authenticated Preview test sequence

After the new Preview build succeeds and both Preview-only secrets are set:

1. Create/use a separate temporary ChatGPT custom connector. Do not edit the existing Production connector.
2. Use `https://cloudflare-native-migration-render-on-demand-wake-relay.gpt791451.workers.dev/mcp`.
3. Select OAuth. The Worker uses dynamic client registration and Authorization Code + PKCE (S256).
4. Enter the Preview-only `OAUTH_PASSWORD` locally on the authorization page.
5. Confirm ChatGPT completes the callback and discovers exactly four tools: `ping`, `cron_list_jobs`, `cron_get_job`, and `cron_get_history`.
6. Call only `ping`. Expected: `status=ok`, service `cloudflare-cron-job-org-mcp`, mode `read-only`.
7. Verify refresh through the connector's supported refresh flow and confirm authenticated `ping` still works.

The CI suite separately tests one-time authorization-code redemption, refresh-token rotation, refresh-token replay revocation, immediate access-token invalidation after family revocation, missing-state fail-closed behavior, and strict CORS. Those isolated tests are not a substitute for the live ChatGPT connector test.

## Cron API key gate

Do not copy Production `CRON_JOB_ORG_API_KEY` into Preview. Only if a separate Preview credential is available and the owner chooses to test live read-only cron-job.org calls, set that Preview credential independently. Otherwise leave cron API calls untested. This Worker has no job create/update/enable/disable/delete/run tools.

## Acceptance gates before Production cutover

- [x] Migration branch removes the Render wake path and retains only the four read-only cron tools.
- [x] Earlier Preview build succeeded for commit `adb684e` (pre-hardening).
- [x] Hardened Preview build succeeds with the SQLite Durable Object migration; Preview-only health probe reports `oauthState=ready`.
- [x] GitHub Actions run #79: 24/24 isolated tests and 5/5 live Preview tests passed (31/31 total).
- [x] Live Preview health version 1.4.1, OAuth metadata, MCP initialize, tools/list, unauthenticated 401, and strict CORS tests pass.
- [ ] Preview-only authenticated OAuth Authorization Code + PKCE succeeds live.
- [ ] Preview refresh-token exchange succeeds live.
- [ ] Separate ChatGPT Preview connector calls authenticated `ping`.
- [ ] Live cron-job.org inventory is reviewed and any non-keepalive workload is identified.
- [ ] Final security diff, rollback, account plan, and Free quota headroom are reviewed.

Do not merge PR #1, deploy Production, change Production secrets, retire Render, or modify cron-job.org jobs until every applicable gate passes and the Production cutover is separately authorized.

## Architecture boundary

This Worker is an edge-hosted MCP endpoint with four specific tools. It is not a general-purpose Termux/mobile-device control plane. A Termux HTTP MCP adapter and Cloudflare Workers VPC integration remain a separate workstream with their own source-parity, tunnel, and Preview gates.


## Latest verified Preview evidence — 2026-11-30

GitHub Actions run #85 (`46460201462`) completed successfully:
- Isolated Worker tests: 26 passed, 0 failed, including concurrent refresh-token replay and the no-Render/no-scheduled-trigger guard.
- Live Preview tests: 5 passed, 0 failed.
- Live health test waited for version `1.4.1` and `oauthState=ready`; first probe took approximately 16 seconds, then the Preview-local Durable Object responded successfully.
- Live OAuth metadata discovery: both endpoints HTTP 200.
- Live MCP initialize/tools/list: HTTP 200, exactly four expected tools.
- Unauthenticated tools/call: HTTP 401.
- CORS: ChatGPT origin allowed; unknown origin rejected.

The run did not perform authenticated OAuth because the Preview-only `OAUTH_PASSWORD` and `JWT_SIGNING_KEY` have not been set. No Production secret was read or copied. The PR remains open and unmerged.
