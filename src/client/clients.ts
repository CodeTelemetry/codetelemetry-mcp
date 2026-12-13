// The clients onboarding can configure, one descriptor each: where the client
// reads its config, how its OTEL block is written and read back, and what the
// config looks like without a key. The CLI (`--client`), the MCP tools
// (`client`) and the onboard orchestrator all resolve a client here, so a new
// client is one descriptor (plus its writer), not another claude/codex ternary.
// The set of ids is ONBOARD_CLIENTS (assistants.ts), the registry's twin.

import fs from "node:fs";
import {kiroContentPolicy, resolveKiroConfigPath, writeKiroConfig, readKiroKey, readKiroSummary} from "./kiro/config.ts";
import { CURSOR_CONFIG_KIND, readCursorKey, readCursorSummary, resolveCursorConfigPath, writeCursorConfig } from "./cursor/config.ts";
import { ACTIVITY_CLI, activityPaths, readActivityConfig, type ActivityClient } from "./hooks/client.ts";
import { ANTIGRAVITY_CLIENT } from "./antigravity/client.ts";
import { DEVIN_CLIENT } from "./devin/client.ts";
import { resolveSettingsPath, type SettingsScope } from "./config.ts";
import { buildEnvBlock, readSettingsSummary, writeSettings, type WriteResult } from "./settings.ts";
import { buildOtelSection, readCodexKey, readCodexSummary, resolveCodexConfigPath, writeCodexConfig } from "./codexConfig.ts";
import { buildPiOtelBlock, readPiKey, readPiSummary, resolvePiConfigPath, writePiConfig } from "./piConfig.ts";
import { ONBOARD_CLIENTS, isOnboardClient, type OnboardClient } from "./assistants.ts";

export type ClientSummary = {
  exists: boolean;
  otelKeys: string[];
  hasKey: boolean;
  /** pi only: whether its pi-otel exporter extension appears installed. */
  extensionInstalled?: boolean;
};

export type ClientDescriptor = {
  id: OnboardClient;
  label: string;
  /** What the written settings are called in progress lines. */
  noun: string;
  /** The CLI flag that selects this client (empty for the default). */
  cliFlag: string;
  resolveConfigPath(opts: { scope?: SettingsScope; path?: string }): string;
  write(opts: { key: string; ingestEndpoint: string; configPath: string; enrich?: boolean; repositoryObservation?: boolean; backup?: boolean }): WriteResult;
  readKey(configPath: string): string | null;
  readSummary(configPath: string): ClientSummary;
  /** The config block with a placeholder key (print-config). */
  /** `identity` is read by Cursor only: whether the block sends the account email. */
  printConfig(ingestEndpoint: string, enrich?: boolean, identity?: boolean): string;
};

/** How Cursor is set up. Its settings file alone collects nothing: the hooks
 *  and the background collector come from the Connect command. */
export const CURSOR_SETUP_HINT = "Cursor is set up by running `npx -y @codetelemetry/connect login --client cursor` on the machine where the workspace lives. " +
  "It installs eight hooks and a background collector; the settings file alone collects nothing.";

/** What each capture option of the Cursor settings sends. */
export const CURSOR_CAPTURE_HINT = "content.prompts sends prompt text, the reply of each turn and the model's reasoning. " +
  "content.toolDetails sends tool commands, tool output, the error text of a failed call, file paths, the content of files read and written, and the workspace path. " +
  "identity.email sends your Cursor account email. Tool names, durations, exit codes, sizes, models and token counts are sent with every setting.";

/** How Antigravity and Devin are set up: like Cursor, by the Connect command. */
export const ACTIVITY_SETUP_HINT = (client: ActivityClient): string =>
  `${client.label} is set up by running \`${ACTIVITY_CLI} login --client ${client.id}\` on the machine where the agent runs. ` +
  "It installs hook entries and a background collector; the settings file alone collects nothing.";

/** A descriptor for an activity-hook client: its settings are written by the install, never by this table. */
function activityDescriptor(client: ActivityClient): ClientDescriptor {
  const resolve = (opts: { path?: string }) => opts.path ?? activityPaths(client).config;
  return {
    id: client.id, label: client.label, noun: "collector settings", cliFlag: ` --client ${client.id}`,
    resolveConfigPath: opts => resolve(opts),
    write: () => { throw new Error(ACTIVITY_SETUP_HINT(client)); },
    readKey: file => { try { return readActivityConfig(client, file).key; } catch { return null; } },
    readSummary: file => {
      const exists = fs.existsSync(file);
      try {
        const config = readActivityConfig(client, file);
        return { exists, otelKeys: ["ingestEndpoint", "content", "hooksFile"], hasKey: /^cot_/.test(config.key) };
      } catch {
        return { exists, otelKeys: [], hasKey: false };
      }
    },
    printConfig: (ingestEndpoint, enrich) => JSON.stringify({ kind: client.configKind, version: 1, enabled: true, key: "cot_<YOUR_INGEST_KEY>", ingestEndpoint,
      stateDir: `<HOME>/.local/state/codetelemetry/${client.dirName}`, content: { prompts: enrich ?? true, toolDetails: enrich ?? true }, network: {}, node: { execPath: "<NODE>" },
      hooksFile: client.hooksFile("<HOME>"), createdByConnect: false }, null, 2),
  };
}

/** Claude Code's configured key: the bearer token in its OTLP headers env. */
export function readClaudeKey(settingsPath: string): string | null {
  if (!fs.existsSync(settingsPath)) return null;
  try {
    const headers = JSON.parse(fs.readFileSync(settingsPath, "utf8"))?.env?.OTEL_EXPORTER_OTLP_HEADERS;
    const match = typeof headers === "string" ? /Bearer\s+(cot_[A-Za-z0-9_-]+)/.exec(headers) : null;
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export const CLIENTS: Readonly<Record<OnboardClient, ClientDescriptor>> = Object.freeze({
  kiro: {
    id:"kiro",label:"Kiro",noun:"collector settings",cliFlag:" --client kiro",
    resolveConfigPath:opts=>resolveKiroConfigPath({path:opts.path}),write:writeKiroConfig,readKey:readKiroKey,readSummary:readKiroSummary,
    printConfig:(ingestEndpoint,enrich)=>JSON.stringify({kind:"codetelemetry-kiro-v3",version:1,enabled:true,key:"cot_<YOUR_INGEST_KEY>",ingestEndpoint,
      sourceRoot:"<HOME>/.kiro/sessions",stateDir:"<HOME>/.local/state/codetelemetry/kiro-v3",backfill:false,content:kiroContentPolicy(enrich)},null,2),
  },
  cursor: {
    id: "cursor",
    label: "Cursor",
    noun: "collector settings",
    cliFlag: " --client cursor",
    resolveConfigPath: (opts) => resolveCursorConfigPath({ path: opts.path }),
    // Settings only. Onboarding installs the hooks and the collector around this.
    write: (opts) => writeCursorConfig({
      key: opts.key, ingestEndpoint: opts.ingestEndpoint, configPath: opts.configPath, enrich: opts.enrich, backup: opts.backup,
    }),
    readKey: readCursorKey,
    readSummary: readCursorSummary,
    printConfig: (ingestEndpoint, enrich, identity = true) => JSON.stringify({
      kind: CURSOR_CONFIG_KIND, version: 1, enabled: true, key: "cot_<YOUR_INGEST_KEY>", ingestEndpoint,
      stateDir: "<HOME>/.local/state/codetelemetry/cursor-hooks-v1", content: { prompts: enrich ?? true, toolDetails: enrich ?? true },
      identity: { email: identity }, network: {}, node: { execPath: "<NODE>" }, hooksFile: "<HOME>/.cursor/hooks.json", createdByConnect: false,
    }, null, 2),
  },
  antigravity: activityDescriptor(ANTIGRAVITY_CLIENT),
  devin: activityDescriptor(DEVIN_CLIENT),
  claude: {
    id: "claude",
    label: "Claude Code",
    noun: "OTEL vars",
    cliFlag: "",
    resolveConfigPath: (opts) => resolveSettingsPath({ scope: opts.scope, path: opts.path }),
    write: (opts) => writeSettings({
      key: opts.key, ingestEndpoint: opts.ingestEndpoint, settingsPath: opts.configPath, enrich: opts.enrich, repositoryObservation: opts.repositoryObservation, backup: opts.backup,
    }),
    readKey: readClaudeKey,
    readSummary: readSettingsSummary,
    printConfig: (ingestEndpoint, enrich) =>
      JSON.stringify({ env: buildEnvBlock("<YOUR_INGEST_KEY>", ingestEndpoint, enrich) }, null, 2),
  },
  codex: {
    id: "codex",
    label: "Codex",
    noun: "OTEL keys",
    cliFlag: " --codex",
    // `--scope project` is a Claude concept; for Codex an explicit path is the
    // only override.
    resolveConfigPath: (opts) => resolveCodexConfigPath({ path: opts.path }),
    write: (opts) => writeCodexConfig({
      key: opts.key, ingestEndpoint: opts.ingestEndpoint, configPath: opts.configPath, enrich: opts.enrich, repositoryObservation: opts.repositoryObservation, backup: opts.backup,
    }),
    readKey: readCodexKey,
    readSummary: readCodexSummary,
    printConfig: (ingestEndpoint, enrich) => buildOtelSection("cot_<YOUR_INGEST_KEY>", ingestEndpoint, enrich),
  },
  pi: {
    id: "pi",
    label: "pi",
    noun: "otel settings",
    cliFlag: " --client pi",
    resolveConfigPath: (opts) => resolvePiConfigPath({ path: opts.path }),
    write: (opts) => writePiConfig({
      key: opts.key, ingestEndpoint: opts.ingestEndpoint, configPath: opts.configPath, enrich: opts.enrich, backup: opts.backup,
    }),
    readKey: readPiKey,
    readSummary: readPiSummary,
    printConfig: (ingestEndpoint, enrich) =>
      JSON.stringify({ otel: buildPiOtelBlock("cot_<YOUR_INGEST_KEY>", ingestEndpoint, enrich) }, null, 2),
  },
});

/** What a pi user still has to do once its config is written. */
export const PI_EXTENSION_HINT = "pi exports through its pi-otel extension: run `pi install npm:pi-otel` once, then start pi.";

/** Resolve a `--client` / MCP `client` value; undefined means Claude Code. */
export function resolveClient(name: unknown): ClientDescriptor {
  if (name === undefined) return CLIENTS.claude;
  if (isOnboardClient(name)) return CLIENTS[name];
  throw new Error(`unknown client ${JSON.stringify(name)} (expected one of: ${ONBOARD_CLIENTS.join(", ")})`);
}
