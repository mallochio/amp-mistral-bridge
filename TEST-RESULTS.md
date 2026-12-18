# Test results — 2026-12-18

Node 24.24.0, installed Mistral Vibe ACP 3.2.7, pi-mistral-bridge 0.5.0.

- HTTP adapter suite: 7/7 passed, covering authentication, disabled-by-default behavior, models listing, non-stream chat, SSE framing, unknown tool continuation and unsupported multimodal input.
- Real ACP integration: passed under a loopback-only Linux network namespace. The actual ACP subprocess advertised the synthetic model, streamed text, discovered a scoped MCP function, parked an external tool call, resumed after receiving the matching result, and returned final text. The harmless shell command was rejected with `tool_denied` and “Tool execution denied by approval policy”.
- Native tools still appear in the model's offered tool schema despite `disabled_tools`; a single successful permission denial is not a comprehensive sandbox audit.
- Initial attempt was stopped on attempted external Sentry crash reporting; the successful run disabled telemetry and used an isolated network namespace with no external interfaces.

No real Mistral service calls, real user credentials, subscription billing, Amp live requests or deployed Cloudflare containers were tested. Docker and Wrangler were unavailable in the authoring environment.
