# Dynamic model synchronization for T3 Code

[← README](../README.md) · [T3 setup](t3-code.md)

Use this when evot's model catalog changes dynamically. The synchronizer discovers the current catalog and registers native-validated historical model IDs in T3, so existing threads can survive provider regrouping without manually choosing the same model again.

It does **not** modify evot, fork T3, or intercept normal ACP stdio.

## Start synchronizing

First configure a [Local ACP command provider](t3-code.md#add-the-provider). Then run:

```bash
# Inspect without writing anything to T3 settings/history.
evot-bridge models sync --dry-run

# Update once.
evot-bridge models sync

# Keep synchronizing every 5 minutes; leave this process running.
evot-bridge models sync --watch
```

If more than one local evot provider is configured, select the instance:

```bash
evot-bridge models sync --watch --provider acpRegistry_evot --interval 300
```

This is a **separate process**, not an ACP argument. Keep T3's Executable as `evot-bridge` and Arguments as `acp`. Starting `evot-bridge acp` does not start a background synchronizer or modify T3 settings.

For a custom T3 installation, add `--settings /absolute/path/to/settings.json`. The default is `$T3CODE_HOME/userdata/settings.json`, or `~/.t3/userdata/settings.json` when `T3CODE_HOME` is unset. Discovery uses the current working directory, so run it from the relevant project if evot configuration depends on cwd.

## Recover an ID that expired before synchronization started

The synchronizer remembers IDs it observes. It cannot discover an arbitrary historical ID that was never observed. Seed that ID once:

```bash
evot-bridge models sync --provider acpRegistry_evot \
  --legacy-model 'evot-pro-anthropic:claude-opus-5.5'
```

This is an example, not a hard-coded mapping. evot decides whether that ID still resolves to a currently advertised model. After a successful sync, the ID stays in private history; later watch runs do not need the flag. Repeat `--legacy-model` to seed more IDs.

T3 watches its settings file and reloads changes. Retry the failed turn after synchronization; an already-running ACP session may need a provider refresh/reconnect to pick up the changed custom-model configuration. No conversation model selection is rewritten.

## How compatibility works

Each cycle:

1. Starts the configured Local ACP command with `--ephemeral`, using its argument rows and plain environment overrides.
2. Runs `initialize` and `session/new` to read the native model selector. It sends **no `session/prompt`** and grants no tool/file/terminal requests.
3. Checks historical IDs that share an exact model name with the new catalog using native `session/set_config_option`. An alias is retained only if evot resolves it to a currently advertised ID for that **same model**.
4. Closes the temporary session and exits the probe process.
5. Updates only the selected provider's `config.customModels` and records model history. T3 permits these custom IDs through its own pre-validation; evot remains responsible for resolving them.

Current model IDs are synchronized too, so a cached T3 picker can expose new models. IDs owned by the synchronizer are removed when they are neither current nor valid aliases. Pre-existing user-defined custom models and unrelated provider settings are preserved.

A timeout, malformed/empty catalog, unexpected RPC failure, or unavailable evot leaves the last successful settings/history intact. The watch process reports the error and retries on the next interval. It never silently selects a different model when one is removed.

## Files and safety

- Model history is versioned and bound to the settings path and provider instance. A command/environment change starts a new history scope, rather than blindly trusting old aliases.
- History is stored under `$XDG_STATE_HOME/evot-bridge/models/` (normally `~/.local/state/evot-bridge/models/`), or `%LOCALAPPDATA%\evot-bridge\models\` on Windows. Use `--state-file` to choose another location.
- The first settings update saves `settings.json.evot-bridge.bak`. This can contain other T3 secrets, so it is created with restrictive permissions; do not share it.
- Settings and history use same-directory temporary files, flush/sync, and atomic replacement. Symlinked settings files retain their symlink. Detected concurrent settings edits are merged/retried; provider command/environment changes during discovery abort the cycle.
- There is no shared write transaction with the T3 UI. Avoid editing provider settings during a sync; the backup is a recovery aid, not a cross-process transaction.
- A per-history `.lock` prevents overlapping synchronizers. After an unclean termination, confirm no synchronizer is running before removing a stale lock. Do not run multiple watchers for the same provider with different state files.
- T3 vault/secret references cannot be resolved by this standalone process. It refuses those overrides rather than probing a different account. Use evot's normal config or an absolute `--env-file` argument instead.

This command reads the installed evot's **current advertised catalog**. It does not refresh evot's upstream cloud cache or log in on your behalf. If native evot itself still advertises old data, refresh it using evot's supported mechanism first.

## Run at login on macOS

Use a service manager for unattended polling. For example, adapt these absolute paths in `~/Library/LaunchAgents/dev.evot-bridge.models.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.evot-bridge.models</string>
  <key>ProgramArguments</key><array>
    <string>/absolute/path/to/node</string>
    <string>/absolute/path/to/evot-bridge/bin/evot-bridge</string>
    <string>models</string><string>sync</string><string>--watch</string>
    <string>--provider</string><string>acpRegistry_evot</string>
  </array>
  <key>WorkingDirectory</key><string>/absolute/path/to/project</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/absolute/path/to/evot/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>300</integer>
</dict></plist>
```

```bash
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.evot-bridge.models.plist"
# Stop/remove the service when no longer needed:
launchctl bootout "gui/$(id -u)/dev.evot-bridge.models"
```

On other systems, use a user service or scheduled one-shot `models sync` job. Do not configure overlapping jobs. To inspect all CLI options, run `evot-bridge models --help`.
