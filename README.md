# Cloudflare-hosted MCP Worker

This repository contains the Cloudflare Worker that serves the existing ChatGPT MCP connection.

- MCP endpoint: `/mcp` (Streamable HTTP)
- Health endpoint: `/health`
- OAuth metadata and authorization endpoints remain on this Worker.
- Current MCP tools: `ping`, `cron_list_jobs`, `cron_get_job`, and `cron_get_history`. The optional `server_status` tool appears only when a dedicated Preview VPC Service binding and separate `TERMUX_ADAPTER_TOKEN` are configured.

## Cloudflare-native migration branch

The `cloudflare-native-migration` branch removes the legacy Render wake-up path from the Worker source:

- The `wake_render` MCP tool and its long-polling implementation are removed.
- The `RENDER_HEALTH_URL` Worker variable is removed.
- The Worker no longer calls the Render service.
- The existing public Worker name, URL, MCP route, and OAuth routes are preserved for compatibility.
- The cron-job.org tools remain read-only during transition. They still require `CRON_JOB_ORG_API_KEY` for upstream calls.

No Cloudflare Cron Trigger, KV, or D1 binding is added at this stage. The only recurring task documented in the source audit is a cron-job.org GET ping to the legacy `/health` endpoint every 10 minutes. That keep-alive becomes unnecessary when the legacy service is retired. A scheduled trigger must be added only if the live account inventory identifies a separate recurring workload.

See [docs/CLOUDFLARE_NATIVE_MIGRATION.md](docs/CLOUDFLARE_NATIVE_MIGRATION.md) for the source audit, architecture decision, validation gates, and rollback plan.

See [docs/PREVIEW_AUTHENTICATION_RUNBOOK.md](docs/PREVIEW_AUTHENTICATION_RUNBOOK.md) for the verified Preview-only secret command and the remaining live OAuth/ChatGPT acceptance steps.

## Secrets and deployment safety

- This migration branch uses two separate Preview secrets: `OAUTH_PASSWORD` for the authorization page and `JWT_SIGNING_KEY` for token signatures. It does not read `RELAY_ACCESS_TOKEN`.
- Production `RELAY_ACCESS_TOKEN` and `CRON_JOB_ORG_API_KEY` on `main` remain untouched until the migration and live account inventory are accepted.
- Preview OAuth replay protection and refresh-family revocation use a SQLite-backed Durable Object isolated per Preview. Workers Free limits apply; do not upgrade or enable paid billing.
- Never put secret values in source control, logs, URLs, or chat.
- This branch is not production. Do not merge or deploy it until health, OAuth, MCP protocol, authenticated tool calls, and ChatGPT connector end-to-end tests pass.
- Keep the existing Production deployment and rollback path available until cutover acceptance.


## Optional Termux status backend (Preview only)
- The Worker can expose a single read-only `server_status` tool through a Cloudflare Workers VPC Service binding named `TERMUX_STATUS`.
- The binding is not present in `wrangler.toml` yet because the VPC Service has not been created. Until then, health reports `termuxBackend: not_configured` and the MCP tool list remains the original four cron tools.
- When configured, the Worker sends only `tools/call server_status` to the private adapter, with `MCP-Protocol-Version: 2025-06-18` and a separate Preview-only `TERMUX_ADAPTER_TOKEN`. The adapter exposes only `server_status`; no shell, file, process or mutation tools are routed.
- The internal token must be at least 32 characters and distinct from both OAuth secrets. It is never committed to source control or returned to ChatGPT.
- See `docs/TERMUX_VPC_BINDING_PREVIEW.md`. No Production binding or deployment is part of this step.


## Existing ChatGPT app connection
A private `Cloudflare Cron Inspector` app already exists and its `.mcp.json` points to this Preview Worker's `/mcp` endpoint using Streamable HTTP, OAuth DCR and `offline_access`. Reuse that existing app connection; do not create a second custom MCP connection or change its endpoint. Once the VPC binding and internal token are configured, the Worker will expose `server_status` in `tools/list`. ChatGPT keeps a reviewed/frozen tool snapshot, so refresh the existing app's tool list and review the new action before use. OpenAI's current help documentation says custom MCP connection setup is web-only and plan availability varies; test the existing app on the supported web surface first, then verify whether the existing app can also be invoked from mobile.
