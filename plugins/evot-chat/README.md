# evot Chat for Orca

An independent **evot Chat** sidebar panel using Orca's official plugin API. It does not replace Orca's built-in Chat, modify the Orca app, or require a terminal tab for the conversation.

```text
Orca component panel → plugin.request / chat.changed
                    → local trusted worker → evot-bridge acp → evot
```

## Requirements

- Orca with `trusted-worker` and component-panel support (verified with `1.4.258`).
- evot with ACP v1, `session/resume`, and model config options.
- A built, installed evot-bridge and a working evot configuration on the **Orca host**.
- A local workspace registered in Orca. Remote/SSH workspaces are deliberately excluded.

## Load from this checkout

From the evot-bridge repository root:

```sh
npm install --include=dev --legacy-peer-deps
npm link
orca plugin validate ./plugins/evot-chat --json
orca plugin dev load ./plugins/evot-chat --json
```

The first load requires explicit consent. Read Orca's returned access summary and run the exact command it returns with `--approve <fingerprint>`, **only if you accept that access**. Alternatively approve the development plugin in **Settings → Plugins**. Do not reuse a fingerprint from another plugin or version.

```sh
orca plugin open local.evot-chat --panel evot-chat --json
```

The development folder remains registered and Orca reloads source changes automatically; keep this checkout in place. For a copied, non-live install, use `orca plugin install /absolute/path/to/plugins/evot-chat --json` and follow its own approval prompt instead. Do not install both copies at once.

## Use

1. Open **evot Chat** in Orca's sidebar.
2. Choose an explicit **Local workspace**. This is where evot runs; changing the focused Orca workspace does **not** silently retarget a conversation.
3. Click **Connect / Resume**. The first connection creates a native evot session; subsequent connections resume this workspace's saved session.
4. Type a message and click **Send**. Enter inserts a newline, so Chinese/Japanese/Korean IME confirmation cannot accidentally send a partial draft.
5. Approve or reject tool calls in the panel; inspect arguments before deciding. **Stop** cancels generation and cancels pending permissions.
6. To change workspaces, stop any active turn and **Disconnect**, then choose a workspace. Check **Start a new conversation** before connecting to replace the panel's current session reference. This does not delete the previous evot session.

The model selector uses the options advertised by evot; changing it takes effect on the current session. Configure providers and credentials in evot itself, not in the panel.

### Plugin settings

Under **Settings → Plugins → evot Chat**, configure:

| Setting | Default | Purpose |
| --- | --- | --- |
| `command` | `evot-bridge` | An executable path, **not** a shell command. Prefer `/absolute/path/to/evot-bridge/bin/evot-bridge` if Orca's GUI PATH differs from your shell. |
| `evotPath` | empty | Optional absolute path to evot, forwarded as `EVOT_BIN_PATH`. |
| `envFile` | empty | Optional absolute evot env-file path, passed as a literal `--env-file` argument. The file's contents are never copied into plugin settings. |

Settings apply on reconnect. The worker launches `command acp [--env-file path] --permission ask` with no shell. It clears inherited terminal hooks and never forces `--permission allow`.

## Trust, data and limits

- This is a **trusted-worker** plugin: its Node worker runs with your user account's filesystem/process access on the Orca host. Orca's capability declarations are **not a Node sandbox**. Install only code you trust.
- Declared Orca API capabilities: `workspace:read`, `storage:own`, `settings:own`. It has no terminal-create, command-execution or secret-store capability in Orca. The evot subprocess has its own native tools, gated through ACP permission requests.
- One active workspace/session per plugin worker, shared by every open evot Chat panel. Multiple simultaneous independent conversations are not supported yet.
- Native history stays in evot. The plugin stores one session ID and a bounded recent transcript per workspace in Orca plugin storage; it may include source code and tool output. Treat that storage as sensitive, not encrypted secret storage. Drafts use Orca's workspace-scoped panel persistence.
- The panel displays text replies and text tool results, not private reasoning, attachments, file diffs, terminal emulation, or Orca-native usage/account/history features. Up to 100 advertised model choices are shown.
- Resume uses `session/resume`, not ACP history replay. Messages sent outside this panel are not imported. Failed resume never silently creates a new session.
- Connection failure, cancellation timeout, or plugin reload never automatically resubmits a prompt. Reconnect deliberately; a tool action may already have completed before disconnection. Closing the panel alone does not stop the shared worker; use Stop/Disconnect or disable the plugin.
- The worker terminates its ACP child on graceful unload. Do not depend on cleanup after an OS force-kill; Windows descendant-process cleanup has not been verified.

## Verify and develop

From the repository root:

```sh
orca plugin types plugins/evot-chat --json
npx tsc -p plugins/evot-chat --noEmit
orca plugin validate plugins/evot-chat --json
orca plugin test plugins/evot-chat --json
orca plugin check plugins/evot-chat --json
orca plugin logs local.evot-chat --json
```

Tests use a deterministic ACP subprocess and Orca's own `orca/testing` host; they never call a provider or edit your workspace. Render scenarios cover disconnected, conversation, permission and error states. Typechecking uses the root development dependencies; the plugin itself has no build step or third-party runtime dependency.

Remove the live development integration with:

```sh
orca plugin dev unload ./plugins/evot-chat --json
```

For a copied install, use `orca plugin uninstall local.evot-chat --json` instead.
