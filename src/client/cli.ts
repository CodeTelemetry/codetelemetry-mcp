// Zero-dependency CLI. Subcommands:
//   codetelemetry-connect <cot_key>     fast path: write config + test + verify
//   codetelemetry-connect login         device flow → key → write + test + verify
//   codetelemetry-connect doctor        re-fire a probe with the configured key
//   codetelemetry-connect print-config  print the settings.json block (no key)
//   codetelemetry-connect estimate      price local history before importing it (no key)
//
// The key is only ever read from disk / the device flow and used in-process; the
// CLI prints it masked and never echoes the plaintext.

import { deviceCommand, type DeviceHost } from "./deviceSession.ts";
import { reportRolloutRepositories } from "./rolloutRepository.ts";
import fs from "node:fs";
import { joinOrganization, workspaceProject } from "./join.ts";
import { importWorkspaceHistory } from "./workspaceImport.ts";
import { bootstrapWorkspace, type BootstrapOptions } from "./bootstrap.ts";
import { listWorkspaces, loadWorkspace, bindWorkspace, bindingOf, findWorkspaceBinding, sameWorkspace, writeCodexWorkspaceProfile } from "./workspaces.ts";
import { runKiroCommand } from "./kiro/command.ts";
import type { KiroServiceOptions } from "./kiro/service.ts";
import { PUBLIC_SESSIONS_HELP, runPublicSessionsCommand } from "./publicSessionsCommand.ts";
import { cursorNodeNotice, runCursorCommand, type CursorCommandHost } from "./cursor/command.ts";
import { runActivityCommand, type ActivityHost } from "./hooks/client.ts";
import { ANTIGRAVITY_CLIENT } from "./antigravity/client.ts";
import { DEVIN_CLIENT } from "./devin/client.ts";
import { CursorPreflightRefusal, cursorPreflight } from "./cursor/preflight.ts";
import { spawn } from "node:child_process";
import { onboard, type OnboardClient } from "./onboard.ts";
import { resolveEndpoints, type SettingsScope } from "./config.ts";
import { CLIENTS, CURSOR_CAPTURE_HINT, CURSOR_SETUP_HINT, PI_EXTENSION_HINT } from "./clients.ts";
import { ONBOARD_CLIENTS, isOnboardClient } from "./assistants.ts";
import { looksLikeKey, mask } from "./keys.ts";
import { runImport, runEstimate, type ImportRunResult } from "./import/run.ts";
import { parseContentFlag, parseWhen, resolveImportContent, resolveImportKey } from "./import/options.ts";
import { resolveImportIdentity } from "./import/identity.ts";
import {
  ESTIMATE_DEFAULT_DAYS,
  IMPORT_NEVER_RECOVERS,
  claudeRetentionCutoffMs,
  fetchPricing,
  priceEstimate,
  type HistoryEstimate,
} from "./import/estimate.ts";
import { requestDeviceCode, pollForKey } from "./deviceClient.ts";
import { sendTestEvent, type FetchLike } from "./otlp.ts";
import { confirmLanded, verifyScope } from "./connectivity.ts";
import type { ExpectedKeyScope } from "./connectivity.ts";
import {
  DEFAULT_KEY_ENV,
  defaultHostMetricsPaths,
  defaultInstanceId,
  hostMetricsOptionsFromFlags,
  renderHostMetricsConfig,
  writeHostMetricsConfig,
  type HostMetricsOptions,
} from "./hostMetrics.ts";

/** The @codetelemetry/connect release this source is published as. Keep it in
 *  step with packages/connect/package.json; a test fails when they differ. */
export const CONNECT_VERSION = "0.9.3";

type Parsed = { _: string[]; flags: Record<string, string | boolean> };

function parse(argv: string[]): Parsed {
  const _: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const body = a.slice(2);
      if (body.startsWith("no-")) {
        flags[body.slice(3)] = false;
      } else if (body.includes("=")) {
        const [k, v] = body.split(/=(.*)/s);
        flags[k] = v;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        flags[body] = argv[++i];
      } else {
        flags[body] = true;
      }
    } else {
      _.push(a);
    }
  }
  return { _, flags };
}

const HELP = `codetelemetry-connect — wire Claude Code, OpenAI Codex, pi, Kiro, Cursor, Antigravity or Devin into CodeTelemetry

Usage:
  codetelemetry-connect repository-metadata <rollout files> [--send]
                         Preview GitHub origins and parent IDs. --send uses CODETELEMETRY_INGEST_KEY.
  codetelemetry-connect repository-metadata --state <Codex state database> <thread IDs> [--send]
  codetelemetry-connect join --organization-id ID --client claude|codex [--project PATH]
                         Connect this project; resume the same command after interruption.
  codetelemetry-connect import --workspace NAME --preview
                         Preview this project's past sessions locally; nothing uploads.
  codetelemetry-connect import --workspace NAME --select 1,2 --confirm
                         Import selected sessions from the latest preview.
  codetelemetry-connect <cot_key> [options]   Write config, send a test event, confirm it landed
  codetelemetry-connect run <name> -- <coding-client arguments>
                         Start the coding client with this context and isolated telemetry.
  codetelemetry-connect workspace list|use <name>
  codetelemetry-connect bootstrap <name> [--organization-name NAME | --organization-id ID]
                         [--client codex|claude] [--project PATH] [--plan FILE]
                         Resume with just bootstrap <name>. --plan supplies Grader checks/features.
                         New setups capture prompts/tool content; --no-enrich opts out.
  codetelemetry-connect device enroll <personal-tenant-id>
  codetelemetry-connect device check|forget <personal-tenant-id> <installation>
                         Personal pilot. OS credentials and a delivery probe only. No settings changes.
  codetelemetry-connect login [options]       Authenticate via device code, then do the above
  codetelemetry-connect public-sessions list|show <id>|events <id>
                         Read public sample and published sessions; no sign-in.
  codetelemetry-connect public-sessions publish <session id>|unpublish <pub_… id>|mine
                         Make your own sessions public, or take them back.
  codetelemetry-connect doctor [options]      Re-test the already-configured key
  codetelemetry-connect print-config          Print the config block (no key)
  codetelemetry-connect host-metrics [opts]   Write the OpenTelemetry Collector
                                              config that reports host + agentd
                                              process health (see below)
  codetelemetry-connect kiro status|collect|enable|disable|uninstall
                                           Manage the background V3 transcript collector
  codetelemetry-connect estimate [opts]       Price past Claude Code / Codex
                                              sessions before importing them:
                                              no key, nothing sent (see below)
  codetelemetry-connect cursor status|collect|enable|disable|uninstall|retry-rejected
                                           Manage the Cursor hooks collector (see below)
  codetelemetry-connect antigravity|devin status|collect|enable|disable|uninstall|retry-rejected
                                           Manage the Antigravity or Devin hooks collector (see below)
  codetelemetry-connect import [opts]         Backfill past Claude Code / Codex
                                              sessions from local history files
                                              (see below)

Options:
  --client claude|codex|pi|kiro|cursor|antigravity|devin
                         Which coding agent to configure (default claude).
                         pi: write the otel block of ~/.pi/agent/settings.json
                         (traces only; pi also needs its exporter extension:
                         \`pi install npm:pi-otel\`).
                         cursor: install Cursor hooks and a background
                         collector (see "Cursor" below).
  --codex                Same as --client codex. Target OpenAI Codex: write the [otel] section of
                         ~/.codex/config.toml (or \$CODEX_HOME/config.toml when set)
                         instead of Claude Code's settings.json. (Codex needs the
                         literal key in the file — it does not expand \${VAR}
                         placeholders — which is why this flag exists.)
  --scope user|project   Which settings.json to write (default: user → ~/.claude/settings.json)
  --settings <path>      Explicit config path (overrides --scope; with --codex,
                         overrides ~/.codex/config.toml; with --client pi,
                         ~/.pi/agent/settings.json)
  --api-base <url>       Onboarding API base (default: https://codetelemetry.com)
  --endpoint <url>       OTLP ingest endpoint (default: https://ingest.codetelemetry.com)
  --enrich               Capture prompt text and supported tool/body content.
  --no-enrich            Turn off prompt text and configurable content capture.
                         New setups turn on every supported telemetry variable,
                         content included; rerunning without either flag keeps
                         the saved content choice. Traces, session ids and the
                         repository origin are written either way.
  --no-open              On \`login\`, don't auto-open the browser (just print the URL)
  --no-test              Skip sending the test event
  --no-verify            Skip waiting for the probe to land
  --expect-team <id>     Require this organization
  --expect-personal      Require a personal key (never accept an org key)
  --expect-tenant <id>   Require the key owner tenant
  --expect-billing-account <id>
                         Require this billing account attribution
  --json                 Emit a JSON result instead of prose
  -h, --help             Show this help

host-metrics options:
  --out <path>           Where to write the collector config
                         (default: per-platform, printed by --print)
  --print                Print the config to stdout instead of writing it
  --instance <id>        service.instance.id (default: this machine's hostname)
  --env <name>           deployment.environment (default: production)
  --interval <seconds>   Scrape interval, 10-3600 (default: 60)
  --gateway <url>        Export to a user-managed collector instead of
                         CodeTelemetry directly; that collector fans out
  --key-env <VAR>        Env var the collector reads the ingest key from
                         (default: ${DEFAULT_KEY_ENV}). The key is never
                         written into the config file.
  --no-auth              Omit the Authorization header (trusted gateway only)
  --allow-insecure       Permit a plaintext http:// endpoint
  --queue-dir <path>     On-disk sending queue (survives collector restarts)
  --no-queue-dir         Use an in-memory queue instead
  --queue-size <n>       Max batches queued before backpressure (default: 1000)
  --memory-limit <mib>   Collector memory ceiling (default: 128)
  --processes <a,b,c>    Executable names counted as agentd process health
  --interfaces           Keep per-interface network breakdown (off by default)
  --mounts               Keep per-mount filesystem breakdown (off by default)

${PUBLIC_SESSIONS_HELP}

estimate options:
  Reads the same local history as import, counts sessions and tokens per
  source, month and day, and prices them with the public price list
  (GET /api/pricing, the only request it makes). Claude Code deletes local
  transcripts cleanupPeriodDays (default 30) after their last activity; the
  estimate prints the cutoff before which a session survives only if it was
  captured live or its transcript is still on disk.
  --source claude-code|codex|all   Which history to read (default: all)
  --since <Nd|date>      Window start (default: 364d, the whole retained year)
  --api-base <url>       Where the price list is read (default: https://codetelemetry.com)
  --json                 Emit the estimate (and pricing) as JSON

import options:
  Reads ~/.claude/projects/**/*.jsonl (Claude Code) and ~/.codex/sessions/**
  (Codex) locally and sends them as telemetry through the normal ingest, tagged
  ingest.source=history-import. Sessions already captured live, or already
  imported, are skipped; an interrupted import resumes on the next run.
  Imported history has tokens, prompts and tool calls (name, outcome and, as
  --content allows, input).
  Imported tokens are billed like live usage: they count toward this month's
  included seat tokens first, then 5¢ per million from prepaid credit. When the
  server reports billing state, an import larger than that sends only the
  sessions that fit, oldest first, and leaves the rest for a later run
  (--dry-run reports how many fit). A real import reports its session and token
  counts to the workspace, including what it left out.
  --dry-run              Parse, check and summarize; send nothing
  --source claude-code|codex|all   Which history to read (default: all; --client
                         claude|codex narrows it too). pi is refused: it keeps
                         no local transcripts the importer reads
  --since <Nd|date>      Window start (default: 30d; at most 364d — raw
                         telemetry is kept 365 days by event time)
  --until <Nd|date>      Window end (default: now)
  --project <path>       Only sessions whose working directory is under <path>
  --email <addr>         Stamp user.email on imported rows (overrides the
                         signed-in account's email)
  --no-identity          Do not stamp the signed-in account's identity (by
                         default rows carry what live exporters send: Claude
                         organization.id, user.account_id, user.account_uuid,
                         user.email, user.id from ~/.claude.json; Codex
                         user.account_id, user.email from ~/.codex/auth.json)
  --content none|live|all|prompts,tools
                         Text to include (default: live — exactly what your
                         live exporters send: Claude OTEL_LOG_USER_PROMPTS /
                         OTEL_LOG_TOOL_DETAILS in settings.json, Codex
                         log_user_prompt). none = counts, sizes, models and
                         tool names only; all / prompts,tools = explicit opt-in
  --max-sessions <n>     Send at most n sessions this run
  --rate <n>             Ingest requests per minute (default: 120, max: 300;
                         the key's 600/min limit is shared with live telemetry)
  --time-limit <min>     Stop after this many minutes (default: 60); re-run to continue
  --key-env <VAR>        Env var holding the key (default: CODETELEMETRY_INGEST_KEY);
                         otherwise the key comes from the configured client
                         (--source codex: ~/.codex/config.toml first)
  --codex-config <path>  Codex config to read the key from (default: ~/.codex/config.toml)
  --json                 Emit the full result as JSON

Cursor (--client cursor):
  \`login --client cursor\` (or \`<cot_key> --client cursor\`) adds eight entries to
  ~/.cursor/hooks.json (your other hooks are kept), installs a hook program
  and starts a background collector: a systemd user service on Linux, a
  LaunchAgent on macOS or a per-user scheduled task on Windows.
  Requires Node.js 24 or newer. Verified on Linux. macOS and Windows are in preview.
  Run it on the machine where the workspace lives: with Remote-SSH, WSL or a
  Dev Container, Cursor runs hooks on that host, not on your laptop.
  A new install sends prompt text, the reply and the model's reasoning for
  each turn, tool commands, tool output, the error text of a failed call,
  file paths, the content of files read and written, the workspace path
  (which gives a session its repository) and your Cursor account email
  (which puts sessions under your name), with prompt length, tool names,
  durations, exit codes, models and token counts. Headless runs
  (cursor-agent -p) report tools, their output and durations, but no prompts,
  no replies and no tokens.
  After upgrading Connect, run \`login --client cursor\` again: it installs
  the current hook program and adds the hook entries a newer version uses.
  --no-enrich / --enrich Stop sending prompt text, reply text, reasoning, tool
                         commands, tool output, error text, file paths, file
                         content and the workspace path, or send them again.
                         On by default for a new install; with neither flag an
                         existing install keeps its stored choice. Text that
                         looks like a credential is scrubbed on a best-effort
                         basis; a secret in an unrecognized shape is sent.
  --no-identity / --identity
                         Stop sending your Cursor account email, or send it
                         again. On by default for a new install; with neither
                         flag an existing install keeps its stored choice.
  --hooks-only           Install no service, for a host without a per-user
                         service manager; run the printed launcher under your
                         own supervisor instead.
  --hooks-manual         Do not edit hooks.json; print the eight entries to
                         paste by hand.
  --no-proxy-settings    Forget recorded proxy settings. Otherwise HTTPS_PROXY,
                         NO_PROXY and NODE_EXTRA_CA_CERTS are recorded from
                         the environment for the collector.
  cursor status [--json] Collector, hooks and delivery health
  cursor disable         Stop collecting: remove the hook entries and stop
                         the service
  cursor enable [--hooks-only] [--hooks-manual]
                         Start again with the stored key and capture choices
  cursor uninstall       Remove the hook entries, hook program, launchers and
                         service, and list every path left (settings with the
                         ingest key, unsent records, runtime copy)
  cursor uninstall --purge
                         Also delete those paths
  cursor retry-rejected  Send batches the service refused once more
  cursor collect [--once]
                         Run the collector in the foreground

Antigravity and Devin (--client antigravity, --client devin):
  \`login --client antigravity\` adds one named entry to ~/.gemini/config/hooks.json,
  which the Antigravity App, IDE and CLI share. \`login --client devin\` adds
  entries to the "hooks" key of ~/.config/devin/config.json (on Windows,
  %APPDATA%\\devin\\config.json), shared by Devin CLI and Desktop. Your other hooks are kept. Each installs a hook program
  and starts a background collector, as for Cursor. Requires Node.js 24 or newer
  on Linux, macOS or Windows. Each session records its surface (App, IDE or CLI; CLI,
  Desktop or Cloud). Devin Cloud uses the CodeTelemetry Devin plugin instead.
  A new install sends prompt text, tool commands, tool output and error text,
  with tool names, outcomes, exit codes and sizes; --no-enrich keeps the
  metadata only. --hooks-only and --hooks-manual work as for Cursor.
  antigravity|devin status, disable, enable, uninstall [--purge],
  retry-rejected and collect [--once] work as their cursor counterparts.`;

function out(line: string): void {
  process.stdout.write(line + "\n");
}

/** Best-effort: open the default browser to `url` (like `gh auth login`). The URL
 *  is always printed too, so a failure here is harmless. Returns false only if we
 *  couldn't even spawn the opener. */
function openBrowser(url: string): boolean {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {}); // opener missing (e.g. headless) → ignore; the URL was printed
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function pickScope(flags: Parsed["flags"]): SettingsScope {
  return flags.scope === "project" ? "project" : "user";
}

/** The client named by `--client` (or its `--codex` alias); a string is the
 *  reason the flags name none. */
function pickClient(flags: Parsed["flags"]): OnboardClient | string {
  const named = flags.client;
  if (named === undefined) return flags.codex ? "codex" : "claude";
  if (typeof named !== "string" || !isOnboardClient(named)) {
    return `--client must be one of ${ONBOARD_CLIENTS.join(", ")}.`;
  }
  if (flags.codex && named !== "codex") return `--codex conflicts with --client ${named}.`;
  return named;
}


const str = (flags: Parsed["flags"], key: string): string | undefined =>
  typeof flags[key] === "string" ? (flags[key] as string) : undefined;

const hasFlag = (flags: Parsed["flags"], key: string): boolean =>
  Object.prototype.hasOwnProperty.call(flags, key);

/** A whole number of `unit`s, or null when the flag is present but unusable. A
 *  bad number must be a usage error, never a silently-defaulted policy. */
function intFlag(flags: Parsed["flags"], key: string): number | null | undefined {
  if (!hasFlag(flags, key)) return undefined;
  const raw = str(flags, key);
  if (raw === undefined) return null; // present with no value
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** A flag that must carry a non-empty value when present: `undefined` absent,
 *  `null` present-but-unusable.
 *
 *  Both unusable shapes are real hazards on the dispatch commands. `--instance`
 *  with no value parses to `true` and would silently fall back to the local
 *  host; `--instance=` parses to `""`, which is not a host id at all. Neither
 *  may be quietly reinterpreted as a different targeting mode. */
function textFlag(flags: Parsed["flags"], key: string): string | null | undefined {
  if (!hasFlag(flags, key)) return undefined;
  const raw = flags[key];
  if (typeof raw !== "string") return null;
  return raw.trim() || null;
}

/** A flag that is only ever a bare switch. `--any-host something` is a mistake,
 *  not a request to consider the whole fleet. */
function boolFlag(flags: Parsed["flags"], key: string): boolean | null {
  if (!hasFlag(flags, key)) return false;
  return flags[key] === true ? true : null;
}

function expectedScopeFromFlags(flags: Parsed["flags"]): ExpectedKeyScope | string {
  const team = textFlag(flags, "expect-team");
  const tenant = textFlag(flags, "expect-tenant");
  const billing = textFlag(flags, "expect-billing-account");
  const personal = boolFlag(flags, "expect-personal");
  if (team === null) return "--expect-team needs an organization id.";
  if (tenant === null) return "--expect-tenant needs a tenant id.";
  if (billing === null) return "--expect-billing-account needs an account id.";
  if (personal === null) return "--expect-personal takes no value.";
  if (personal && team) return "--expect-personal and --expect-team are mutually exclusive.";
  return {
    ...(tenant ? { tenantId: tenant } : {}),
    ...(personal ? { teamId: null } : team ? { teamId: team } : {}),
    ...(billing ? { billingAccountId: billing } : tenant && personal ? { billingAccountId: tenant } : {}),
  };
}

const COMMON_FLAGS = ["json", "help", "h", "api-base", "endpoint", "codex", "client", "scope", "settings"];
/** Flags only `--client cursor` takes. `proxy-settings` is how the parser
 *  names `--no-proxy-settings`. */
const CURSOR_FLAGS = ["identity", "hooks-only", "hooks-manual", "proxy-settings"];
/** Of those, the ones the activity-hook clients (Antigravity, Devin) take too. */
const ACTIVITY_FLAGS = ["hooks-only", "hooks-manual"];
const ONBOARDING_FLAGS = new Set([
  ...COMMON_FLAGS,
  "enrich", "open", "test", "verify",
  "expect-team", "expect-personal", "expect-tenant", "expect-billing-account",
  ...CURSOR_FLAGS,
]);
const IMPORT_FLAGS = new Set([
  "json", "help", "h", "api-base", "endpoint", "codex", "settings",
  "dry-run", "source", "since", "until", "project", "email", "content", "max-sessions", "rate",
  "time-limit", "key-env", "codex-config", "client", "identity",
]);
const ESTIMATE_FLAGS = new Set(["json", "help", "h", "source", "since", "api-base"]);

type CursorOptions = { enrich?: boolean; identity?: boolean; hooksOnly: boolean; hooksManual: boolean; clearNetwork: boolean };

/** The Cursor install options. `--enrich` and `--identity` have three states:
 *  on, off (`--no-...`), or absent to keep the stored choice (on for a new
 *  install). A string is the
 *  reason the flags cannot be used. */
function cursorOptionsFromFlags(flags: Parsed["flags"]): CursorOptions | string {
  for (const name of ["enrich", "identity"]) {
    if (hasFlag(flags, name) && typeof flags[name] !== "boolean") return `--${name} takes no value; use --${name} or --no-${name}.`;
  }
  for (const name of ["hooks-only", "hooks-manual"]) {
    if (hasFlag(flags, name) && flags[name] !== true) return `--${name} takes no value.`;
  }
  if (hasFlag(flags, "proxy-settings") && flags["proxy-settings"] !== false) return "Use --no-proxy-settings to forget recorded proxy settings.";
  return {
    enrich: flags.enrich as boolean | undefined,
    identity: flags.identity as boolean | undefined,
    hooksOnly: flags["hooks-only"] === true,
    hooksManual: flags["hooks-manual"] === true,
    clearNetwork: flags["proxy-settings"] === false,
  };
}

function unknownFlag(flags: Parsed["flags"], allowed: Set<string>): string | null {
  for (const key of Object.keys(flags)) if (!allowed.has(key)) return key;
  return null;
}

const SKIP_LABELS: Record<string, string> = {
  older: "older than the window",
  newer: "newer than the window",
  active: "still active (written in the last 15 min)",
  filtered: "outside --project",
  ledger: "already imported (unchanged)",
  empty: "nothing importable",
  live: "already captured live",
  already_imported: "already imported",
  changed_since_import: "changed since an earlier import",
  conflicting_partial: "unfinished import of another version (needs cleanup)",
  settling: "imported moments ago — re-run in a few minutes",
  unverifiable: "partial import could not be verified",
  too_large: "file too large",
  too_many_events: "too many events",
  unreadable: "unreadable",
  changed_during_run: "changed while importing",
  deferred: "deferred (session cap / time limit)",
  budget: "would exceed the prepaid credit (add credit, then re-run)",
  time_limit: "not read before the time limit",
};

const fmtInt = (n: number): string => Math.round(n).toLocaleString("en-US");
const fmtUsd = (n: number): string => (n > 0 && n < 0.01 ? "less than $0.01" : `$${n.toFixed(2)}`);
/** 0.05 → "5¢", 1.5 → "$1.50". */
const perMillionLabel = (usd: number): string =>
  usd < 1 ? `${Math.round(usd * 100 * 1000) / 1000}¢` : `$${usd.toFixed(2)}`;
const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const sourceLabel = (s: string): string => (s === "claude-code" ? "Claude Code" : "Codex");

function identityLine(identity: ImportRunResult["identity"]): string | null {
  if (!identity) return null;
  const parts = Object.entries(identity).map(([source, attrs]) =>
    `${sourceLabel(source)} ${attrs["user.email"] ?? "(no email)"}` +
      (Object.keys(attrs).filter((k) => k !== "user.email").length ? ` + ${Object.keys(attrs).filter((k) => k !== "user.email").join(", ")}` : ""));
  return parts.length ? `Identity on imported rows: ${parts.join("; ")} (--no-identity to omit)` : null;
}

function billingLines(result: ImportRunResult): string[] {
  const b = result.billing;
  if (!b) return [];
  if (!b.importsBilled) return [`Billing: imported tokens are not billed for this workspace (${fmtInt(b.estimatedTokens)} tokens).`];
  if (b.unlimited) return [`Billing: ${fmtInt(b.estimatedTokens)} tokens; this workspace's token allowance is unlimited, so the import costs nothing.`];
  return [
    `Billing: ${fmtInt(b.estimatedTokens)} tokens ${result.dryRun ? "would cost" : "cost"} about ${fmtUsd(b.estimatedCostUsd)} at ` +
      `${perMillionLabel(b.tokenPriceUsdPerMillion)} per million, after ${fmtInt(b.includedTokensRemaining)} included seat tokens left this month.`,
    `  prepaid credit ${fmtUsd(Math.max(0, b.creditUsd))}: ` +
      (b.affordable ? "affordable" : result.dryRun
        ? "not enough for every session; a real import sends only what fits"
        : "not enough for every session; only what fits was sent (add credit, then re-run)"),
    ...(result.partial
      ? [`  whole window: ${fmtInt(result.partial.requested.sessions)} session(s), ${fmtInt(result.partial.requested.tokens)} tokens, about ` +
          `${fmtUsd(result.partial.requested.costUsd)}; fits: ${fmtInt(result.partial.fits.sessions)} session(s), ${fmtInt(result.partial.fits.tokens)} tokens, ` +
          `about ${fmtUsd(result.partial.fits.costUsd)}`]
      : []),
  ];
}

/** `codetelemetry-connect estimate`: no key; the only request is the public price list. */
async function runEstimateCommand(flags: Parsed["flags"], fetchImpl?: typeof fetch): Promise<number> {
  const rogue = unknownFlag(flags, ESTIMATE_FLAGS);
  if (rogue) {
    out(`Unknown option --${rogue} for estimate.`);
    return 1;
  }
  const source = str(flags, "source") ?? "all";
  if (source !== "all" && source !== "claude-code" && source !== "codex") {
    out("--source must be claude-code, codex or all.");
    return 1;
  }
  const now = Date.now();
  let sinceMs: number | undefined;
  if (hasFlag(flags, "since")) {
    const raw = str(flags, "since");
    const parsed = raw === undefined ? null : parseWhen(raw, now);
    if (parsed === null) {
      out("--since takes a number of days or hours (30d, 90d, 364d) or an ISO date (2026-09-01).");
      return 1;
    }
    sinceMs = parsed;
  }
  const json = flags.json !== undefined && flags.json !== false;
  const estimate = await runEstimate({ source, sinceMs, nowMs: now });
  const apiBase = resolveEndpoints({ apiBase: str(flags, "api-base") }).apiBase;
  const pricing = await fetchPricing(apiBase, fetchImpl);
  const cost = pricing ? priceEstimate(estimate, pricing) : null;
  if (json) {
    out(JSON.stringify({ ...estimate, pricing, cost }, null, 2));
    return 0;
  }
  for (const line of estimateLines(estimate, { pricing, cost, apiBase, now, since: str(flags, "since") })) out(line);
  return 0;
}

function estimateLines(
  e: HistoryEstimate,
  o: { pricing: Awaited<ReturnType<typeof fetchPricing>>; cost: ReturnType<typeof priceEstimate> | null; apiBase: string; now: number; since?: string },
): string[] {
  const lines: string[] = [];
  lines.push("Estimate from local history: nothing was sent and no key was used.");
  lines.push(`Window ${e.window.sinceIso.slice(0, 10)} → ${e.window.untilIso.slice(0, 16).replace("T", " ")} UTC`);
  lines.push("");
  for (const s of e.sources) {
    const tokens = s.tokens.input + s.tokens.output + s.tokens.cacheRead + s.tokens.cacheCreation;
    lines.push(`${sourceLabel(s.source)}: ${fmtInt(s.sessions)} session(s), ${fmtInt(tokens)} tokens (${fmtInt(s.filesFound)} session file(s) found)`);
    for (const [reason, n] of Object.entries(s.skipped)) if (n) lines.push(`  skipped ${n}: ${SKIP_LABELS[reason] ?? reason}`);
  }
  if (e.months.length) {
    lines.push("");
    lines.push("Tokens by month (UTC):");
    for (const m of e.months) lines.push(`  ${m.month}  ${fmtInt(m.sessions).padStart(6)} session(s)  ${fmtInt(m.tokens).padStart(16)} tokens`);
  }
  if (e.oldestEventMs !== null && e.newestEventMs !== null) {
    lines.push(`Oldest session: ${dateOf(e.oldestEventMs)} · newest session: ${dateOf(e.newestEventMs)}`);
  }
  lines.push("");
  if (o.pricing && o.cost) {
    const rate = `${perMillionLabel(o.pricing.tokenPriceUsdPerMillion)} per million tokens`;
    lines.push(o.cost.importsBilled
      ? `Uploading these sessions: about ${fmtUsd(o.cost.uploadCostUsd)} at ${rate} (included seat tokens apply first).`
      : "Uploading these sessions: imported tokens are not billed.");
    lines.push(`At this pace: about ${fmtUsd(o.cost.monthlyUsdOneSeat)}/month for one seat ` +
      `(${fmtInt(e.trailing30dTokens)} tokens in the last 30 days; ${fmtInt(o.pricing.includedTokensPerSeat)} included per seat at ` +
      `${fmtUsd(o.pricing.seatPriceUsdPerMonth)}/month, then ${rate}).`);
  } else {
    lines.push(`${fmtInt(e.totals.tokens)} tokens in total (${fmtInt(e.trailing30dTokens)} in the last 30 days). ` +
      `Prices could not be read; see ${o.apiBase}/estimate`);
  }
  if (e.claudeCleanupPeriodDays !== null) {
    const n = e.claudeCleanupPeriodDays;
    lines.push(`Gone for good: Claude Code deletes transcripts ${n} day(s) after their last activity (cleanupPeriodDays, default 30), ` +
      `so a Claude Code session from before ${dateOf(claudeRetentionCutoffMs(o.now, n))} survives only if CodeTelemetry captured it live or its transcript is still on disk (those are counted above). ` +
      "Codex keeps its rollouts until you remove them.");
  }
  lines.push(`An import never recovers ${IMPORT_NEVER_RECOVERS}; those exist only in live telemetry.`);
  for (const w of e.warnings.slice(0, 10)) lines.push(`warning: ${w}`);
  lines.push("");
  lines.push(`Next: codetelemetry-connect import --dry-run --since ${o.since ?? `${ESTIMATE_DEFAULT_DAYS}d`}`);
  return lines;
}

async function runImportCommand(
  positional: string[],
  flags: Parsed["flags"],
  endpoints: { apiBase?: string; ingestEndpoint?: string },
  settingsOpts: { scope: SettingsScope; path?: string },
  client: OnboardClient,
): Promise<number> {
  const rogue = unknownFlag(flags, IMPORT_FLAGS);
  if (rogue) {
    out(`Unknown option --${rogue} for import.`);
    return 1;
  }
  // The generic parser lets a bare switch swallow the next word, so a key typed
  // after `--dry-run` / `--json` still counts as the positional key.
  const switchValue = (name: string): { on: boolean; key?: string } => {
    const v = flags[name];
    if (v === undefined || v === false) return { on: false };
    if (typeof v === "string" && looksLikeKey(v)) return { on: true, key: v };
    return { on: true };
  };
  const dry = switchValue("dry-run");
  const json = switchValue("json");
  const explicit = positional[1] ?? dry.key ?? json.key;
  const now = Date.now();

  // `--client` / `--codex` (validated by pickClient) narrow the source. pi keeps
  // no local session transcripts the importer can read, so it is refused
  // outright rather than silently importing nothing.
  const PI_REFUSAL = "import reads Claude Code and Codex history only: pi keeps no local session " +
    "transcripts it can read. Use --source claude-code, codex or all.";
  if (client === "kiro") {
    out("Kiro V3 uses the bounded background collector. Use kiro collect; history import does not support this source."); return 1;
  }
  if (client === "cursor" || client === "antigravity" || client === "devin") {
    const label = client === "cursor" ? "Cursor" : client === "antigravity" ? "Antigravity" : "Devin";
    out(`${label} sessions are collected by its hooks as they happen; history import does not support this source. Use --source claude-code, codex or all.`);
    return 1;
  }
  if (client === "pi" || str(flags, "source") === "pi") {
    out(PI_REFUSAL);
    return 1;
  }
  const fromClient = flags.client === undefined && flags.codex !== true ? undefined
    : client === "codex" ? "codex" : "claude-code";
  const sourceRaw = str(flags, "source") ?? fromClient ?? "all";
  if (!["all", "claude-code", "codex"].includes(sourceRaw)) {
    out("--source must be claude-code, codex or all.");
    return 1;
  }
  if (fromClient && str(flags, "source") && str(flags, "source") !== fromClient) {
    out(`--source ${str(flags, "source")} conflicts with --client ${client}.`);
    return 1;
  }
  const source = sourceRaw as "all" | "claude-code" | "codex";
  const paths = {
    claudeSettings: CLIENTS.claude.resolveConfigPath(settingsOpts),
    codexConfig: CLIENTS.codex.resolveConfigPath({ path: str(flags, "codex-config") }),
  };
  const keyEnv = str(flags, "key-env") ?? DEFAULT_KEY_ENV;
  const resolved = resolveImportKey({ explicit, env: process.env[keyEnv], envName: keyEnv, source, paths });
  if ("error" in resolved) {
    out(resolved.error);
    return 1;
  }
  const content = parseContentFlag(str(flags, "content"));
  if (!content) {
    out("--content must be none, live, all, or a comma list of prompts,tools.");
    return 1;
  }
  const when = (name: string): number | undefined | null => {
    if (!hasFlag(flags, name)) return undefined;
    const raw = str(flags, name);
    return raw === undefined ? null : parseWhen(raw, now);
  };
  const sinceMs = when("since");
  const untilMs = when("until");
  if (sinceMs === null || untilMs === null) {
    out("--since/--until take a number of days or hours (30d, 12h) or an ISO date (2026-09-01).");
    return 1;
  }
  const maxSessions = intFlag(flags, "max-sessions");
  const rate = intFlag(flags, "rate");
  const timeLimit = intFlag(flags, "time-limit");
  if (maxSessions === null || rate === null || timeLimit === null) {
    out("--max-sessions, --rate and --time-limit take a positive whole number.");
    return 1;
  }
  const project = textFlag(flags, "project");
  const email = textFlag(flags, "email");
  if (project === null || email === null) {
    out("--project and --email need a value.");
    return 1;
  }
  if (hasFlag(flags, "identity") && flags.identity !== false) {
    out("--no-identity takes no value.");
    return 1;
  }
  const identity = resolveImportIdentity({ source, disabled: flags.identity === false });

  const log = json.on ? undefined : out;
  log?.(`${dry.on ? "Dry run: reading" : "Importing"} local history with ${mask(resolved.key)} (from ${resolved.from})…`);
  const result = await runImport({
    key: resolved.key,
    endpoints,
    source,
    sinceMs,
    untilMs,
    project,
    email,
    identity,
    content: resolveImportContent(content, paths),
    dryRun: dry.on,
    maxSessions,
    ratePerMinute: rate,
    timeLimitMs: timeLimit === undefined ? undefined : timeLimit * 60_000,
    importTool: "connect-cli",
    logger: log,
  });
  if (json.on) {
    out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }

  out("");
  out(`Window ${result.window.sinceIso.slice(0, 10)} → ${result.window.untilIso.slice(0, 16).replace("T", " ")} UTC`);
  const contentLabel = (c: { prompts: boolean; toolDetails: boolean }) =>
    c.prompts || c.toolDetails ? [c.prompts ? "prompt text" : "", c.toolDetails ? "tool inputs" : ""].filter(Boolean).join(" + ") : "no text";
  for (const s of result.sources) {
    out("");
    out(`${s.source === "claude-code" ? "Claude Code" : "Codex"}: ${s.filesFound} session file(s), ${s.sessionsParsed} parsed, ` +
      `content: ${contentLabel(result.content[s.source])}`);
    out(`  ${dry.on ? "would import" : "imported"}: ${s.imported} session(s)` +
      (s.resumed ? ` (${s.resumed} resumed)` : "") +
      `, ${s.events} event(s), ${s.metricPoints} token point(s)`);
    const tok = s.tokens;
    if (tok.input + tok.output + tok.cacheRead + tok.cacheCreation > 0) {
      out(`  tokens: ${tok.input} input, ${tok.output} output, ${tok.cacheRead} cache read, ${tok.cacheCreation} cache write`);
    }
    if (s.months.length) {
      out(`  by month: ${s.months.map((m) => `${m.month} ${m.sessions} session(s) ${fmtInt(m.tokens)} tokens`).join("; ")}`);
    }
    if (s.firstEventMs !== null && s.lastEventMs !== null) out(`  sessions from ${dateOf(s.firstEventMs)} to ${dateOf(s.lastEventMs)}`);
    for (const [reason, n] of Object.entries(s.skipped)) {
      if (n) out(`  skipped ${n}: ${SKIP_LABELS[reason] ?? reason}`);
    }
  }
  const who = identityLine(result.identity);
  if (who) out(`\n${who}`);
  const billing = billingLines(result);
  if (billing.length) out("");
  for (const line of billing) out(line);
  if (result.remaining) out(`\n${result.remaining} session(s) remain — re-run the same command to continue.`);
  for (const c of result.cleanup) out(`  cleanup: ${c.source} ${c.sessionId} → import.plan ${c.plans.join(", ")}`);
  for (const w of result.warnings.slice(0, 20)) out(`warning: ${w}`);
  if (result.warnings.length > 20) out(`…and ${result.warnings.length - 20} more warning(s) (use --json for all)`);
  for (const e of result.errors) out(`error: ${e}`);
  if (dry.on && result.ok) out("\nNothing was sent. Re-run without --dry-run to import.");
  return result.ok ? 0 : 1;
}

/** What a caller may replace: the machine the Cursor collector is installed on,
 *  the service manager the Kiro collector is enabled with, and the fetch
 *  onboarding uses. Tests pass them; the CLI passes none. */
export type RunDeps = { device?: DeviceHost; cursor?: CursorCommandHost; activity?: ActivityHost; kiro?: KiroServiceOptions; fetchImpl?: FetchLike };

export async function run(argv: string[], deps: RunDeps = {}): Promise<number> {
  if (argv[0] === "device") return deviceCommand(argv.slice(1), out, deps.device);
  if(argv[0]==="run") {
    const context=loadWorkspace(argv[1]);const binding=findWorkspaceBinding(process.cwd(), context.name);
    if(binding&&!sameWorkspace(binding,context))throw new Error("Selected context conflicts with this repository.");
    const verified=await verifyScope({key:context.ingestKey,connectivityUrl:resolveEndpoints({apiBase:context.apiBase}).connectivityUrl,expected:context.scope});
    if(verified.state!=="scope_verified")throw new Error(`Workspace is not ready to run: ${verified.state}.`);
    const client=context.clientConfig?.client??"codex";
    const args=argv.slice(argv[2]==="--"?3:2);
    if(client==="codex")writeCodexWorkspaceProfile(context,context.clientConfig);
    if (args.some(arg => arg === "-C" || arg === "--cd" || arg.startsWith("--cd="))) throw new Error("Run uses the saved project directory; connect a different project before changing it.");
    const child=spawn(client,client==="codex"?["--profile",`codetelemetry-${context.name}`,...args]:args,{cwd:workspaceProject(context),stdio:"inherit",env:{...process.env,CODETELEMETRY_WORKSPACE:context.name}});
    return await new Promise<number>((resolve,reject)=>{child.once("error",()=>reject(new Error("Coding client could not start; check its installation.")));child.once("exit",code=>resolve(code??1));});
  }
  const { _, flags } = parse(argv);
  const cmd = _[0];

  if (flags.help || flags.h || cmd === "help") {
    out(HELP);
    return 0;
  }
  // The hook reports a recorded Node.js path that is gone; say so on stderr,
  // where it cannot corrupt a command's output. The two commands that show or
  // repair it themselves are left alone.
  if (cmd !== "cursor" && !(flags.client === "cursor" && (cmd === "login" || looksLikeKey(cmd)))) {
    const notice = cursorNodeNotice(deps.cursor?.home);
    if (notice) process.stderr.write(`${notice}\n`);
  }

  if (cmd === "estimate") return runEstimateCommand(flags);

  if (cmd === "repository-metadata") {
    if (unknownFlag(flags, new Set(["send","state"])) || (flags.state !== undefined && typeof flags.state !== "string") || (flags.send !== undefined && typeof flags.send !== "boolean")) throw new Error("Put --send after the selected files.");
    out(JSON.stringify(await reportRolloutRepositories(_.slice(1), flags.send === true, str(flags, "state"))));
    return 0;
  }

  if (cmd === "join") {
    const rogue = unknownFlag(flags, new Set(["organization-id", "client", "project", "enrich", "reauthorize", "open", "json", "api-base"]));
    if (rogue) throw new Error(`Unknown join option --${rogue}.`);
    if (typeof flags["organization-id"] !== "string" || (flags.client !== "claude" && flags.client !== "codex") ||
      (flags.project !== undefined && typeof flags.project !== "string") ||
      (flags.enrich !== undefined && typeof flags.enrich !== "boolean") ||
      (flags.reauthorize !== undefined && typeof flags.reauthorize !== "boolean")) throw new Error("Use join --organization-id ID --client claude|codex [--project PATH].");
    const result = await joinOrganization({ organizationId: flags["organization-id"], client: flags.client,
      repositoryPath: typeof flags.project === "string" ? flags.project : undefined,
      enrich: typeof flags.enrich === "boolean" ? flags.enrich : undefined,
      reauthorize: flags.reauthorize === true, apiBase: typeof flags["api-base"] === "string" ? flags["api-base"] : undefined },
    { interactive: !flags.json, log: flags.json ? undefined : out,
      open: flags.open !== false && !flags.json ? url => { openBrowser(url); } : undefined });
    if (flags.json) out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 2;
  }
  if (cmd === "import" && flags.workspace !== undefined) {
    const rogue = unknownFlag(flags, new Set(["workspace", "preview", "select", "confirm", "since", "json"]));
    if (rogue) throw new Error(`Unknown workspace-import option --${rogue}; destination and content come from the saved workspace.`);
    if (typeof flags.workspace !== "string" || (flags.preview !== undefined && typeof flags.preview !== "boolean") ||
      (flags.confirm !== undefined && typeof flags.confirm !== "boolean") ||
      (flags.select !== undefined && (typeof flags.select !== "string" || !/^\d+(,\d+)*$/.test(flags.select) || flags.select.length > 400))) throw new Error("Use import --workspace NAME --preview, or --select 1,2 --confirm.");
    const since = typeof flags.since === "string" ? parseWhen(flags.since, Date.now()) : undefined;
    if (since === null || (flags.since !== undefined && typeof flags.since !== "string")) throw new Error("--since takes days, hours, or an ISO date.");
    const result = await importWorkspaceHistory({ name: flags.workspace, preview: flags.preview === true,
      confirm: flags.confirm === true, selections: typeof flags.select === "string" ? flags.select.split(",").map(Number) : undefined,
      sinceMs: since });
    if (flags.json) out(JSON.stringify(result, null, 2));
    else if (result.previewSessions) {
      out(`Local preview for ${flags.workspace}: ${result.previewSessions.length} sessions. Nothing uploaded.`);
      result.previewSessions.forEach((session, i) => out(`${i + 1}. ${session.source} ${session.sessionId} · ${new Date(session.endMs).toISOString()} · ${session.events} events`));
      if (result.remaining) out(`${result.remaining} additional sessions remain; narrow --since for another preview.`);
      out(`Import selected numbers: npx -y @codetelemetry/connect@${CONNECT_VERSION} import --workspace ${flags.workspace} --select 1,2 --confirm`);
    } else out(`Imported ${result.totals.sessions} sessions; ${result.remaining} remain. ${result.errors.slice(0, 3).join(" ")}`);
    return result.ok ? 0 : 1;
  }

  if (cmd === "workspace") {
    if (_[1] === "list") { out(JSON.stringify(listWorkspaces(), null, 2)); return 0; }
    if (_[1] === "use" && _[2]) { const context = loadWorkspace(_[2]); const bindingPath = bindWorkspace(typeof flags.project === "string" ? flags.project : process.cwd(), context); out(JSON.stringify({workspace:bindingOf(context),bindingPath},null,2)); return 0; }
    throw new Error("Use workspace list or workspace use <name>.");
  }
  if (cmd === "bootstrap") {
    let options: BootstrapOptions = {name:_[1]};
    if (typeof flags.plan === "string") {
      const st=fs.lstatSync(flags.plan); if(!st.isFile()||st.size>48*1024) throw new Error("Bootstrap plan must be a regular JSON file within 48 KiB.");
      options={...JSON.parse(fs.readFileSync(flags.plan,"utf8")),name:_[1]};
    }
    if(typeof flags.project === "string") options.repositoryPath=flags.project;
    if(typeof flags["organization-name"] === "string") options.organizationName=flags["organization-name"];
    if(typeof flags["organization-id"] === "string") options.organizationId=flags["organization-id"];
    if(typeof flags.client === "string") options.client=flags.client as "claude"|"codex";
    if (flags.enrich !== undefined) {
      if (typeof flags.enrich !== "boolean") throw new Error("--enrich/--no-enrich must be a boolean flag.");
      options.enrich = flags.enrich;
    }
    const result=await bootstrapWorkspace(options,{apiBase:typeof flags["api-base"] === "string"?flags["api-base"]:undefined});
    out(JSON.stringify(result,null,2)); if(result.status==="authorization_required" && flags.open!==false && !flags.json) openBrowser(String((result as any).authorizationUrl));
    return result.ok?0:2;
  }
  if (cmd === "kiro") return runKiroCommand(_.slice(1), flags, out);
  if (cmd === "public-sessions") return runPublicSessionsCommand(_.slice(1), flags, out);
  if (cmd === "cursor") return runCursorCommand(_.slice(1), flags, out, { connectVersion: CONNECT_VERSION, ...deps.cursor });
  if (cmd === "antigravity" || cmd === "devin") {
    return runActivityCommand(cmd === "antigravity" ? ANTIGRAVITY_CLIENT : DEVIN_CLIENT, _.slice(1), flags as Record<string, string | boolean>, out,
      { connectVersion: CONNECT_VERSION, ...deps.activity });
  }

  const picked = pickClient(flags);
  if (!isOnboardClient(picked)) {
    out(picked);
    return 1;
  }
  const client = picked;
  const settingsOpts = { scope: pickScope(flags), path: typeof flags.settings === "string" ? flags.settings : undefined };
  const endpoints = {
    apiBase: typeof flags["api-base"] === "string" ? (flags["api-base"] as string) : undefined,
    ingestEndpoint: typeof flags.endpoint === "string" ? (flags.endpoint as string) : undefined,
  };
  const onboarding = cmd === "login" || cmd === "doctor" || cmd === "print-config" || (typeof cmd === "string" && looksLikeKey(cmd));
  if (onboarding) {
    const rogue = unknownFlag(flags, ONBOARDING_FLAGS);
    if (rogue) {
      out(`Unknown option --${rogue}; refusing to continue because a misspelled scope fence could target another organization.`);
      return 1;
    }
    const activity = client === "antigravity" || client === "devin";
    const stray = client === "cursor" ? undefined : CURSOR_FLAGS.find(name => hasFlag(flags, name) && !(activity && ACTIVITY_FLAGS.includes(name)));
    if (stray) {
      out(`--${stray === "proxy-settings" ? "no-proxy-settings" : stray} applies only to --client cursor${ACTIVITY_FLAGS.includes(stray) ? ", antigravity or devin" : ""}.`);
      return 1;
    }
  }
  const cursorOptions = client === "cursor" && onboarding ? cursorOptionsFromFlags(flags) : null;
  if (typeof cursorOptions === "string") {
    out(cursorOptions);
    return 1;
  }
  const activityClient = client === "antigravity" || client === "devin";
  if (onboarding && hasFlag(flags, "enrich") && typeof flags.enrich !== "boolean") {
    out("--enrich takes no value; use --enrich or --no-enrich.");
    return 1;
  }
  const common = {
    client,
    endpoints,
    settings: { ...settingsOpts, enrich: flags.enrich as boolean | undefined },
    sendTest: flags.test !== false,
    verify: flags.verify !== false,
    logger: flags.json ? undefined : out,
    ...(cursorOptions ? { cursor: { ...cursorOptions, host: deps.cursor } } : {}),
    ...(activityClient && onboarding ? { activity: { hooksOnly: flags["hooks-only"] === true, hooksManual: flags["hooks-manual"] === true,
      host: { connectVersion: CONNECT_VERSION, ...deps.activity } } } : {}),
    ...(client === "kiro" && deps.kiro ? { kiroService: deps.kiro } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  };
  const expectedScope = expectedScopeFromFlags(flags);
  if (typeof expectedScope === "string") {
    out(expectedScope);
    return 1;
  }

  // print-config: no key, no network.
  if (cmd === "print-config") {
    out(CLIENTS[client].printConfig(resolveEndpoints(endpoints).ingestEndpoint, common.settings.enrich, flags.identity !== false));
    if (client === "pi") out(`\n${PI_EXTENSION_HINT}`);
    if (client === "cursor") out(`\n${CURSOR_SETUP_HINT}\n${CURSOR_CAPTURE_HINT}`);
    return 0;
  }

  // host-metrics: generate the bundled collector's config. No network, no key —
  // the config references the key by env var, so this is safe to run anywhere
  // and safe to check the output into config management.
  if (cmd === "host-metrics") {
    const ep = resolveEndpoints(endpoints);
    let opts: HostMetricsOptions & { configPath: string };
    try {
      opts = hostMetricsOptionsFromFlags(flags, {
        ingestEndpoint: ep.ingestEndpoint,
        paths: defaultHostMetricsPaths(),
        instanceId: defaultInstanceId(),
      });
    } catch (err) {
      out((err as Error).message);
      return 1;
    }

    try {
      if (flags.print === true) {
        process.stdout.write(renderHostMetricsConfig(opts));
        return 0;
      }
      const result = writeHostMetricsConfig(opts);
      if (flags.json) {
        out(JSON.stringify(result, null, 2));
        return 0;
      }
      out(`${result.created ? "Wrote" : "Updated"} ${result.path}`);
      if (result.backupPath) out(`Previous config backed up to ${result.backupPath}`);
      out(`Exporting to ${opts.endpoint} every ${opts.intervalSec ?? 60}s as ${opts.instanceId}`);
      if (result.requiredEnv.length) {
        out("");
        out("Before starting the collector, set the ingest key in its environment:");
        for (const v of result.requiredEnv) out(`  ${v}=cot_…`);
      }
      out("");
      out("Then run:  otelcol-contrib --config " + result.path);
      out("Setup and troubleshooting: docs/otel/agentd-host-metrics.md");
      return 0;
    } catch (err) {
      out(`Could not generate the host-metrics config: ${(err as Error).message}`);
      return 1;
    }
  }

  // import: session-history backfill (#165).
  if (cmd === "import") {
    return runImportCommand(_, flags, endpoints, settingsOpts, client);
  }

  // doctor: reuse the configured key.
  if (cmd === "doctor") {
    const path = CLIENTS[client].resolveConfigPath(settingsOpts);
    const key = CLIENTS[client].readKey(path);
    if (!key) {
      // "No ACTIVE key" — a commented-out exporter reads as not configured, which
      // is exactly what Codex sees, so don't imply the file is empty.
      const flag = CLIENTS[client].cliFlag;
      out(`No active CodeTelemetry key found in ${path} (a commented-out exporter doesn't count).`);
      out(`Run \`codetelemetry-connect <key>${flag}\` or \`codetelemetry-connect login${flag}\` first.`);
      return 1;
    }
    const ep = resolveEndpoints(endpoints);
    if (Object.keys(expectedScope).length > 0) {
      const preflight = await verifyScope({ key, connectivityUrl: ep.connectivityUrl, expected: expectedScope });
      if (preflight.state !== "scope_verified") {
        out(preflight.state === "wrong_scope"
          ? `Wrong organization/tenant/billing attribution (${(preflight.mismatches ?? []).join(", ") || "scope mismatch"}); no probe was sent.`
          : preflight.state === "budget_exhausted"
            ? "The key has the expected scope, but its billing pool is exhausted; no probe was sent."
            : preflight.state === "invalid_key"
              ? "The key is invalid or revoked; no probe was sent."
              : `Could not verify the expected key scope (${preflight.state}); no probe was sent.`);
        return 1;
      }
    }
    out(`Re-testing ${mask(key)} → ${ep.ingestEndpoint}`);
    const test = await sendTestEvent({ key, ingestEndpoint: ep.ingestEndpoint });
    if (!test.ok) {
      out(test.httpStatus === 401
        ? "Invalid or revoked key (ingest returned HTTP 401)."
        : test.httpStatus === 402
          ? "The expected billing pool is exhausted (ingest returned HTTP 402)."
          : `Test event rejected (HTTP ${test.httpStatus}).`);
      return 1;
    }
    const verify = await confirmLanded({ key, connectivityUrl: ep.connectivityUrl, probeId: test.probeId, expected: expectedScope });
    const destination = verify.scope?.teamId ? `organization ${verify.scope.teamId}` : "personal scope";
    out(verify.landed
      ? `✓ Telemetry landed in ${verify.elapsedMs}ms; destination ${destination}; billing ${verify.scope?.billingAccountId ?? "unreported"}.`
      : verify.state === "wrong_scope"
        ? `Wrong organization/tenant/billing attribution (${(verify.mismatches ?? []).join(", ") || "scope mismatch"}).`
        : verify.state === "budget_exhausted"
          ? "The key is valid, but its billing pool is exhausted."
          : verify.state === "dashboard_read_failure"
            ? "Ingest accepted the probe, but the dashboard read failed."
            : verify.state === "invalid_key"
              ? "The key is invalid or revoked."
              : "Probe accepted but not confirmed within the ingestion-delay window.");
    return verify.landed ? 0 : 1;
  }

  // Cursor: refuse what this machine cannot support before a key is requested
  // (login) or used (a pasted key). Nothing has been written at this point.
  if (cursorOptions && (cmd === "login" || looksLikeKey(cmd))) {
    try {
      const plan = cursorPreflight({
        scope: settingsOpts.scope, configPath: settingsOpts.path, hooksOnly: cursorOptions.hooksOnly, hooksManual: cursorOptions.hooksManual,
        clearNetwork: cursorOptions.clearNetwork, ingestEndpoint: resolveEndpoints(endpoints).ingestEndpoint, host: deps.cursor,
      });
      if (!flags.json) for (const notice of plan.notices) out(notice);
    } catch (error) {
      if (!(error instanceof CursorPreflightRefusal)) throw error;
      out(flags.json ? JSON.stringify({ ok: false, error: "preflight_refused", reason: error.reason, message: error.message }, null, 2) : error.message);
      return 1;
    }
  }

  // login: device flow.
  if (cmd === "login") {
    const ep = resolveEndpoints(endpoints);
    const code = await requestDeviceCode(ep, deps.fetchImpl ?? fetch, undefined, expectedScope);
    // Prefill the code in the URL so the /activate page is one click.
    const expectedTeam = expectedScope.teamId || undefined;
    const activateUrl = `${code.verificationUri}?code=${encodeURIComponent(code.userCode)}` +
      `${expectedTeam ? `&teamId=${encodeURIComponent(expectedTeam)}` : ""}` +
      `${code.scopeFenced ? "&scope=v1" : ""}`;
    out("");
    out("  To connect, approve in your browser:");
    out(`    ${activateUrl}`);
    out(`    code: ${code.userCode}`);
    // Auto-open the browser (like `gh auth login`) unless --no-open or --json.
    if (flags.open !== false && !flags.json && openBrowser(activateUrl)) {
      out("  Opening your browser…");
    }
    out("");
    out("  Waiting for approval…");
    const result = await onboard({
      ...common,
      expectedScope,
      getKey: async () => {
        // Track the server's actual poll cadence AND expiry window rather than the
        // client's hardcoded fallbacks.
        const k = await pollForKey(ep, code.deviceCode, {
          intervalMs: code.interval * 1000,
          timeoutMs: code.expiresIn * 1000,
          scopeFenced: code.scopeFenced,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        });
        return { apiKey: k.apiKey, ingestEndpoint: k.ingestEndpoint, scope: k.scope };
      },
    });
    if (flags.json) out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }

  // default: a pasted key.
  if (looksLikeKey(cmd)) {
    const result = await onboard({ ...common, key: cmd, expectedScope });
    if (flags.json) out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }

  out(HELP);
  return cmd ? 1 : 0;
}
