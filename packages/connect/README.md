# CodeTelemetry Connect

The Connect CLI and programmatic client are maintained in the public
[CodeTelemetry client repository](https://github.com/CodeTelemetry/codetelemetry-mcp).
This package builds directly from the shared public client source, with no runtime
dependency on the MCP server or its SDK.

Run `npx -y @codetelemetry/connect --help`. Kiro, Cursor, Antigravity and Devin collection require Node 24.
Fresh setups turn on every supported telemetry variable: prompt and tool
content, traces, metric session ids and, for Claude Code 2.1.269 and later, the
checkout's GitHub origin (`OTEL_METRICS_INCLUDE_REPOSITORY`). Use `--no-enrich`
to opt out of content capture. Saved content choices survive resumption. See the repository README for privacy, client
setup and service removal.

Kiro sends prompt text and supported tool arguments by default, with the same best-effort credential
scrubbing as Cursor: a shell command that passes a secret as an argument is
withheld whole, which also withholds harmless commands such as `psql -p 5432`.
`--no-enrich` turns capture off again; with neither flag the stored choice is kept.

## Organization projects

Use `npx -y @codetelemetry/connect@0.9.3 join --organization-id tm_example --client codex --project .`
from the project you choose, or use `--client claude`. Approve the displayed existing
organization and follow the saved workspace's launch instructions. New connections
capture prompts and supported tool content; `--no-enrich` opts out on new setup.
Repeat the same command to resume. Unrelated project configurations are preserved.

Optionally run `import --workspace <name> --preview` for a local-only preview, then
`import --workspace <name> --select 1,2 --confirm` for chosen sessions. Credentials
and content choices come from the saved workspace; a destination change fails
before upload. The preview defaults to 30 days, contains at most 100 sessions, and
expires after 24 hours. Existing import deduplication and resumability still apply.

## Cursor

`npx -y @codetelemetry/connect login --client cursor` adds eight entries to
`~/.cursor/hooks.json` (your other hooks are kept), installs a hook program and
starts a background collector: a systemd user service on Linux, a LaunchAgent on
macOS or a per-user scheduled task on Windows. Run it on the machine where the workspace lives; with Remote-SSH, WSL or a
Dev Container, Cursor runs hooks on that host. Requires Node.js 24 or newer.
Verified on Linux. macOS and Windows are in preview.

On native Windows, use Node.js 24 or newer and run `npx.cmd -y @codetelemetry/connect login --client cursor`
in PowerShell. Substitute `antigravity`, `devin` or `kiro` to install each additional collector.
Connect starts a task for the signed-in user immediately and at subsequent sign-ins.
Use `npx.cmd -y @codetelemetry/connect cursor status --json` to check delivery.
The `disable`, `enable` and `uninstall` subcommands manage that client's task.

A new install sends prompt text, the reply and the model's reasoning for each
turn, tool commands, tool output, the error text of a failed call, file paths, the
content of files read and written, the workspace path and your Cursor account
email, with prompt length, tool names, durations, exit codes, models and token
counts. `--no-enrich` stops the prompt, reply and reasoning text, tool commands,
tool output, error text, file paths, file content and workspace path;
`--no-identity` stops the email. `--enrich` and `--identity` turn them back on,
and a later `login` with neither flag keeps the stored choice. Text that looks
like a credential is scrubbed on a best-effort basis; a secret in an unrecognized
shape is sent as typed. Headless runs (`cursor-agent -p`) report tools, their
output and durations, but no prompts, no replies and no tokens. After upgrading
Connect, run `login --client cursor` again to install the current hook program
and hook entries.

`cursor status` shows collector, hook and delivery health. `cursor uninstall`
removes the hooks, the hook program, the launchers and the service and lists every
path it left; `cursor uninstall --purge` also deletes the settings, the stored key
and unsent records. The repository README covers proxies, hosts without a service
manager, and a `hooks.json` that must be edited by hand.

## Antigravity and Devin

`login --client antigravity` adds one named entry to `~/.gemini/config/hooks.json`
(the Antigravity App, IDE and CLI share it); `login --client devin` adds entries to
`~/.config/devin/config.json` (on Windows, `%APPDATA%\devin\config.json`) (Devin CLI and Desktop share it). Your other hooks are
kept. Each installs a hook program and a background collector, as for Cursor, and
each session records its surface. Devin Cloud uses the CodeTelemetry Devin plugin
(`devin plugin build <dir>`). `antigravity|devin status`, `disable`, `enable`,
`uninstall [--purge]`, `retry-rejected` and `collect [--once]` work as for Cursor.

## Personal device pilot

For accounts with device enrollment enabled, Connect can test delivery
without writing a persistent API key or changing an agent's configuration.
Use the personal tenant ID for the account you will sign into. If you have a
personal workspace ID beginning with `pt-`, use the part after that prefix.
This mode targets the hosted service only.

```sh
codetelemetry-connect device enroll <personal-tenant-id>
codetelemetry-connect device check <personal-tenant-id> <installation>
codetelemetry-connect device forget <personal-tenant-id> <installation>
```

Run enrollment in your own terminal. Open the printed CodeTelemetry URL,
sign into the intended account, enter the short code and compare both
fingerprints before approving. Keep the printed installation ID. Each
enrollment creates a distinct device. If setup stops after approval, revoke
the named device on [Devices](https://codetelemetry.com/app/devices) before
trying again. An unavailable account cannot enroll.

Enrollment and check each send one synthetic delivery probe after verifying
the personal destination. Check opens the saved installation and renews both
permissions. A network failure leaves the saved installation available for a
later check. A clock warning requires synchronizing the system clock.
The command never switches to legacy login on an error.

Revoke access in **Devices** first. Then run **forget** to remove the local
signing keys. Forget works offline and cannot revoke server access. A
revoked device loses renewal and delivery status immediately. An existing
writer can take up to a minute to stop.

Connect uses two independent P-256 signing keys and stores the installation
binding and keys together in the OS credential store. Delivery and write
tokens stay in the process and expire separately. Linux requires an unlocked
Secret Service and `/usr/bin/secret-tool` (libsecret-tools). macOS uses the
login Keychain and Windows uses Credential Manager through Windows PowerShell.
If the store is missing, locked or blocked by policy, enrollment stops.
There is no plaintext fallback. A process running as the same user may
still be able to access the unlocked store or invoke the client.

This pilot leaves existing telemetry, API keys, imports and agent configuration
alone. It does not migrate an existing exporter or set up background delivery.
