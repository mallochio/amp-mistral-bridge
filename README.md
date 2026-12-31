# amp-mistral-bridge

Use the models of a Mistral Vibe subscription in Amp, billed to the Vibe allowance and never to a Mistral API key. A Cloudflare Worker serves an OpenAI Chat Completions endpoint; behind it, an on-demand Cloudflare Container runs the genuine Mistral Vibe CLI over its agent protocol (ACP) and translates each request and its tool calls.

```
Amp ──JWT──▶ Worker (checks Amp's token) ──▶ Durable Object ──▶ Container: server.mjs ⇄ Vibe ACP ──▶ Mistral
                                                  ▲  encrypted sign-in                   │ egress only via the Worker's allowlist
                                                  └──────────── each refresh ─────────────┘
```

## How it works

- **Only the owner's Amp connection gets in.** Amp sends a short-lived RS256 token (workload identity federation). `auth.mjs` checks the signature against Amp's published keys, the issuer, the audience (this Worker's origin), the owner's subject, the expiry and `token_use`, before anything can wake the container. Only `GET /v1/models` and `POST /v1/chat/completions` are served. Amp's token never reaches the container, which gets a random bearer token per start.
- **Only the subscription is used.** `container/guard.py` runs before Vibe and refuses to start unless Vibe's sign-in is the subscription (OIDC) sign-in in a dedicated file store, with no API key, no Vibe `.env`, only first-party Mistral providers, and exactly the approved Vibe version. There is no API-key fallback.
- **Models come from Vibe.** The guard fetches the model catalog Vibe uses for the signed-in account and writes the models the plan covers, with Vibe's context limits. Models locked behind another plan are left out. `/v1/models` returns exactly those.
- **The sign-in survives the container sleeping.** Mistral rotates the refresh token every time Vibe refreshes (about every 15 minutes of use). The container sends Vibe's sign-in files to the Durable Object whenever Vibe rewrites them, and after each request. The Durable Object stores them encrypted with AES-GCM under the `STATE_KEY` secret and hands them back when it starts the container. Keep exactly one copy of a sign-in: a stale copy elsewhere must never be used or signed out with `vibe logout`, because that would revoke the live one.
- **Outbound traffic is limited.** The container starts without Internet access. Its HTTP and HTTPS go through the Worker's `Egress` entrypoint, which allows only Mistral's API, sign-in, console and Vibe config hosts, plus PyPI for Vibe updates.
- **Vibe stays warm and the container sleeps when idle.** One Vibe process serves all turns and is recycled after 32 turns, once idle. The container stops 10 minutes after the last request (a cold start takes about 30 seconds). Vibe's own tools are disabled and any permission request is denied. Its prompt uses Vibe's minimal system prompt, which saves about 1,400 prompt tokens per request; the remaining ~6,200 come from Vibe's built-in harness.
- **Tool calls work as in OpenAI's API.** Client tools from the request are offered to Vibe through a per-request local MCP server. When Vibe calls one, the response ends with `tool_calls`; the continuation request with the tool result starts a fresh Vibe session from the full message history, so it needs no earlier session and no tool runs twice. Two turns run at once; further requests queue for up to 170 seconds before getting HTTP 429.
- **Monthly hours are capped.** The Durable Object counts container running time per calendar month (UTC) and refuses requests with HTTP 429 once `MONTHLY_HOURS` is reached.

## Cost

Container time is billed only while it runs: memory and disk by the provisioned size (0.5 vCPU, 640 MiB, 2 GB), CPU by actual use. With Overleaf's container using about 3 GiB-hours of memory and 11 GB-hours of disk a month, the Workers Paid plan's included 25 GiB-hours, 200 GB-hours and 375 vCPU-minutes cover about 35 running hours. At the cap of 150 hours a month, the extra is about 72 GiB-hours of memory ($0.65) and 111 GB-hours of disk ($0.03), and CPU stays within the included minutes (an idle container uses about 0.001 vCPU, a turn about half a CPU-second). That is about $0.67 above the $5 plan, below the $1 target. Change `MONTHLY_HOURS` in `wrangler.jsonc` to move the cap.

## Deploy

Needs Node 24, Docker and Wrangler logged in to the account. Run the checks with `npm test`.

1. `npx wrangler deploy` builds the container image (`container/Dockerfile`) and deploys the Worker `amp-vibe` on the account's `workers.dev` address.
2. Set the secrets with `npx wrangler secret put <NAME>`:
   - `AMP_SUBJECT`: the `sub` Amp shows in the Custom URL connection's workload identity setup, such as `model-provider:user:<id>`.
   - `STATE_KEY`: a random 256-bit key, for example from `openssl rand -base64 32`.
3. Move in a subscription sign-in (below).
4. In Amp, add a Custom URL connection with the Chat Completions format, base URL `https://amp-vibe.<subdomain>.workers.dev/v1` and **Workload Identity Federation**, then run Check Access.

### Move in a sign-in

Sign in once on any machine with Vibe's official device flow, in a folder used for nothing else, and choose the subscription sign-in, not an API key:

```sh
export VIBE_HOME="$(mktemp -d)" VIBE_TOKEN_STORE=file
HOME="$VIBE_HOME" VIBE_CLI_OIDC_FLOW=device uvx --from mistral-vibe vibe --setup
python3 -c 'import base64,json,os,sys; h=os.environ["VIBE_HOME"]; sys.stdout.write(base64.b64encode(json.dumps({n: open(f"{h}/{n}").read() for n in ("oidc_tokens.json","auth_mechanism.json")}).encode()).decode())' | npx wrangler secret put SEED_SIGN_IN
rm -rf "$VIBE_HOME"   # delete the local copy; do not run vibe logout
```

The next container start stores the seed encrypted and uses it from then on. Delete the secret afterwards with `npx wrangler secret delete SEED_SIGN_IN`. A seed is applied only once, so a forgotten secret can't roll the sign-in back.

## Updates and rollback

Once a day, a request checks PyPI for a newer stable `mistral-vibe`. A newer version becomes the candidate for the next cold start, so a running request is never interrupted. At that start the container installs the candidate, and the Durable Object approves it only after it passes the guard and Vibe starts and lists models, none of which uses allowance. If the candidate fails, it is marked rejected and the last approved version starts instead. The Docker image bakes in a known-good version as the final fallback.

To roll back, set `VIBE_PIN` in `wrangler.jsonc` (or in the dashboard under the Worker's variables) to a version such as `3.2.10` and deploy; the next cold start uses only that version. Clear it to resume automatic updates. To move the baked version, change `VIBE_VERSION` in `container/Dockerfile` and deploy. A deploy doesn't restart a running container: the new image starts at the next cold start, at most 10 minutes after the last request.

## Remove

1. In Amp, delete the Custom URL connection.
2. `npx wrangler delete amp-vibe` deletes the Worker, its Durable Object with the stored sign-in, and its secrets. Then delete the container application and its images if they remain: `npx wrangler containers list`, `npx wrangler containers delete <ID>`, `npx wrangler containers images list` and `npx wrangler containers images delete <IMAGE>:<TAG>`.
3. Optionally revoke the Vibe sign-in in Mistral's admin console. Nothing runs anywhere else.
