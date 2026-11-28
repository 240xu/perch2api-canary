# Perch2API

An OpenAI-compatible HTTP gateway in front of **Perch** (`perchai.app`) hosted-model
inference. Point any OpenAI client, SDK, or router (9Router, LiteLLM, one-api, Cartethyia,
OpenWebUI, …) at it and use the Perch account's model access over `/v1/chat/completions`.

No dependencies. Node 22+. ~4,300 lines of `src/`, plus the scripts and the test harness.

```
client ──► Perch2API :8790 ──► https://app.perchai.app/api/perch-terminal/model-call
              │                        │
              │  OpenAI SSE            │  Perch SSE
              └────────────────────────┘
```

> Unofficial, unaffiliated with Perch. It drives your own logged-in account against
> `app.perchai.app`; what you do with that account is your decision and your risk.

> **Rebuilt 2026-11-16:** the prompt layer now sends 275 characters instead of the
> whole operator prompt, the envelope matches a captured official call field for
> field, and the gateway ships risk guards plus a loopback developer panel. Read
> [CANARY.md](CANARY.md) for the measurements behind that, and
> [DEPLOY.md](DEPLOY.md) for the deployment, guards and rollback.

## Why this works (short version)

The Perch desktop app is a thin Electron shell around `https://app.perchai.app`; the real
runtime (agent loop + `model-call` client) ships in both the app's `dist-electron/main.js`
and the `perchai-cli` npm package. Reversing that transport gives exactly one call worth
wrapping:

```
POST https://app.perchai.app/api/perch-terminal/model-call
Authorization: Bearer <supabase access token from cli-auth-session.json>
User-Agent: perchai-cli/<version>
x-perch-locale: en
Accept: text/event-stream

{ "request": { "messages": [...], "tools": [...], "maxTokens": 64 },
  "runId": "<the turn ticket's run id; omitted when there is no ticket>",
  "lane": "chat", "clientSurface": "cli",
  "strictManual": false, "preferredModelId": null, "avoidModelIds": [],
  "attribution": null,                 // an object only when userId AND workspaceId exist
  "resendAfterOutput": true,

  // only with PERCH_SEND_ROOST_EXTRAS (the CLI's --effort):
  "roostModelChoice": "standard" | "standard_max" | "pro" | "pro_max",
  "roostReasoning": true, "effort": { "level": "high", "orchestration": false },
  // only for a pinned model:
  "manualModelOptionId": "<registry option id>" }
```

Stream frames: `reasoning_delta`, `answer_delta`, `tool_call_delta`, `tool_use_end`,
`stream_restart`, `done` (carries `text`, `toolCalls`, `finishReason`, `model`, `usage`).

The full contract, the surface gate, and the plan limits are documented in
[`docs/RE-FINDINGS.md`](docs/RE-FINDINGS.md).

## Quick start

```bash
git clone https://github.com/240xu/perch2api-canary && cd perch2api-canary
npm i -g perchai-cli        # you need your own Perch client for the session
perch login                 # or: node scripts/login.mjs
node src/server.mjs         # http://127.0.0.1:8790
```

That is the whole setup for the default `canary` prompt mode: it sends the 275-character
gate paragraph that ships in `src/perch-prefix.mjs`, so there is nothing to extract first.

The `full` and `full-agents` modes send Perch's *entire* operator prompt instead. That text
is Perch's, so it is not in this repository; derive it from the client you installed:

```bash
# point --cli at the perchai-cli you installed above, not at an npm pack tarball:
# a tarball carries no dependencies, so the CLI cannot start from one
node scripts/extract-prompt.mjs --cli "$(npm root -g)/perchai-cli"
PERCH_PROMPT_MODE=full node src/server.mjs
```

It writes `.perch-prefix.txt` (Ask) and `.perch-prompt-agents.txt` (Agents), both
gitignored. If `npm root -g` does not point at your install, the directory holding
`bin/` and `dist/` for the `perch` you run is the one to pass.

> **Built on [`jawkills/perch2api`](https://github.com/jawkills/perch2api)** (MIT). This
> repository keeps that history and rewrites the prompt layer, the envelope and the guards
> around measurements taken against the official client; see [CANARY.md](CANARY.md) for what
> changed and why. Upstream is unmaintained, so fixes land here.

Without a system message Perch refuses the call with `perch_surface_required`, so the gate
paragraph always travels first. `canary` ships it; `full` needs you to extract yours (above) or
supply it with `PERCH_SYSTEM_PREFIX`.

> **That 275-character paragraph is Perch's text, not this project's.** It is reproduced in
> `src/perch-prefix.mjs` because the gate recognises the content of Perch's own operator prompt,
> and because carrying it is what makes the default mode work with no setup step. The MIT licence
> here does not extend to it and grants no rights over it. If you would rather not run it,
> `PERCH_PROMPT_MODE=full` sends the prompt you extracted yourself, and `off` sends none.

The gateway auto-discovers a logged-in Perch session from, in order:

1. `$PERCH_CLI_AUTH_DIR/cli-auth-session.json`
2. `~/.perch/cli-auth-session.json` (where `perchai-cli` stores it)
3. `%APPDATA%/Perch AI Desktop/cli-auth-session.json` (written by the Desktop app)

If none exists, log in with the same OAuth flow the CLI uses:

```bash
node scripts/login.mjs                       # Google/GitHub PKCE, writes the session file
node scripts/login.mjs --out accounts/acc2.json   # extra account for rotation
```

Verify:

```bash
node scripts/e2e-replay.mjs   # full request path, no account, no network
node scripts/smoke.mjs        # same surfaces against a live account
```

`e2e-replay.mjs` boots the gateway against a scripted local upstream
(`replay-upstream.mjs`) and walks the whole path — session → token refresh →
turn ticket → body → SSE parse → OpenAI translation → eventbus — asserting both
the wire body shape and every failure classification. It needs no account and
makes no outbound connection, so it works even when the account is banned.
`smoke.mjs` is the live gate; it needs a session that Perch will actually serve.

## API

| Route | Purpose |
|---|---|
| `POST /v1/chat/completions` | OpenAI chat completions (streaming + non-streaming, tools supported) |
| `GET /v1/models` | Roost tiers + named model pins |
| `GET /v1/account` | plan, entitlements, usage meter, limits for the active session |
| `GET /v1/sessions` | discovered session files, expiry, in-flight count |
| `GET /health` | liveness, session count, upstream URL |

Auth: set `PERCH2API_KEY` and send `Authorization: Bearer <key>`. Leaving it empty disables the
check entirely — the gateway does not refuse to start — so an empty key is only safe while `HOST`
stays `127.0.0.1`. Bind anything else and the account is open to whoever can reach the port.

```bash
curl -s http://127.0.0.1:8790/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"perch","messages":[{"role":"user","content":"halo"}],"stream":true}'
```

## Model names

Three ways to address a model:

| Form | Example | Behaviour |
|---|---|---|
| Roost tier | `perch`, `perch-standard-max`, `perch-pro`, `perch-pro-max` | Perch resolves the tier to whatever model the plan allows. Always valid. |
| Named pin | `kimi-3`, `deepseek-v4.1-flash-1017`, `claude-opus-5.5`, `gpt-6.1-sol` | Resolved to a registry option id and sent as `manualModelOptionId`, with `strictManual: false`. |
| Raw option id | `wandb-kimi-k2-6` | Passed through verbatim as `manualModelOptionId`. |

Pins are **real**: `manualModelOptionId` with `strictManual: false` selects the model —
`preferredModelId` stays `null` in every capture, pinned or not — and `qwen-3.8-max` is currently
free on Starter, so it serves `Qwen/Qwen3.8-Max`. Models
outside the plan's pool fall back to the account default instead of erroring — check `perch.model`
(the model actually served) and `perch.substituted` to see it:

```json
"perch": { "model": "Qwen/Qwen3.8-Max", "requested": "qwen-3.8-max", "substituted": false, "duration_ms": 1189 }
```

`GET /v1/models` returns 49 entries: 4 tiers + 45 named pins.

## Persona and lanes

Perch attaches its own operator-persona system prompt on the `chat` and `worker`
lanes, and the caller cannot override it (asking the model to drop the persona gets refused).
The `code` lane does not get it: there the only system text is the gate paragraph, and the
caller's own system prompt wins.

The default is `PERCH_LANE=chat`, because that is the lane the official CLI uses and therefore
the one a captured call exercises. Set `PERCH_LANE=code` when you want the persona out of the
way and your caller's system prompt to be the only instruction. Nothing is appended to a caller
who sends no system prompt: the gate paragraph travels alone, and on `chat`/`worker` the server's
own persona still applies.

## Timeouts and long turns

Big agent turns are slow: 50k-token contexts take 20-45 s upstream, and Perch can go
silent for tens of seconds mid-turn. Three layers are handled:

| Layer | Setting |
|---|---|
| Gateway → upstream | `PERCH_TIMEOUT_MS` (default 300 s) |
| Gateway → client | SSE `: keepalive` comment every `PERCH_HEARTBEAT_MS` (default 10 s) while upstream is silent |
| Node HTTP server | `requestTimeout` / `timeout` disabled, so only the upstream timeout governs |

Use `stream: true`. A non-stream request can only answer once the whole turn is done,
so a client read timeout (nginx-style `499`) will cut it no matter what the gateway does.

## Vision

Image parts pass straight through in OpenAI shape — `{"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}` — and the model reads them (verified: 64x64 solid red PNG -> "Red" from `Qwen/Qwen3.8-Max`). Works on the default `chat` lane; set `PERCH_LANE=code` if you want the persona out of the way. A top-level `images[]` array is ignored by the server; only message parts are read. `lane: vision` routes to a different model (`kimi-k2-5`) that returns no assistant text, so it is not used.

## Configuration

| Env | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | `8790` / `127.0.0.1` | Listen address |
| `PERCH2API_KEY` | *(empty)* | Bearer key required from clients |
| `PERCH_APP_URL` | `https://app.perchai.app` | Upstream app origin |
| `PERCH_CLI_AUTH_DIR` | *(unset)* | Directory containing `cli-auth-session.json` |
| `PERCH_SESSION_FILES` | *(unset)* | Comma-separated extra session files for rotation |
| `PERCH_CLI_VERSION` | `unknown` | Version stamped into the `perchai-cli/` User-Agent; set it to the CLI you logged in with |
| `PERCH_LOCALE` | `en` | `x-perch-locale` header (error text language) |
| `PERCH_TIMEOUT_MS` | `300000` | Upstream request timeout |
| `PERCH_MAX_RETRIES` | `2` | Retries for 5xx / timeouts before the first byte |
| `PERCH_EXPOSE_REASONING` | `true` | Emit Perch reasoning deltas as `delta.reasoning_content` |
| `PERCH_DISABLE_THINKING` | `false` | Force `reasoning: { enableThinking: false }` upstream |
| `PERCH2API_LOG` | `true` | Per-request logging |
| `PERCH_LANE` | `chat` | Upstream lane: `chat` (matches the official CLI) or `code` (persona-free) |
| `PERCH_PROMPT_MODE` | `canary` | Which system text leads the turn: `canary`, `canary-merge`, `canary-scrub`, `full`, `full-agents`, `off` |
| `PERCH_ENVELOPE_MODE` | `magpie` | Wire dialect: `magpie` (2.4.114+) or `honeypot` (2.4.108, kept for A/B) |
| `PERCH_TICKET_MODE` | `off` | Turn tickets: `off`, `best-effort` (429 is retried, other failures skip the ticket), `required` |

## Multi-account

Every session file is a slot. The gateway pins a request to the least-busy slot, refreshes
the Supabase token per slot (persisting the rotated refresh token back to the file), and
never shares state between slots.

```bash
node scripts/login.mjs --out accounts/acc1.json
node scripts/login.mjs --out accounts/acc2.json
PERCH_SESSION_FILES=accounts/acc1.json,accounts/acc2.json node src/server.mjs
```

## 9Router / Cartethyia

9Router → **Providers → Add Provider → OpenAI Compatible**:

| Field | Value |
|---|---|
| Base URL | `http://127.0.0.1:8790/v1` |
| API Key | your `PERCH2API_KEY` (or any string when unset) |
| Models | `perch`, `perch-standard-max`, `perch-pro`, `kimi-3`, … |

Any tool that speaks the OpenAI Chat Completions API works the same way — the gateway is
plain HTTP with no vendor headers.

## Limits you inherit from Perch

- **Plan-bound models.** Starter/"pilot" accounts get Roost Standard + Standard Max only.
  `perch-pro` returns HTTP 403 `starter_model_blocked` with the upgrade text (passed through
  verbatim, including `perch.limit`).
- **PT quota.** Inference is metered in Perch credits (`1 PT = $0.001`). `GET /v1/account`
  shows the meter.
- **Surface gate.** Upstream refuses requests that do not look like a Perch turn, and it
  recognises the content rather than the length. The gateway always sends its gate paragraph
  first: `canary` ships one, `full` uses the preamble you extracted to `.perch-prefix.txt`.
  A caller's own system message travels as a second system message, unmodified.
- **Turn tickets are optional, and off by default.** `PERCH_TICKET_MODE=off` sends no ticket;
  `best-effort` mints one and continues without it if minting fails (a 429 is retried with
  backoff); `required` treats a ticket failure as fatal unless the server answers
  `enforced: false`. Minting costs a request against the plan's turn rate limit, which is why
  `off` is the default.

## Layout

```
perch2api-canary/
├── src/
│   ├── server.mjs          HTTP server, routing, chat handlers
│   ├── gateway.mjs         Perch model-call transport + SSE parser
│   ├── openai.mjs          OpenAI <-> Perch translation
│   ├── session.mjs         session discovery, refresh, rotation
│   ├── models.mjs          tier + pin resolution, /v1/models payload
│   ├── perch-prefix.mjs    the system-prompt gate prefix (measured constant)
│   ├── guard.mjs           403 classification, ban check, CLI version check
│   ├── ticket.mjs          turn tickets: fetch, retry, enforced:false policy
│   ├── probe.mjs           one model call, built the way the gateway builds it
│   ├── eventbus.mjs        request/event ring buffers the panel reads
│   ├── panel.mjs           loopback developer panel (HTML + JSON API)
│   ├── config.mjs          env configuration
│   └── model-aliases.json  alias -> registry option id table
├── scripts/
│   ├── login.mjs           PKCE login, writes cli-auth-session.json
│   ├── extract-prompt.mjs  derives the full operator prompt (ask + agents)
│   ├── extract-prefix.mjs  derives just the opening gate paragraph
│   ├── replay-upstream.mjs scripted stand-in for app.perchai.app (records bodies)
│   ├── e2e-replay.mjs      full-path checks against that stand-in, no account needed
│   ├── probe-matrix.mjs    sweeps prompt × envelope × lane against a live account
│   └── smoke.mjs           end-to-end checks against a running instance
└── docs/RE-FINDINGS.md     reverse-engineering report (observed/inferred/unknown)

# `re/` — the extracted artifacts the findings came from — is gitignored: it is
# third-party bundle text, and `probes/extract.cjs` regenerates it from your own
# install of the client.
```

## Status

The request path is verified end to end without an account: `scripts/e2e-replay.mjs`
drives session → token refresh → turn ticket → wire body → SSE parse → OpenAI
translation → eventbus against a scripted upstream, and checks that the body it
sends has the same nine top-level keys, three `request` keys and 275-character
gate paragraph the official client sends — verified against 2.4.134 captures and
re-checked against the 2.4.141 package, where `model-call` is unchanged.

Two details are conditional, and the harness asserts the rule rather than a fixed
count: `runId` is omitted when no turn ticket was minted (the CLI sends
`runId: turn?.runId`, which drops the key), and `attribution` is `null` unless both
`userId` and `workspaceId` are present. Inventing a run id is a tell no Perch client
produces.

What that cannot prove is that Perch answers 200. That needs an account Perch is
willing to serve, and the one on this deployment is banned. The last live run of
`scripts/smoke.mjs` that passed was 2026-10-26; it has not been repeatable since.
