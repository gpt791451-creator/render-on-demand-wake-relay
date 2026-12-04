# Termux VPC Service Binding — Preview-only setup

Status: CODE READY / VPC RESOURCE NOT CREATED / BINDING NOT CONFIGURED.

## Worker contract
- Optional binding name: `TERMUX_STATUS`.
- Internal secret: `TERMUX_ADAPTER_TOKEN` (at least 32 random characters; distinct from `OAUTH_PASSWORD` and `JWT_SIGNING_KEY`).
- External MCP protocol: `2025-06-18`; no MCP session IDs.
- Only tool exposed: `server_status`, with an empty input schema.
- Worker sends `tools/call` only, with `MCP-Protocol-Version: 2025-06-18`, `Accept: application/json, text/event-stream`, and the internal bearer token.
- Adapter's stdio backend protocol is `2025-03-26`; the adapter translates initialize and returns a sanitized timestamp result.
- `shell_status` and all other Termux tools remain excluded.

## VPC Service target
Create a dedicated HTTP VPC Service only after the cloudflared ARM64/QUIC/UDP 7844 test passes:
- Name: `termux-status-preview`
- Type: `http`
- Tunnel: the dedicated Preview-only cloudflared VPC Tunnel
- Host: `127.0.0.1`
- HTTP port: `8765` (or the final isolated adapter port)
- No other port, hostname, subnet or network route.

The adapter must listen only on `127.0.0.1`. The VPC Service routes to this single host/port. The VPC service's configured host/port determine routing; the host in the Worker fetch URL is only the HTTP Host header.

## Wrangler binding snippet — do not apply until Service ID exists
```toml
[[vpc_services]]
binding = "TERMUX_STATUS"
service_id = "<REAL_PREVIEW_VPC_SERVICE_ID>"
remote = true
```

Do not use a fake or placeholder service ID in active `wrangler.toml`. Add the real ID only after the VPC Service is created and reviewed. This binding belongs to the `cloudflare-native-migration` branch/Preview only; never add it to Production/main before separate approval.

## Worker behavior
- If binding or secret is absent, health returns `termuxBackend: not_configured`, tool list remains the four cron tools, and no VPC request is attempted.
- If both are present and the internal token is distinct from OAuth secrets, health reports `ready` and `server_status` appears in `tools/list`.
- Every `server_status` call still requires OAuth.
- Worker forwards only the empty-argument `server_status` call, validates the adapter response ID and exact JSON schema, checks a strict timestamp pattern, and returns only `{status, service, timestamp}`.
- HTTP errors, malformed JSON, extra result fields, wrong IDs, tool errors and invalid timestamps fail closed with generic error messages. No upstream response body or token is exposed.
- No SSE progress or long-lived session is used.

## Acceptance tests
1. No binding/secret: only four existing tools; `termuxBackend=not_configured`.
2. Binding but no token, token too short, or token reused from OAuth: Termux tool remains hidden.
3. Binding + distinct 32+ character token: `server_status` appears.
4. Unauthenticated tool call: HTTP 401; no VPC request.
5. Authenticated tool call: adapter receives exact protocol header and token; Worker returns sanitized timestamp only.
6. Extra arguments: rejected before VPC fetch.
7. Non-200, non-JSON, oversized, wrong JSON-RPC ID, extra result keys, `isError`, or malformed timestamp: fail closed.
8. Existing cron tools and OAuth replay/refresh tests continue to pass.

## Safety
- FREE ONLY. Workers VPC is Open Beta/free, but Worker request and compute quotas still apply.
- No Production binding, secrets, merge or deployment.
- Do not modify the existing Termux MCP/Host Bridge/tunnel-client. The cloudflared process must be a separate supervised Preview tunnel.
- Do not download/install cloudflared or create the VPC resource until the platform test plan is separately authorized.


## Existing ChatGPT app connection
A private `Cloudflare Cron Inspector` app already exists and its `.mcp.json` points to this Preview Worker's `/mcp` endpoint using Streamable HTTP, OAuth DCR and `offline_access`. Reuse that existing app connection; do not create a second custom MCP connection or change its endpoint. Once the VPC binding and internal token are configured, the Worker will expose `server_status` in `tools/list`. ChatGPT keeps a reviewed/frozen tool snapshot, so refresh the existing app's tool list and review the new action before use. OpenAI's current help documentation says custom MCP connection setup is web-only and plan availability varies; test the existing app on the supported web surface first, then verify whether the existing app can also be invoked from mobile.


## Execution update — 2026-12-04

The following Preview-only resources have now been created:
- Cloudflare Tunnel: `termux-workers-vpc-preview`
- Tunnel ID: `f90b2a7d-ed1b-4bc1-8e51-0665d7eb742d`
- VPC Service: `termux-status-preview`
- VPC Service ID: `01a23efd-9ad5-7aa1-86e9-6124b2972028`
- VPC Service target: HTTP to `127.0.0.1:8765` through the dedicated tunnel.
- Preview branch binding was added to `wrangler.toml` in commit `80227de191033468f75b79dd993b0ae9df8fa52e`; PR #1 remains open and unmerged.

Validation:
- GitHub Actions run #103 (`47255908899`) completed successfully. The isolated Worker suite and the existing live Preview smoke-test job passed.
- The Cloudflare PR bot has not yet posted a new Preview deployment record for commit `80227de`; its latest visible deployment comment still references commit `3e3b81c`. Do not claim the new binding has been deployed to Preview until that record or a direct deployment check confirms it.
- The cloudflared binary is downloaded and checksum-verified, but the separate PRoot wrapper has not been made executable because the shell's one-time approval gate requires direct confirmation.
- No cloudflared tunnel process or adapter listener is running. No Preview secrets have been created. Consequently `server_status` is not yet available through ChatGPT.
- Existing Termux MCP, Host Bridge and tunnel-client remain untouched. Shell has been returned to SAFE. No Production merge/deploy or secret changes occurred.

Next execution gates:
1. Complete the one-time approved wrapper permission change and start the dedicated tunnel; verify QUIC connectivity and process supervision.
2. Start the isolated stateless adapter on loopback port 8765 with the attested backend hash and only `server_status`.
3. Configure three distinct Preview-only values (`OAUTH_PASSWORD`, `JWT_SIGNING_KEY`, `TERMUX_ADAPTER_TOKEN`) through the protected Wrangler Preview secret workflow. Never read or disclose Production secrets.
4. Verify a successful Cloudflare Preview deployment containing the real VPC binding, then test authenticated `server_status` end-to-end.
5. Refresh the existing ChatGPT app tool snapshot and test on web. Production remains separately gated.
