# Test results — 2026-12-18

Node 24.22.1, installed Mistral Vibe ACP 3.2.7, pi-mistral-bridge 0.5.0.

- `npm test`: 7/7 baseline, 9/9 after changes, including optional streaming usage and rejection of invalid budgets and unconfigured models. `node --check worker.mjs` passed. A local mock verified Worker header filtering, body forwarding, container limits and inactivity timeout, without running Cloudflare.
- `ACP_BINARY="$(command -v vibe-acp)" npm run test:real`: the stub observed `max_tokens: 1` on the first agent request, then 387 on all four tool-loop requests and the fresh follow-up. The stub emits fixed responses regardless of cap. Disabling title generation removed separate background requests. The configured 24576/1024 input/output budgets replaced Pi's 128000/8192 fallbacks.
- The HTTP test client reconstructed streamed `mock_lookup` arguments and ID, checked the usage-only frame and `[DONE]`, and returned `fixture-value`. A different thread, modified history and replay each got HTTP 409. The next ACP session's inference request included the system and developer text, tool history, value, prior answer and follow-up question.
- Real ACP integration: passed under a loopback-only Linux network namespace. The actual ACP subprocess advertised the synthetic model, streamed text, discovered a scoped MCP function, parked an external tool call, resumed after receiving the matching result, and returned final text. The harmless shell command was rejected with `tool_denied` and “Tool execution denied by approval policy”.
- Native tools still appear in the model's offered tool schema despite `disabled_tools`; a single successful permission denial is not a comprehensive sandbox audit.
- Initial attempt was stopped on attempted external Sentry crash reporting; the successful run disabled telemetry and used an isolated network namespace with no external interfaces.

No real Mistral service calls, real user credentials, subscription billing, Amp live requests or deployed Cloudflare containers were tested. Docker and Wrangler were unavailable in the authoring environment.

## Vibe tool — 2026-12-19

Node 24.22.1, Mistral Vibe 3.2.7 headless mode, MCP SDK 1.32.3, in an Amp orb under the loopback-only namespace of `test-live/offline.sh`.

- `npm run test:real`: the tool's three tests passed against a scripted local endpoint. With `read` access Vibe answered from a named file, while its calls to `write_file` and `bash` and a read outside the working directory were denied and changed nothing. With `edit` access it wrote a file, and a second call with the returned `session_id` sent the first exchange back to the model. A one-turn limit ended a run with `turn_limit`. A model priced at $1 per million tokens got one call under the default $0 cap and ended with `price_limit`; raising the cap let it finish.
- Probes outside the kept tests, same setup: `process.start` and `bash` were denied when called from Vibe's script tool, the script sandbox has no `fetch`, and a child agent Vibe spawned was denied `bash` as well. `--enabled-tools bash` alone was denied in headless mode; it ran only with the auto-approve policy, and its environment then contained the provider key.
- The forced `VIBE_*` variables showed up in Vibe's own effective configuration: no access outside the working directory, telemetry off (it is on by default), update checks off, no session titles.

No Mistral service, account or key was used, and the tool has not been called from Amp with a real model.
