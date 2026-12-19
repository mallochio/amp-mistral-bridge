# Test results — 2026-12-18

Node 24.22.1, installed Mistral Vibe ACP 3.2.7, pi-mistral-bridge 0.5.0.

- `npm test`: 7/7 baseline, 9/9 after changes, including optional streaming usage and rejection of invalid budgets and unconfigured models. `node --check worker.mjs` passed. A local mock verified Worker header filtering, body forwarding, container limits and inactivity timeout, without running Cloudflare.
- `ACP_BINARY="$(command -v vibe-acp)" npm run test:real`: the stub observed `max_tokens: 1` on the first agent request, then 387 on all four tool-loop requests and the fresh follow-up. The stub emits fixed responses regardless of cap. Disabling title generation removed separate background requests. The configured 24576/1024 input/output budgets replaced Pi's 128000/8192 fallbacks.
- The HTTP test client reconstructed streamed `mock_lookup` arguments and ID, checked the usage-only frame and `[DONE]`, and returned `fixture-value`. A different thread, modified history and replay each got HTTP 409. The next ACP session's inference request included the system and developer text, tool history, value, prior answer and follow-up question.
- Real ACP integration: passed under a loopback-only Linux network namespace. The actual ACP subprocess advertised the synthetic model, streamed text, discovered a scoped MCP function, parked an external tool call, resumed after receiving the matching result, and returned final text. The harmless shell command was rejected with `tool_denied` and “Tool execution denied by approval policy”.
- Native tools still appear in the model's offered tool schema despite `disabled_tools`; a single successful permission denial is not a comprehensive sandbox audit.
- Initial attempt was stopped on attempted external Sentry crash reporting; the successful run disabled telemetry and used an isolated network namespace with no external interfaces.

No real Mistral service calls, real user credentials, subscription billing, Amp live requests or deployed Cloudflare containers were tested. Docker and Wrangler were unavailable in the authoring environment.
