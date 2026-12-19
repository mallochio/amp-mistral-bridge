# amp-mistral-bridge

Experimental, single-user OpenAI Chat Completions adapter for Amp/Puck using the actual Mistral Vibe ACP harness and the published Apache-2.0 [pi-mistral-bridge](https://www.npmjs.com/package/@anierbeck/pi-mistral-bridge) provider implementation.

**Not a production-ready provider.** The adapter is disabled by default. No Mistral credentials, Amp settings, or Cloudflare resources are included or changed. Familiarity with a third-party ACP client does not establish that Mistral permits exposing the subscriber harness as a generic model API, or that usage will be charged to Vibe rather than API allowance. Obtain written confirmation before using a subscription with this arrangement.

## Architecture

```text
Amp/Puck (Chat Completions) -> HTTPS Worker (private bearer token)
    -> one Durable Object -> demand-start Cloudflare Container
        -> Node adapter -> pi-mistral-bridge 0.5.0
            -> genuine vibe-acp 3.2.7 via stdio
            -> Vibe provider configured by the account owner
        <- scoped local MCP function bridge for client tools
```

The Worker is only an authenticated transport. A normal inference request starts an isolated bridge session in a temporary directory. If Vibe requests a client function, the Node adapter exposes an OpenAI tool call with a new random ID, parks the running ACP prompt, and waits for the matching tool result. It checks the echoed transcript, model and tool definitions. If a pending call is lost or expires, the adapter returns HTTP 409 rather than replaying a tool. An independent user turn uses a fresh ACP session with the supplied history.

The upstream provider guide describes an unscoped namespace. Vibe 3.2.7 actually publishes per-session namespaces such as `mcp_pi_1`. The adapter adds a discovery instruction: use `search_tool_functions` (best_match, details) and then the exact discovered TypeScript path.

## Vibe as a tool (no host)

`src/vibe-tool.mjs` is a second, simpler way to reach Vibe from Amp: a local MCP server with one tool, `vibe`, that runs a single task in Vibe's headless mode (`vibe --prompt-file ... --output json`) on the machine or orb the thread already uses. Amp's own model stays in charge and delegates a task to Vibe, so nothing needs a public address, a relay token or a container. It does not make Vibe the model of a Puck conversation; only the hosted adapter below does that.

The simplest way to use it is the Amp skill `running-mistral-vibe`. Its source is `skill/SKILL.md`, and `npm run build:skill` writes the installable skill to `dist/running-mistral-vibe/`: the instructions plus the server bundled into one file with esbuild, so the machine that runs it needs Node and Vibe but no checkout and no `npm install`.

```sh
npm ci --ignore-scripts && npm run build:skill
amp skill add dist/running-mistral-vibe --global   # this machine only
```

To have it in every thread, including new orbs, copy `dist/running-mistral-vibe/` into the personal skills repository (`amp clone user-skills`) and push. Amp starts the server when it discovers the skill and shows the `vibe` tool once the skill is loaded. The server reads `MISTRAL_API_KEY` from the thread's environment: a personal Amp secret of that name in orbs, or the shell that started Amp on a local machine. Vibe itself is installed with `uv tool install --python 3.12 mistral-vibe==3.2.7`; the skill tells the agent to do that when the first call reports it missing. Keep `--python 3.12`: Vibe 3.2.7 ships prebuilt packages for Python 3.12 and later only, and on an older Python `uv` builds it from source, which took 6 minutes 44 seconds in a fresh orb against 2 seconds with the flag.

To run the server from a checkout instead, run `npm ci --omit=dev --ignore-scripts` and add it to Amp's settings:

```json
"amp.mcpServers": {
  "vibe": {
    "command": "node",
    "args": ["/absolute/path/to/amp-mistral-bridge/src/vibe-tool.mjs"],
    "env": { "MISTRAL_API_KEY": "${MISTRAL_API_KEY}" }
  }
}
```

The tool takes `prompt`, `access` (`read` or `edit`), `workdir`, `session_id` to continue an earlier call, and `max_turns`. It returns Vibe's final text, the session ID, token usage, Vibe's own cost figure, and an `outcome` that names the limit when one ended the run (`turn_limit`, `price_limit`, `token_limit`).

What the server enforces on every run:

- Vibe gets an explicit tool allowlist: `read_file` for `read`, plus `write_file` and `edit` for `edit`. Headless Vibe denies every other tool call, including `bash`, background processes, and calls made from its script tool or by child agents it starts. There is no shell access: Vibe runs `bash` only under full auto-approval, and that shell's environment holds the provider key. Vibe's tool-search and script tools still start, but each tool call a script makes goes through the same allowlist. `read_file` on a directory returns its listing, so Vibe can list directories inside the working directory; it cannot search file contents, so the caller names the files.
- The working directory must be inside the server's root (`VIBE_TOOL_ROOT`, default the directory the server starts in), and Vibe is refused access outside it.
- Vibe starts with a short list of environment variables (`PATH`, `HOME`, `VIBE_HOME`, locale, `TMPDIR`, `MISTRAL_API_KEY`, and any named in `VIBE_TOOL_PASS_ENV`), so other tokens in the server's environment do not reach it. Telemetry, update checks, session titles and auto-approval are switched off whatever the user's Vibe configuration says.
- Limits per call: `VIBE_TOOL_MAX_TURNS` (12 model calls), `VIBE_TOOL_MAX_TOKENS` (200,000), `VIBE_TOOL_TIME_LIMIT` (300 seconds) and `VIBE_TOOL_MAX_PRICE` (0 dollars). Vibe prices calls from the model's list price, so with the default of 0 a model that has a price gets one call and then stops with `price_limit`. With the one Mistral API key tested, Vibe reported a cost of 0 for every call to `mistral-large-4-0`, so the default did not stop any run; if a key makes Vibe report a cost, set `VIBE_TOOL_MAX_PRICE` to a per-call ceiling. A reported cost of 0 is Vibe's own figure, not a bill: whether Mistral counts these calls against a Vibe allowance or as API usage was not checked. None of these limits is a billing cap: only the Mistral account's own settings decide what can be charged.

Files Vibe reads go to the configured model provider. The tool has run against Mistral from an Amp orb, both directly and through the skill; `TEST-RESULTS.md` lists what was checked.

## Test locally (no account needed)

Run the HTTP tests and Worker syntax check locally with Node 24 before pushing. GitHub Actions no longer runs them on pushes or pull requests.

```sh
npm ci --ignore-scripts
npm run check
```

The separate ACP integration test requires Python 3.12, uv and Linux with unprivileged user/network namespaces:

```sh
uv tool install --python 3.12 mistral-vibe==3.2.7
ACP_BINARY="$(command -v vibe-acp)" npm run test:real
```

The same command runs the tool's tests in `test-live/vibe-tool.test.mjs`, which drive the MCP server through a real client and a real `vibe` binary. The real-harness test starts an isolated home/config and a synthetic local OpenAI-compatible inference endpoint. The script starts a network namespace with only loopback, and enables no external networking; do not run the live test without isolation. Vibe executes actual ACP discovery, prompt, streaming, MCP discovery and tool transport. It does not use actual Mistral inference or account credentials. The fixture emits deterministic model responses and token usage.

## Amp/Puck connection (after permission and hardening)

1. Verify a tool-capable model ID from authenticated `GET /v1/models` and its limits independently against the provider and Vibe config. Pi can substitute 128000/8192 even for a 32768/1024 model. Set the non-secret Worker variable `BRIDGE_MODEL_LIMITS` to a JSON **string** keyed by exact ACP IDs. The offline example is `{"local-test":{"max_input_tokens":24576,"max_output_tokens":1024}}`. Reserve room for Vibe instructions, tools and generation. Unconfigured IDs are marked unavailable for tools and cannot run. Only use verified live values for live routing.
2. In personal [Model Routing](https://ampcode.com/docs/customize/model-routing), add a separate inactive Custom URL connection. Use the HTTPS Worker base ending in `/v1`, format `chat-completions` (Amp appends `/chat/completions`) and enter only the gateway secret in the masked API key field. Amp sends it as a bearer token. Refresh Models List calls `/v1/models` and can start the container.
3. Use exactly `custom/puck-vibe-acp-4c77 -> local-test`, replacing only `local-test` with the verified provider ID. Do not select a suggested existing model or wildcard. For deterministic discovery, set the connection's `modelMetadataOverlays` entry for `custom/puck-vibe-acp-4c77` to `{"maxInputTokens":24576,"maxOutputTokens":1024,"toolCall":true,"supportsImageInput":false,"reasoning":false}` with the same replaced limits. Amp needs both limits and tool support to offer an unknown model under Other Models.
4. Only after approval, use Check Access on that exact mapping (a **live one-token inference request**), then activate only this connection. Select it in one [Puck conversation's composer](https://ampcode.com/docs/model-selector), leaving defaults, speed and priorities alone. Verify a harmless time lookup and a follow-up asking for the returned value. Correlate both turns with `x-amp-thread-id`, the bridge tool call and the returned result. Check Access, selector visibility and synthetic tests alone do not prove Puck works.

## Authentication and billing

[Mistral documents ACP clients](https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides) and account or API-key authentication. This does not specifically authorize a hosted Chat Completions relay. [EEA consumer terms](https://legal.mistral.ai/terms/eu-consumers-terms-of-service) exclude APIs and Studio and restrict third-party access. [Commercial terms §2.2](https://legal.mistral.ai/terms/commercial-terms-of-service) restrict key transfers, Vibe integrations offered to third parties and granting third-party access. Confirm the applicable agreement and get written permission for subscription use here, including the hosting arrangement and billing classification. This container supports API-key authentication only.

[Mistral billing](https://docs.mistral.ai/admin/billing-usage/subscriptions) assigns third-party tools and harnesses to API usage. Pro and Team have separate Vibe and API allowances. Budget for API usage and possible prepaid overage with pay-as-you-go enabled; otherwise usage can stop. With an eligible account, an API key **inside Vibe** retains ACP, Vibe prompts and MCP discovery. Direct Amp-to-Mistral API routing skips that harness. A tool turn may trigger several billable inferences. The example disables background session titles.

## Cloudflare deployment design

One named Durable Object starts a Basic container on demand under the [Durable Object scheduling policy](https://developers.cloudflare.com/containers/configuration/scheduling-policy/). [Cold starts](https://developers.cloudflare.com/containers/concepts/architecture/) often take 1–3 seconds plus application work; the Worker polls readiness up to 100 times at 300 ms intervals. Vibe discovery and process startup add latency even when warm. The container stops after 120 seconds of DO inactivity. Memory and disk bill through that idle period. A restart loses parked prompts even if the DO name stays the same.

[Workers Paid ($5/month)](https://developers.cloudflare.com/containers/platform/pricing/) includes 25 GiB-hours memory, 375 active vCPU-minutes and 200 GB-hours disk per month. Basic provisions 1 GiB, ¼ vCPU and 4 GB: 25 running hours reach the memory allowance and use 100 GB-hours disk, assuming no other consumption. Additional GiB-seconds cost $0.0000025, active vCPU-seconds $0.000020 and GB-seconds $0.00000007. Worker, DO, logging and regional egress charges can also apply. No account usage or deployment was checked. The Dockerfile pins Vibe and npm dependencies but uses a floating uv bootstrap image.

The Worker reserves runtime before it forwards a request: 5.5 minutes from the request (startup, the adapter's request deadline and the idle tail), with overlapping requests paying only for the extension. It refuses requests past 20 reserved hours or 10,000 requests in a UTC calendar month, and a Durable Object alarm destroys the container when the reservation ends. `GET /admin/usage` reports the reservation, and `POST /admin/stop` and `POST /admin/resume` pause and resume the bridge; all three need a separate `ADMIN_TOKEN`. The container starts with `enableInternet: false`. Its only outbound route is an intercept for `api.mistral.ai` that allows `GET /v1/models` and `POST /v1/chat/completions`, adds the real key inside the Worker and refuses redirects, so the container never receives `MISTRAL_API_KEY`. These controls ran only against in-memory bindings in `test/worker.test.mjs`, not on Cloudflare, and the reservation is the Worker's own bookkeeping, not a Cloudflare billing cap.

**Do not turn this on yet.** The configuration deliberately ships with `ENABLE_VIBE_ADAPTER=false`. A built-in-tool hardening test showed that even with `disabled_tools`, Vibe 3.2.7 may continue advertising local tools. Production use requires validating permission denials, sandboxing/credential containment, restricting egress, and confirming Mistral's terms for this particular use. No real API key is needed for the offline tests.

Once authorized and hardened, the intended setup is to provision separate random Worker `GATEWAY_TOKEN`, `CONTAINER_TOKEN` and `ADMIN_TOKEN` secrets (the Worker refuses to run unless all four secrets differ) and use a **documented Vibe CLI credential** as `MISTRAL_API_KEY` only if Mistral confirms that credential and this deployment mode are appropriate. Never scrape or export browser session tokens. The Worker passes only the container credential to the container at runtime and keeps the Vibe credential in the egress intercept; no secrets belong in Git, images, or public logs. Review Cloudflare's usage/billing settings and container instance size before deploying.

## Known limitations

- Offline integration tested, not a live Amp/Puck request, model quality, account billing, or deployed container.
- Single user, two in-memory active sessions, 45-second client tool continuation deadline; container restart discards pending turn state. Slow tools/parallel calls need further work. Cache/catalog and fresh ACP startup overhead can be noticeable.
- Text only; no custom response formats, forced tool choice, images, files, audio, reasoning deltas or sampling controls. `max_tokens` or `max_completion_tokens` caps each Vibe agent inference, not the sum across a turn. A continuation inherits the cap and cannot change it. `stream_options.include_usage` reports Pi usage, not a billing ledger. Input limits guide Amp, not a server tokenizer. Pi can truncate long history (200,000 characters) and tool results.
- Some native Vibe tools remain visible to the model. The adapter configures restricted permissions and an empty local read allowlist, but the prototype is not a security boundary. Do not mount private data, share credentials, or enable public/multi-user service. No secrets in tests.
- Two-level bearer authentication is intended, not a substitute for rate limits, key rotation, authorization, security testing, or account-level usage controls.
- MCP tools run in the actual Amp client, not the container; this means the client must enforce its own approval policies.

## Attribution
The adapter depends on the published pi-mistral-bridge package; upstream code is not vendored. See that package for its Apache-2.0 license, implementation and limitations. Mistral, Vibe, Amp and Cloudflare are independent products; this is an unofficial experimental bridge.
