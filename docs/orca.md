# Orca

[← README](../README.md) · [Installation](installation.md) · [Protocol reference](protocol.md)

[Orca](https://orca.dev) runs any CLI agent in its terminals. Run evot through the wrapper in an Orca terminal and Orca's sidebar, worktree list, and `orca worktree ps` show evot as **working**, **waiting** (tool approval), and **done**, with the prompt and the result line. No Orca patch, plugin, or managed hook is needed. Verified with Orca `1.4.258` and evot `2026.11.11`.

## Independent evot Chat panel

For a graphical conversation instead of a terminal, use the official-API [evot Chat plugin](../plugins/evot-chat/README.md). It adds its own sidebar panel, **not** a new entry in Orca's built-in agent picker or native Chat. No Orca patch is required.

From this repository's root after installing evot-bridge:

```bash
orca plugin dev load ./plugins/evot-chat --json
# Review and accept the access using Orca's returned --approve command.
orca plugin open local.evot-chat --panel evot-chat --json
```

The plugin runs a local trusted worker and `evot-bridge acp --permission ask`. Select a local workspace in the panel, click **Connect / Resume**, and send a message. It supports streaming replies, advertised model selection, tool approvals, cancellation and one saved session per workspace. It uses evot's existing configuration; credentials are not copied into the panel.

The worker runs with your user account's machine access, so review its consent screen before approval. Only local workspaces are supported; this is separate from Orca's native history, usage and account-switching features. See the [plugin guide](../plugins/evot-chat/README.md) for settings, data retention, testing and removal.

## Start terminal evot in Orca

1. [Install evot-bridge](installation.md) and run `npm link`, or use the launcher's absolute path.
2. Open a terminal in an Orca worktree and run:

```bash
evot-bridge
```

Arguments are forwarded to evot unchanged, for example `evot-bridge --resume <session-id>` or `evot-bridge --permission ask`.

**Start each evot session in a new Orca terminal tab.** Orca `1.4.258` ignores OSC 7501 status from a pane after the first program that reported in it has exited, so a second `evot-bridge` typed into the same pane runs normally but shows no status. This applies to any program that reports OSC 7501 (it was reproduced with a plain `printf`), not only evot. The Quick Command below opens a new tab each time.

Orca exports `ORCA_PANE_KEY` into every terminal it creates. The wrapper detects it and reports OSC 7501 status for that pane. Do not set it manually. If you run a Herdr pane or an `hc` terminal inside Orca, the inner terminal wins (`HERDR_PANE_ID`, then `HC_TERMINAL_ID`).

### One-click launch

Orca's agent picker lists only its built-in agents. To start evot in one click, add a **Quick Command** under **Settings → Quick Commands** with the command `evot-bridge`. The tab bar's Quick Commands button opens a new terminal tab and runs it.

From the Orca CLI, or from another agent:

```bash
orca terminal create --worktree active --title evot --command "evot-bridge"
```

## What Orca shows

| evot event | OSC 7501 report | Orca state |
| --- | --- | --- |
| `session_started` | `idle` | At rest (no unread result) |
| `run_started` | `working`, message as `msg` | **working**, with the message as the activity line |
| `state_changed: blocked` | `blocked`, `kind=permission`, message | **waiting**, with the approval message |
| `state_changed: working` / `idle` | `working` / `idle` | **working** / unchanged |
| `run_finished` | `done`, message if any | **done**, with the message as the last reply |
| `run_failed` | `error`, failure message | **done** with a failed outcome |
| `session_ended`, wrapper exit | `clear` | Row removed |

Reports use `app=evot`, so Orca labels the row with agent type `evot`. herdr-app keeps its existing mapping: `idle` after a turn and no `kind`.

## Limits

Orca's **native Chat UI**, usage tracking, account switching, and session history cover only agents Orca implements natively. Orca has no setting for adding a custom ACP agent to that native chat view. Use the independent plugin panel above for evot ACP chat, or the terminal integration below it for OSC status reporting. The following limits apply to the **terminal** integration.

- OSC 7501 carries status, not a provider session ID. Orca's session restore does not resume evot conversations; use `evot-bridge --resume <session-id>`.
- Orca's managed agent status hooks (`orca agent hooks on|off`) are not involved. evot has no Orca hook, so its OSC 7501 output owns the row.
- Prefer the wrapper. A plain `evot` with `EVOT_SESSION_HOOK` uses the POSIX [parent-terminal fallback](protocol.md#app-reporting), which can fail in nested multiplexers. On Windows use the wrapper.
- Only local Orca terminals on macOS were tested. SSH and remote Orca workspaces need evot-bridge, evot, and Node.js on the host that runs the terminal.

## Troubleshooting

- **No evot row appears.** Check that the terminal was created by Orca (`echo $ORCA_PANE_KEY` prints a value) and that you started `evot-bridge`, not `evot`. If evot already ran and exited in that pane, open a new tab. Restart evot after upgrading evot-bridge.
- **The row shows Herdr status instead.** `HERDR_PANE_ID` or `HC_TERMINAL_ID` is set in that shell, so a nested Herdr terminal takes precedence.
- **Check status from the CLI.** `orca worktree ps --json` lists agent rows; the evot row has `"agentType": "evot"`.
