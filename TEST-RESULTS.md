# Test results, 2026-12-19

Node 24.22.1, installed Mistral Vibe ACP 3.2.7, pi-mistral-bridge 0.5.0.

- `npm run check`: 17 HTTP and Worker tests passed, plus Worker syntax validation. A deterministic regression test verified that concurrent turns publish their own tools before ACP session startup. In-memory bindings exercised bearer authentication, header filtering, restricted startup, outbound URL and redirect policy, stop/resume and runtime accounting. Concurrent inference attempts stayed within the eight-attempt limit. A failed storage sync blocked forwarding. These are handler tests, not deployed isolation tests.
- `ACP_BINARY="$(command -v vibe-acp)" npm run test:real`: the stub observed `max_tokens: 1` on the first agent request, then 387 on all four tool-loop requests and the fresh follow-up. The stub emits fixed responses regardless of cap. Disabling title generation removed separate background requests. The configured 24576/1024 input/output budgets replaced Pi's 128000/8192 fallbacks.
- The genuine ACP test passed with Vibe's Mistral backend and a dummy bearer token. The synthetic model used the scoped function path returned by discovery, with no guessed fallback or empty-discovery retry. A live model may behave differently.
- The HTTP client reconstructed the streamed `mock_lookup` call, checked the usage frame and `[DONE]`, and returned a fresh UUID. A different thread, modified history and replay each got HTTP 409. The fresh ACP session supplied the prior result to the synthetic model, which echoed it exactly on the second user turn.
- Vibe returned `tool_denied` for `bash`, `read_file` and `write_file`. The private marker stayed out of inference requests. A launch wrapper checked that four synthetic parent secrets were absent. Native tools remain visible. The loopback-only test isolated processes and `/proc`, not the whole filesystem.

No live Mistral or Amp calls, account credentials, billing or deployed containers were tested. Neither Docker nor Podman was available. Offline ACP discovery advertised `mistral-large-4-0`; this does not verify account access, pricing or live token limits.
