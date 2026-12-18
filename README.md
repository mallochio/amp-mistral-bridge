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

## Test locally (no account needed)

Requirements: Node 24, Python 3.12 and uv, Linux with unprivileged user/network namespaces. Install genuine Vibe from PyPI, then npm dependencies:

```sh
uv tool install --python 3.12 mistral-vibe==3.2.7
npm ci --ignore-scripts
npm test
ACP_BINARY="$(command -v vibe-acp)" ./test-live/offline.sh
```

The real-harness test starts an isolated home/config and a synthetic local OpenAI-compatible inference endpoint. The script starts a network namespace with only loopback, and enables no external networking; do not run the live test without isolation. Vibe executes actual ACP discovery, prompt, streaming, MCP discovery and tool transport. It does not use actual Mistral inference or account credentials. The fixture emits deterministic model responses and token usage.

## Amp/Puck connection (after permission and hardening)

See [Amp model routing](https://ampcode.com/docs/customize/model-routing). The Worker offers `GET /v1/models` and `POST /v1/chat/completions`. Amp Settings -> Model Routing -> Add Provider -> Custom URL:
- Base URL: deployed worker URL followed by `/v1`
- Format: `chat-completions`
- API Key: a unique gateway bearer secret (not the Mistral credential)
- Refresh Models List; select an actual advertised model. Use Model Metadata Overrides if necessary: set context/output limits based on Vibe's advertised model metadata and enable tools.
- Test Check Access, then select the model for a text thread if available. Puck's exact model selector behavior has not been tested; voice/realtime, images and other APIs are unsupported.

Avoid broad mappings such as `*/*`: preserve your existing Amp connections. The bridge does not change model routing automatically.

## Cloudflare deployment design

The included Worker/Durable Object configuration follows the native Durable Object scheduling policy (public beta; [Cloudflare documentation](https://developers.cloudflare.com/containers/configuration/scheduling-policy/)). It uses a single basic instance and a 120-second inactivity timeout, rather than a permanently running server. Runtime or storage overage can incur charges; [container pricing](https://developers.cloudflare.com/containers/pricing/). The Dockerfile pins Vibe and the JavaScript lockfile; its uv bootstrap image is currently floating. Docker/Wrangler/cloud deployment have not been tested in the authoring environment.

**Do not turn this on yet.** The configuration deliberately ships with `ENABLE_VIBE_ADAPTER=false`. A built-in-tool hardening test showed that even with `disabled_tools`, Vibe 3.2.7 may continue advertising local tools. Production use requires validating permission denials, sandboxing/credential containment, restricting egress, and confirming Mistral's terms for this particular use. No real API key is needed for the offline tests.

Once authorized and hardened, the intended setup is to provision separate random Worker `GATEWAY_TOKEN` and `CONTAINER_TOKEN` secrets and use a **documented Vibe CLI credential** as `MISTRAL_API_KEY` only if Mistral confirms that credential and this deployment mode are appropriate. Never scrape or export browser session tokens. The Worker passes only the container credential and Vibe credential at runtime; no secrets belong in Git, images, or public logs. Review Cloudflare's usage/billing settings and container instance size before deploying.

## Known limitations

- Offline integration tested, not a live Amp/Puck request, model quality, account billing, or deployed container.
- Single user, two in-memory active sessions, 45-second client tool continuation deadline; container restart discards pending turn state. Slow tools/parallel calls need further work. Cache/catalog and fresh ACP startup overhead can be noticeable.
- Text only; no custom response formats, forced tool choice, images, files, audio, reasoning deltas, or full OpenAI API semantics. Sampling options, output-token budgets, and stream usage reporting are not fully implemented.
- Some native Vibe tools remain visible to the model. The adapter configures restricted permissions and an empty local read allowlist, but the prototype is not a security boundary. Do not mount private data, share credentials, or enable public/multi-user service. No secrets in tests.
- Two-level bearer authentication is intended, not a substitute for rate limits, key rotation, authorization, security testing, or account-level usage controls.
- MCP tools run in the actual Amp client, not the container; this means the client must enforce its own approval policies.

## Attribution
The adapter depends on the published pi-mistral-bridge package; upstream code is not vendored. See that package for its Apache-2.0 license, implementation and limitations. Mistral, Vibe, Amp and Cloudflare are independent products; this is an unofficial experimental bridge.
