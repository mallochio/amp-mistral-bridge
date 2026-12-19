---
name: running-mistral-vibe
description: Runs one task in Mistral Vibe, a separate coding agent on Mistral's models, with the bundled `vibe` tool. Vibe reads the files it is pointed at and, on request, edits files inside the workspace. Use when the user names Vibe or a Mistral model, including for a second opinion or a review from it. Not for a second opinion when no model is named, not for calling Mistral's HTTP API from application code, and not for tasks that need shell commands or file search, which Vibe cannot do here.
mcpServers:
  vibe:
    command: sh
    args: ["-c", "PATH=\"$HOME/.local/bin:$PATH\" exec node \"$AMP_SKILL_DIR/scripts/vibe-tool.mjs\""]
    includeTools: ["vibe"]
---

# Running Mistral Vibe

The `vibe` tool starts Mistral Vibe in headless mode for one task and returns its final answer. The tool's description covers its parameters; this file covers what it leaves out.

## When a call fails

- "Vibe is not installed": run `uv tool install --python 3.12 mistral-vibe==3.2.7`, then call the tool again. No reload is needed. Keep `--python 3.12`: with it the install takes seconds, and without it `uv` can pick an older Python that has no prebuilt package and compile for about seven minutes without output. When `uv` itself is missing in an orb, install it first with `pip3 install --user --break-system-packages uv`.
- "Missing MISTRAL_API_KEY": the key is the user's personal Amp secret `MISTRAL_API_KEY`. Ask the user to enter it through Amp's secret dialog (`manage_amp`, topic `secrets`, operation `set`, without a value), then run `amp orb restart-processes`. In a thread on the user's own computer, the variable must be set in the shell that started Amp. Do not ask for the key in the thread or write it to a file.

## What Vibe can and cannot do

- Vibe can read files and list a directory by reading it, both only inside `workdir`. It cannot search file contents or run commands, so find the files yourself and give their paths relative to `workdir`. To have it review a change, save the diff to a file inside `workdir`, name that file in `prompt`, and remove the file afterwards.
- Mistral's API receives every file Vibe reads and the names in every directory it lists. Do not name files that hold credentials or other secrets, and choose a `workdir` that has none when the task allows.
- Pass `access: "edit"` only when the user wants Vibe to change files. Vibe cannot run tests, so read the diff and run the checks yourself before you report its edits.
- `warnings` lists the tool calls Vibe was denied, usually a shell command. When the answer needed a denied step, run that step yourself and send the result in a follow-up call with the same `session_id`.
- A `session_id` works only on the machine that returned it, because Vibe stores sessions under `~/.vibe`.
- One call may make 12 model calls, use 200,000 tokens and run for 300 seconds. When `outcome` is not `finished`, continue with `session_id` or split the task.
- The tool has no model parameter. Vibe uses its own `active_model` setting, which was `mistral-large-4-0` on a fresh install of Vibe 3.2.7 in December 2026. Tell the user this when they ask for a different Mistral model.

In your reply, say which parts are Vibe's answer and which parts you checked yourself.
