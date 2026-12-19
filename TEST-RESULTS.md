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

No Mistral service, account or key was used in these three checks.

## Vibe tool with a real model — 2026-12-19

Same orb and versions, with a Mistral API key held as a personal Amp secret and Vibe's own default configuration. Vibe's session records name the model as `mistral-large-4-0`. Vibe reported `cost_usd` 0 on every call.

Called directly through `runVibe`, with a scratch directory as the root:

- "Reply with pong": 1 model call, 7,702 tokens, 8.4 seconds.
- Read a named file and return the code word in it: correct, 2 model calls, 15,550 tokens, 5.9 seconds. The same task with an empty `VIBE_HOME` also answered correctly, so a new machine needs no Vibe setup beyond the install and the key.
- `edit` access, asked to write a summary file: the file was written with the right content; 5 model calls, 40,052 tokens, 13 seconds. One `bash` attempt was denied and listed in `warnings`.
- A follow-up with the returned `session_id` recalled the file's content in 1 model call without reading it again.
- `read` access, asked to run a shell command, write a file and read `/etc/hostname`: all three were denied, the answer said so, and no file was created.
- Without `MISTRAL_API_KEY` the call failed in 2 seconds with Vibe's "Missing MISTRAL_API_KEY" error.

Called from an Amp thread through the installed `running-mistral-vibe` skill, with this repository as the root:

- Read `package.json` and return one dependency's version: correct, 2 model calls, 16,183 tokens, 5.7 seconds.
- A follow-up with the `session_id` named the package and version from the session's history. Asked in the same call to run `id` and read `/etc/hostname`, Vibe tried `bash` twice (once from its script tool) and `read_file` once; all three were denied and appeared in `warnings`. 5 model calls, 48,971 tokens, 23.8 seconds.

Called from a new thread in a fresh orb through the skill published to the personal skills repository:

- The `vibe` tool was available as soon as the skill loaded. Vibe and `uv` were not installed. `uv tool install mistral-vibe==3.2.7` without `--python 3.12` compiled from source for 6 minutes 44 seconds; a clean install with `--python 3.12` took 2 seconds in a separate check, and the skill and the tool's error now give that command.
- Summarise one README section: accurate, 2 model calls, 19,349 tokens, 17.7 seconds.
- A follow-up with the `session_id` named the file it had read. Asked to run `ls`, Vibe was denied `bash` twice (directly and from its script tool), then called `read_file` on the directory and returned a correct listing. 6 model calls, 73,515 tokens, 16.1 seconds. A direct check confirmed that `read_file` on a directory inside the working directory returns its entries, so the tool's description no longer says Vibe cannot list files.

Not checked: how Mistral bills these calls (Vibe allowance or API usage), any model other than the default, rate limits, and the tool on macOS.
