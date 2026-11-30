# S02: the subscription token through the metering proxy (issue #1)

**Date:** 2026-11-30. **CLI:** Claude Code 2.1.332 (macOS, arm64). **Auth:** the owner's `claude setup-token` token in
`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` unset. **Cost:** 6 Haiku calls of about 18k context tokens each (mostly
cache reads). **Code:** `spikes/s02-subscription-proxy/` (`run.sh`, `proxy.mjs`). No bodies were stored, only shapes,
headers and usage fields.

Setup: a recording reverse proxy on `ANTHROPIC_BASE_URL` forwarding to `api.anthropic.com`, plus an HTTP CONNECT proxy
set as `HTTPS_PROXY`, so any direct connection that bypasses the base URL shows up as a `host:port` line.

| Phase | Env | Result |
|---|---|---|
| A | defaults | works; **4 direct connections** (3× `api.anthropic.com:443`, 1× `http-intake.logs.us5.datadoghq.com:443`) besides the proxied call |
| B | `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1`, `ANTHROPIC_CUSTOM_HEADERS="x-sbrain-session: …"` | works; **zero direct connections**; the custom header arrives at the proxy |
| C | as B, but the session id as a base-URL path prefix (`…/s/<id>`) | works; the CLI keeps the prefix (`POST /s/<id>/v1/messages?beta=true`) |

## Findings

1. **OAuth through a base URL works.** The token travels as `Authorization: Bearer sk-ant-oat01-…` on
   `POST /v1/messages?beta=true`, and the proxy passes it through unchanged (D-113). That is the only endpoint the CLI
   sends to the base URL, as in S01. With the non-essential variables set, the CLI makes no direct call at all, in
   OAuth mode too. No OAuth profile, usage or refresh call was seen. A `setup-token` token is long-lived, so there
   is nothing to refresh.
2. **Session attribution: both mechanisms work.** Use the header (`ANTHROPIC_CUSTOM_HEADERS="x-sbrain-session: <key>"`),
   because it keeps the base URL identical for every session. The proxy strips it before forwarding. The path prefix
   is the fallback.
3. **Plan-window signals come on every response**, as `anthropic-ratelimit-unified-*` headers:
   - `status` (`allowed`) and `representative-claim` (`seven_day`): the window that currently binds;
   - `7d-utilization` (`0.14`), `7d-status` and `7d-reset` (a unix timestamp). No `5h-*` headers appeared in this
     snapshot. The assumption is that they show up when the 5-hour window is the one closer to binding [UNVERIFIED];
   - `reset` and `fallback-percentage` (`0.5`);
   - `overage-status: rejected` and `overage-disabled-reason: org_level_disabled`: there is no paid overage on this
     account, so hitting the limit means requests stop.

   **Consequence for D-104:** the proxy doesn't need to guess the plan's size. It records the utilization from each
   response (latest value per window, plus its reset time) and sheds system-initiated work by thresholds on it. Its
   own token ledger is used for attribution: which agent or mission spends how much.
4. **Usage per request** comes in the SSE stream (`message_start` and `message_delta`): `input_tokens`,
   `cache_creation_input_tokens` (here all `ephemeral_1h`), `cache_read_input_tokens`, `output_tokens` with
   `output_tokens_details.thinking_tokens`, plus `service_tier`. **The response is compressed**: the proxy has to
   decompress a copy (gzip/br) to read it, while forwarding the original bytes.
5. **The fixed cost of a session turn is large.** A one-word answer still costs about 18k context tokens (system
   prompt plus tools). It is cached after the first call (cache reads of about 11–18k), so the plan draw is
   dominated by how often sessions start and how long they run, not by short answers. Long-lived sessions (D-120)
   amortize it.
6. `max_tokens` is sent as 128000 by default. The proxy can't use it to estimate a reservation; reserve from the
   scope's recent average instead.

## Decisions it feeds

- **#7 metering proxy:** allowlist `POST /v1/messages` (and `/v1/messages/count_tokens`, unused); session attribution
  by `x-sbrain-session`, stripped before forwarding; auth passthrough; decompress a copy to read usage; record
  `unified-*` headers into a plan-window table; 503 on halt or when the scope's budget is spent.
- **Session env (§5.2):** the three non-essential variables are mandatory, because they are what removes the direct
  connections (and Datadog). The contract test asserts "zero direct connections".
- **Still open:** the `5h-*` headers (look for them in the M0 week of real use); behaviour at `status != allowed`
  (we'll observe it, never provoke it).
