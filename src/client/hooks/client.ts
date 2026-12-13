// The lifecycle of an activity-hook client (Antigravity, Devin) on one machine,
// and its `<client> ...` subcommands: install after a preflight, enable,
// disable, uninstall, purge, status, collect, retry-rejected and, for a plugin
// without a service manager, drain. An install either completes or puts back
// what it found, as Cursor's does (../cursor/command.ts); this is the same
// order with the client's hook file and names as parameters.

import { hookCommand, launcherCommand, windowsPath } from "../collector/windows.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { replaceFileSync } from "../collector/state.ts";
import { collectorServiceManager, collectorUnitPath, installCollectorRuntime, ownedCollectorUnit, removeCollectorUnit, renderCollectorService,
  startCollectorService, stopCollectorService, writeCollectorUnit, type CollectorServiceHost, type CollectorServiceSpec,
  type ServiceExecute } from "../collector/service.ts";
import { CURSOR_NODE_MAJOR, cursorNetworkFromEnv, cursorNodePaths, cursorProxyDisplay, isSafeCursorPath, writeCursorFileAtomic,
  type CursorNetwork, type CursorNode } from "../cursor/config.ts";
import type { FetchLike } from "../otlp.ts";
import { HookCollector, claimHookState, hookDestinationHash, hookStateFiles, hookTransport, readHookHealth, requestHookRetryRejected,
  runHookCollector, writeHookHealth, type HookHealthFile, type HookSource } from "./collector.ts";
import type { ActivityPolicy } from "./activity.ts";
import { activityCollectorLauncher, activityHookLauncher } from "./launchers.ts";
import type { ActivitySpoolLine } from "./program.ts";

export const ACTIVITY_CLI = "npx -y @codetelemetry/connect";
const CONFIG_BYTES = 64 * 1024;
const SNAPSHOT_BYTES = 1024 * 1024;

export type HooksFileState = "installed" | "missing" | "partial";

/** One activity-hook client: its names, its hook program, and how its agent's
 *  hook file is edited. */
export type ActivityClient = {
  id: "antigravity" | "devin";
  label: string;
  /** Marker comment of every generated file and of the service unit. */
  marker: string;
  /** `kind` of its settings file. */
  configKind: string;
  /** Directory name under ~/.config, ~/.local/share and ~/.local/state /codetelemetry. */
  dirName: string;
  service: CollectorServiceSpec;
  source: HookSource<ActivitySpoolLine, ActivityPolicy>;
  program(opts: { stateDir: string; policy: ActivityPolicy }): string;
  /** What the hook launcher prints first, when the agent reads an answer. */
  response?: string;
  /** The agent's hook file Connect edits, by default. */
  hooksFile(home: string): string;
  /** A directory the client's own files must stay out of. */
  agentDirectory(home: string): string;
  installHooks(hooksFile: string, command: string): { status: "created" | "updated" | "unchanged"; backupPath?: string };
  removeHooks(hooksFile: string, createdByConnect: boolean): boolean;
  hooksState(hooksFile: string, command?: string): HooksFileState;
  /** The entries to paste, for `--hooks-manual`. */
  manualBlock(command: string): string;
  /** Lines `login` prints after an install. */
  notes: string[];
};

export type ActivityConfig = {
  kind: string;
  version: 1;
  enabled: boolean;
  key: string;
  ingestEndpoint: string;
  stateDir: string;
  content: ActivityPolicy;
  network: CursorNetwork;
  node: CursorNode;
  hooksFile: string;
  /** Connect created the hook file: uninstall may remove it once it holds nothing else. */
  createdByConnect: boolean;
};

export type ActivityHost = {
  home?: string;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  uid?: number;
  execute?: ServiceExecute;
  env?: NodeJS.ProcessEnv;
  node?: CursorNode;
  runtimeSource?: string;
  extension?: ".ts" | ".js";
  now?: () => number;
  bootId?: string;
  fetchImpl?: FetchLike;
  connectVersion?: string;
  sleep?: (ms: number) => Promise<void>;
};

export type ActivityStep = { name: string; ok: boolean; detail: string };
export type ActivityResult = { ok: boolean; detail: string; lines: string[]; warnings?: string[]; removed?: string[] };

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const present = (file: string): boolean => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const errorText = (error: unknown): string => String((error as Error)?.message ?? error);

// ---------------------------------------------------------------------------
// Paths and settings

export function activityPaths(client: Pick<ActivityClient, "dirName" | "hooksFile">, home: string = os.homedir()) {
  const shareDir = path.join(home, ".local", "share", "codetelemetry", client.dirName);
  return {
    config: path.join(home, ".config", "codetelemetry", `${client.dirName}.json`),
    shareDir,
    stateDir: path.join(home, ".local", "state", "codetelemetry", client.dirName),
    hooksFile: client.hooksFile(home),
    hook: path.join(shareDir, windowsPath(shareDir) ? "hook.cmd" : "hook.sh"),
    hookProgram: path.join(shareDir, "hook.cjs"),
    collectorLauncher: path.join(shareDir, windowsPath(shareDir) ? "collector.cjs" : "collector.sh"),
  };
}

export function readActivityConfig(client: Pick<ActivityClient, "configKind" | "label">, file: string): ActivityConfig {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > CONFIG_BYTES) throw new Error(`${client.label} settings are not a regular file within bounds`);
  const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isRecord(value) || value.kind !== client.configKind) throw new Error(`not ${client.label} collector settings`);
  if (value.version !== 1) throw new Error(`unsupported ${client.label} settings version`);
  const content = value.content, node = value.node, network = value.network;
  if (typeof value.enabled !== "boolean" || typeof value.key !== "string" || !/^cot_[A-Za-z0-9_-]{8,}$/.test(value.key) ||
    typeof value.ingestEndpoint !== "string" || !/^https?:\/\//.test(value.ingestEndpoint) || typeof value.stateDir !== "string" ||
    !path.isAbsolute(value.stateDir) || !isRecord(content) || typeof content.prompts !== "boolean" || typeof content.toolDetails !== "boolean" ||
    !isRecord(node) || typeof node.execPath !== "string" || !path.isAbsolute(node.execPath) || !isRecord(network) ||
    typeof value.hooksFile !== "string" || !path.isAbsolute(value.hooksFile) || typeof value.createdByConnect !== "boolean") {
    throw new Error(`invalid ${client.label} settings`);
  }
  const text = (key: string): string | undefined => typeof network[key] === "string" ? network[key] as string : undefined;
  return {
    kind: client.configKind, version: 1, enabled: value.enabled, key: value.key, ingestEndpoint: value.ingestEndpoint, stateDir: value.stateDir,
    content: { prompts: content.prompts, toolDetails: content.toolDetails },
    network: { ...(text("httpsProxy") ? { httpsProxy: text("httpsProxy") } : {}), ...(text("noProxy") ? { noProxy: text("noProxy") } : {}),
      ...(text("extraCaCerts") ? { extraCaCerts: text("extraCaCerts") } : {}) },
    node: { execPath: node.execPath, ...(typeof node.commandPath === "string" && path.isAbsolute(node.commandPath) ? { commandPath: node.commandPath } : {}) },
    hooksFile: value.hooksFile, createdByConnect: value.createdByConnect,
  };
}

function persist(file: string, config: ActivityConfig): void {
  const body = `${JSON.stringify(config, null, 2)}\n`;
  if (Buffer.byteLength(body) > CONFIG_BYTES) throw new Error("collector settings exceed their bound");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeCursorFileAtomic(file, body, 0o600);
}

export function readActivityKey(client: ActivityClient, file: string): string | null {
  try {
    return readActivityConfig(client, file).key;
  } catch {
    return null;
  }
}

export function activityCaptureSummary(client: Pick<ActivityClient, "id">, content: ActivityPolicy): string {
  const login = `login --client ${client.id}`;
  const parts = [content.prompts ? "prompt text" : null, content.toolDetails ? "tool commands, tool output, error text and the workspace path" : null].filter(Boolean);
  return parts.length
    ? `Capture: ${parts.join(", ")} (turn off: ${login} --no-enrich). Tool names, outcomes, exit codes and sizes are sent with every setting.`
    : `Capture: metadata only: tool names, outcomes, exit codes and sizes (turn on prompt text and tool details: ${login} --enrich).`;
}

// ---------------------------------------------------------------------------
// Format check, preflight and install

export type ActivityFormatCheck = { state: "supported" | "unsupported" | "key_refused" | "refused" | "unverified"; detail: string };

/** Ask the ingest endpoint whether it serves the client's source format: an
 *  empty envelope under the format header. */
export async function checkActivityFormat(client: ActivityClient, opts: { key: string; ingestEndpoint: string; fetchImpl?: FetchLike; env?: NodeJS.ProcessEnv }): Promise<ActivityFormatCheck> {
  const post = hookTransport(client.source as HookSource<ActivitySpoolLine, unknown>, { endpoint: opts.ingestEndpoint, key: opts.key, fetchImpl: opts.fetchImpl, env: opts.env });
  const result = await post('{"resourceLogs":[]}', randomUUID());
  if (result.outcome === "ok" || (result.outcome === "rejected" && result.detail === "invalid")) return { state: "supported", detail: `The service accepts ${client.label} records.` };
  if (result.outcome === "unsupported") return { state: "unsupported", detail: `The service does not accept ${client.label} records yet.` };
  if (result.outcome === "auth") return { state: "key_refused", detail: `The ingest key was refused (HTTP ${result.httpStatus}).` };
  if (result.outcome === "rejected") return { state: "refused", detail: `The ingest endpoint refused the ${client.label} format check (HTTP ${result.httpStatus}).` };
  return { state: "unverified", detail: `Could not confirm that the service accepts ${client.label} records (${result.outcome}). The collector checks again when it sends.` };
}

export type ActivityPlan = {
  home: string; host: ActivityHost; platform: NodeJS.Platform; configPath: string; shareDir: string; stateDir: string; hooksFile: string;
  unitPath: string; service: boolean; mergeHooks: boolean; network: CursorNetwork; node: CursorNode; prior: ActivityConfig | null;
};

export class ActivityPreflightRefusal extends Error {}

/** Everything an install needs to know, checked before a key is requested:
 *  nothing is written here. */
export function activityPreflight(client: ActivityClient, opts: { configPath?: string; hooksOnly?: boolean; hooksManual?: boolean; network?: "stored"; host?: ActivityHost } = {}): ActivityPlan {
  const host = opts.host ?? {}, refuse = (message: string): never => { throw new ActivityPreflightRefusal(`${message} Nothing was installed.`); };
  const platform = host.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") refuse(`${client.label} collection supports Linux, macOS and Windows.`);
  const nodeVersion = host.nodeVersion ?? process.versions.node;
  if (!(Number(nodeVersion.split(".")[0]) >= CURSOR_NODE_MAJOR)) refuse(`${client.label} collection requires Node.js ${CURSOR_NODE_MAJOR} or newer; this is Node.js ${nodeVersion}.`);
  const home = host.home ?? os.homedir(), defaults = activityPaths(client, home);
  const configPath = path.resolve(opts.configPath ?? defaults.config);
  let prior: ActivityConfig | null = null;
  if (present(configPath)) {
    try {
      prior = readActivityConfig(client, configPath);
    } catch (error) {
      refuse(`The existing settings file ${configPath} cannot be used (${errorText(error)}). Move it away, or run \`${ACTIVITY_CLI} ${client.id} uninstall --purge\`.`);
    }
  }
  const stateDir = prior?.stateDir ?? defaults.stateDir, hooksFile = prior?.hooksFile ?? defaults.hooksFile;
  for (const [label, value] of [["home directory", home], ["install directory", defaults.shareDir], ["state directory", stateDir], ["settings path", configPath]] as const) {
    if (isSafeCursorPath(value)) continue;
    if (platform === "win32") refuse(`The ${label} must be a local drive path without shell metacharacters.`);
    refuse(`${client.label} runs hook commands through a shell, so the ${label} ${JSON.stringify(value)} cannot be used: a path may only contain letters, digits and . _ / @ + - (no spaces).`);
  }
  const agent = client.agentDirectory(home);
  for (const directory of [defaults.shareDir, stateDir]) {
    if (directory === agent || directory.startsWith(`${agent}${path.sep}`)) refuse(`${directory} is inside ${client.label}'s own directory; CodeTelemetry keeps its files outside it.`);
  }
  const network = opts.network === "stored" ? prior?.network ?? {} : (() => {
    try {
      return cursorNetworkFromEnv(host.env ?? process.env);
    } catch (error) {
      return refuse(`${errorText(error).replace(/Cursor/g, client.label)}.`);
    }
  })();
  const service = opts.hooksOnly !== true;
  if (service && !collectorServiceManager({ home, platform, uid: host.uid, execute: host.execute }).available) refuse(`No per-user service manager is available to run the ${client.label} collector. Run with --hooks-only and start the collector under your own supervisor.`);
  const unitPath = collectorUnitPath(client.service, { home, platform, uid: host.uid, execute: host.execute });
  if (service && present(unitPath) && !ownedCollectorUnit(client.service, unitPath)) refuse(`${unitPath} exists and was not written by Connect; it is left as it is.`);
  if (opts.hooksManual !== true) {
    try {
      client.hooksState(hooksFile);
    } catch (error) {
      refuse(errorText(error));
    }
  }
  return { home, host, platform, configPath, shareDir: defaults.shareDir, stateDir, hooksFile, unitPath, service, mergeHooks: opts.hooksManual !== true,
    network, node: host.node ?? cursorNodePaths({ env: host.env }), prior };
}

type Snapshot = { file: string; bytes: Buffer | null; mode: number };
function snapshot(file: string): Snapshot {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { file, bytes: null, mode: 0 };
  if (!stat.isFile() || stat.size > SNAPSHOT_BYTES) throw new Error(`${file} is not a regular file Connect can replace.`);
  return { file, bytes: fs.readFileSync(file), mode: stat.mode & 0o777 };
}
function restore(saved: Snapshot): void {
  if (saved.bytes === null) fs.rmSync(saved.file, { force: true });
  else replaceFileSync(saved.file, saved.bytes, saved.mode);
}
function owned(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${directory} must be a directory, not a link`);
  if ((stat.mode & 0o777) !== 0o700) fs.chmodSync(directory, 0o700);
}
function writeExecutable(file: string, body: string): void {
  writeCursorFileAtomic(file, body, 0o700);
}
/** Directories from `directory` up to the home directory that do not exist yet. */
function absent(home: string, directory: string): string[] {
  const out: string[] = [];
  for (let current = directory, depth = 0; depth < 16 && current !== home && current !== path.dirname(current); depth++) {
    if (present(current)) break;
    out.push(current);
    current = path.dirname(current);
  }
  return out;
}

export type ActivityInstallOptions = {
  key: string; ingestEndpoint: string;
  /** true turns prompt and tool-detail capture on, false off, undefined keeps the stored choice (on for a first install). */
  enrich?: boolean;
  checkFormat?: boolean;
  log?: (line: string) => void;
};
export type ActivityInstallResult = { steps: ActivityStep[]; summary: string[]; capture: string; hooks: HooksFileState; service: "started" | "not_installed"; advice: string[] };

/** Settings, hook program and launcher, runtime and collector launcher,
 *  service, then the hook entries, so hooks never exist without a collector.
 *  A failure at any point undoes every earlier step. */
export async function installActivityClient(client: ActivityClient, plan: ActivityPlan, opts: ActivityInstallOptions): Promise<ActivityInstallResult> {
  const log = opts.log ?? (() => {}), steps: ActivityStep[] = [];
  const done = (name: string, detail: string): void => { steps.push({ name, ok: true, detail }); log(detail); };
  if (opts.checkFormat !== false) {
    const check = await checkActivityFormat(client, { key: opts.key, ingestEndpoint: opts.ingestEndpoint, fetchImpl: plan.host.fetchImpl, env: plan.host.env })
      .catch(error => { throw new Error(`The format check could not be made (${errorText(error)}). Nothing was installed.`); });
    if (check.state !== "supported" && check.state !== "unverified") throw new Error(`${check.detail} Nothing was installed.`);
    done("check_format", check.detail);
  }
  const { home, host, configPath, shareDir, stateDir, hooksFile } = plan, files = activityPaths(client, home);
  const manager: CollectorServiceHost = { home, platform: plan.platform, uid: host.uid, execute: host.execute };
  const made = [...new Set([shareDir, stateDir, path.dirname(configPath), path.dirname(plan.unitPath), path.dirname(hooksFile)].flatMap(directory => absent(home, directory)))];
  let release: () => Promise<void>;
  try {
    release = await claimHookState(shareDir, client.label, host.bootId);
  } catch (error) {
    throw new Error(/already running/.test(errorText(error))
      ? `Another codetelemetry-connect command is changing the ${client.label} installation. Nothing was changed.` : `The ${client.label} install lock could not be taken (${errorText(error)}).`);
  }
  const undo: Array<() => void> = [];
  try {
    const saved = [configPath].map(snapshot);
    undo.push(() => saved.forEach(restore));
    const content: ActivityPolicy = opts.enrich === undefined ? plan.prior?.content ?? { prompts: true, toolDetails: true }
      : { prompts: opts.enrich, toolDetails: opts.enrich };
    const config: ActivityConfig = { kind: client.configKind, version: 1, enabled: true, key: opts.key, ingestEndpoint: opts.ingestEndpoint, stateDir, content,
      network: plan.network, node: plan.node, hooksFile, createdByConnect: plan.mergeHooks && !present(hooksFile) ? true : plan.prior?.createdByConnect ?? false };
    persist(configPath, config);
    done("write_config", `${plan.prior ? "Updated" : "Created"} ${configPath}`);

    const programs = [files.hook, files.hookProgram].map(snapshot);
    undo.push(() => programs.forEach(restore));
    owned(shareDir);
    owned(stateDir);
    owned(hookStateFiles(stateDir).spool);
    writeExecutable(files.hookProgram, client.program({ stateDir, policy: content }));
    writeExecutable(files.hook, activityHookLauncher({ marker: client.marker, stateDir, program: files.hookProgram, node: plan.node, response: client.response }));
    fs.rmSync(hookStateFiles(stateDir).nodePath, { force: true });
    fs.rmSync(hookStateFiles(stateDir).nodeStale, { force: true });
    done("install_hook_program", `Installed the hook program and its launcher in ${shareDir}`);

    const launcherBefore = snapshot(files.collectorLauncher);
    undo.push(() => restore(launcherBefore));
    const runtime = installCollectorRuntime(client.service, { runtimeDir: shareDir, runtimeSource: host.runtimeSource, extension: host.extension, now: host.now });
    writeExecutable(files.collectorLauncher, activityCollectorLauncher({ marker: client.marker, client: client.id, stateDir, node: plan.node, entry: runtime.entry,
      configPath, network: plan.network }));

    if (plan.service) {
      const unitBefore = snapshot(plan.unitPath);
      undo.push(() => {
        try { stopCollectorService(client.service, manager); } catch { /* It may never have started. */ }
        if (unitBefore.bytes !== null) {
          restore(unitBefore);
          try { startCollectorService(client.service, manager); } catch { /* Reported with the failure. */ }
        } else {
          try { removeCollectorUnit(client.service, manager); } catch { /* Only the reload failed. */ }
        }
      });
      writeCollectorUnit(client.service, manager, renderCollectorService(client.service, plan.platform, { program: plan.platform === "win32" ? config.node.execPath : "/bin/sh", args: [files.collectorLauncher] }));
      startCollectorService(client.service, manager);
      done("activate_collector", `Started the background collector (${plan.platform === "win32" ? "Windows Task Scheduler" : plan.platform === "linux" ? `systemd user service ${client.service.linuxName}` : `LaunchAgent ${client.service.macName}`})`);
    } else {
      done("activate_collector", "Installed the collector launcher; no service was installed or started (--hooks-only)");
    }

    if (plan.mergeHooks) {
      const hooksBefore = snapshot(hooksFile), backupBefore = present(`${hooksFile}.codetelemetry-backup`);
      undo.push(() => {
        restore(hooksBefore);
        if (!backupBefore) fs.rmSync(`${hooksFile}.codetelemetry-backup`, { force: true });
      });
      const merged = client.installHooks(hooksFile, hookCommand(files.hook));
      done("merge_hooks", merged.status === "created" ? `Created ${hooksFile} with the CodeTelemetry hook entries`
        : merged.status === "updated" ? `Added the CodeTelemetry hook entries to ${hooksFile}; your other hooks are kept${merged.backupPath ? ` (copy of your file: ${merged.backupPath})` : ""}`
          : `${hooksFile} already holds the CodeTelemetry hook entries`);
    } else {
      done("merge_hooks", `${hooksFile} was not edited (--hooks-manual)`);
    }
    await release().catch(() => {});
    const hooks = client.hooksState(hooksFile, hookCommand(files.hook)), capture = activityCaptureSummary(client, content);
    const advice = [
      ...(plan.service ? [] : [`No service runs the collector (--hooks-only). Start it under your own supervisor: ${launcherCommand(files.collectorLauncher)}`]),
      ...(plan.mergeHooks || hooks === "installed" ? [] : [`${hooksFile} was not edited (--hooks-manual). The entries to add:\n${client.manualBlock(hookCommand(files.hook))}`]),
    ];
    const summary = [`Installed for ${client.label}:`, `  ${configPath}  settings and the ingest key, readable only by your user`,
      `  ${shareDir}  hook program, launchers and the collector's own copy of Connect`, `  ${stateDir}  records waiting to be sent, and collector state`,
      ...(plan.service ? [`  ${plan.unitPath}  background collector service`] : []), ...(hooks === "missing" ? [] : [`  ${hooksFile}  CodeTelemetry hook entries; your other hooks are kept`]),
      capture, ...(plan.network.httpsProxy ? [`Proxy recorded for the collector: ${cursorProxyDisplay(plan.network)}`] : []), ...advice, ...client.notes,
      `Status: ${ACTIVITY_CLI} ${client.id} status`, `Remove everything, including the stored key and unsent records: ${ACTIVITY_CLI} ${client.id} uninstall --purge`];
    return { steps, summary, capture, hooks, service: plan.service ? "started" : "not_installed", advice };
  } catch (error) {
    const failed: string[] = [];
    for (const step of undo.reverse()) {
      try { step(); } catch (cause) { failed.push(errorText(cause)); }
    }
    await release().catch(() => {});
    for (const directory of [...made].sort((a, b) => b.length - a.length)) {
      if (directory === shareDir || directory === stateDir) fs.rmSync(directory, { recursive: true, force: true });
      else try { fs.rmdirSync(directory); } catch { /* Not empty. */ }
    }
    const outcome = failed.length ? `Some files could not be put back (${failed.join("; ")}). Run \`${ACTIVITY_CLI} ${client.id} uninstall --purge\`.`
      : plan.prior ? "The previous installation was put back." : "Nothing was installed.";
    throw new Error(`${errorText(error)} ${outcome}`);
  }
}

// ---------------------------------------------------------------------------
// Enable, disable, uninstall, status

const notSetUp = (client: ActivityClient): string => `${client.label} collection is not set up on this machine. Run: ${ACTIVITY_CLI} login --client ${client.id}`;

function stopService(client: ActivityClient, home: string, host: ActivityHost, remove: boolean, warnings: string[], removed: string[]): void {
  const manager: CollectorServiceHost = { home, platform: host.platform, uid: host.uid, execute: host.execute };
  const unitPath = collectorUnitPath(client.service, manager);
  let ours = false;
  try { ours = ownedCollectorUnit(client.service, unitPath); } catch { ours = false; }
  if (!ours) return;
  try { stopCollectorService(client.service, manager); } catch (error) { warnings.push(`The collector service did not stop (${errorText(error)}).`); }
  if (remove) {
    try { if (removeCollectorUnit(client.service, manager)) removed.push(unitPath); } catch (error) { warnings.push(`${unitPath} was not removed (${errorText(error)}).`); }
  }
}

export async function enableActivityClient(client: ActivityClient, configPath: string, opts: { hooksOnly?: boolean; hooksManual?: boolean; host?: ActivityHost } = {}): Promise<ActivityResult> {
  let stored: ActivityConfig;
  try {
    stored = readActivityConfig(client, configPath);
  } catch {
    return { ok: false, detail: notSetUp(client), lines: [notSetUp(client)] };
  }
  let plan: ActivityPlan;
  try {
    plan = activityPreflight(client, { configPath, hooksOnly: opts.hooksOnly, hooksManual: opts.hooksManual, network: "stored", host: opts.host });
  } catch (error) {
    if (!(error instanceof ActivityPreflightRefusal)) throw error;
    const detail = error.message.replace(/Nothing was installed[.]$/, "Nothing was changed.");
    return { ok: false, detail, lines: [detail] };
  }
  const result = await installActivityClient(client, plan, { key: stored.key, ingestEndpoint: stored.ingestEndpoint, checkFormat: false });
  const detail = `${client.label} collection enabled. ${result.capture}`;
  return { ok: true, detail, lines: [detail, ...result.advice], warnings: result.advice };
}

/** Take the hook entries out and stop the service; with `uninstall`, the hook
 *  program, launchers and service definition go too, and with `purge` the
 *  settings (and the key) and every unsent record. */
export async function stopActivityClient(client: ActivityClient, configPath: string, opts: { uninstall?: boolean; purge?: boolean; host?: ActivityHost } = {}): Promise<ActivityResult> {
  const host = opts.host ?? {}, home = host.home ?? os.homedir(), defaults = activityPaths(client, home);
  let config: ActivityConfig | null = null;
  try { config = readActivityConfig(client, configPath); } catch { config = null; }
  if (!config && !opts.uninstall) return { ok: false, detail: notSetUp(client), lines: [notSetUp(client)] };
  const warnings: string[] = [], removed: string[] = [];
  const hooksFile = config?.hooksFile ?? defaults.hooksFile;
  try {
    if (client.removeHooks(hooksFile, config?.createdByConnect ?? false)) removed.push(`${hooksFile} (CodeTelemetry entries)`);
  } catch (error) {
    warnings.push(`${hooksFile} was not edited (${errorText(error)}); remove the CodeTelemetry entries by hand.`);
  }
  stopService(client, home, host, opts.uninstall === true, warnings, removed);
  // A disabled config also stops delivery if the scheduler was unreachable.
  // Leave the task's files in place so the user can retry cleanup safely.
  if (warnings.length && (host.platform ?? process.platform) === "win32") {
    if (config) persist(configPath, { ...config, enabled: false });
    const detail = `${client.label} cleanup is incomplete. Resolve the warnings and retry.`;
    return { ok: false, detail, lines: [detail, ...warnings], warnings, removed };
  }
  if (config && !opts.uninstall) {
    persist(configPath, { ...config, enabled: false });
    const detail = `${client.label} collection disabled: the hook entries are out and the collector is stopped. Unsent records are kept. \`${ACTIVITY_CLI} ${client.id} enable\` turns it back on.`;
    return { ok: true, detail, lines: [detail, ...warnings], warnings, removed };
  }
  for (const file of [defaults.hook, defaults.hookProgram, defaults.collectorLauncher]) {
    if (present(file)) { fs.rmSync(file, { force: true }); removed.push(file); }
  }
  if (opts.purge) {
    for (const directory of [defaults.shareDir, config?.stateDir ?? defaults.stateDir, defaults.stateDir]) {
      // Only directories recognizably CodeTelemetry's own.
      if (path.basename(directory) === client.dirName && path.basename(path.dirname(directory)) === "codetelemetry" && present(directory)) {
        fs.rmSync(directory, { recursive: true, force: true });
        removed.push(directory);
      }
    }
    if (present(configPath)) { fs.rmSync(configPath, { force: true }); removed.push(configPath); }
  } else if (config) {
    persist(configPath, { ...config, enabled: false });
  }
  const detail = opts.purge ? `${client.label} collection removed, with its settings and unsent records.`
    : `${client.label} collection uninstalled. Settings and unsent records are kept; \`${ACTIVITY_CLI} ${client.id} uninstall --purge\` removes them.`;
  return { ok: warnings.length === 0, detail, lines: [detail, ...removed.map(file => `  removed ${file}`), ...warnings], warnings, removed };
}

export type ActivityStatus = { enabled: boolean; hooks: HooksFileState; capture: string; health: HookHealthFile | null; configPath: string; stateDir: string };

export async function activityStatus(client: ActivityClient, configPath: string, host: ActivityHost = {}): Promise<ActivityStatus | null> {
  let config: ActivityConfig;
  try { config = readActivityConfig(client, configPath); } catch { return null; }
  const home = host.home ?? os.homedir();
  return { enabled: config.enabled, hooks: client.hooksState(config.hooksFile, hookCommand(activityPaths(client, home).hook)), capture: activityCaptureSummary(client, config.content),
    health: await readHookHealth(client.source as HookSource<ActivitySpoolLine, unknown>, config.stateDir), configPath, stateDir: config.stateDir };
}

function statusLines(client: ActivityClient, status: ActivityStatus, now: number): string[] {
  const health = status.health, ago = (then: number | null) => then ? `${Math.max(0, Math.round((now - then) / 1000))}s ago` : "never";
  return [
    `${client.label} collection: ${status.enabled ? "enabled" : "disabled"}`,
    `Hooks: ${status.hooks}`,
    status.capture,
    health ? `Collector: ${health.running ? "running" : "not running"}, ${health.status}; last delivery ${ago(health.lastAckAt)}${health.lastOutcome && health.lastOutcome !== "ok" ? ` (last answer: ${health.lastDetail ?? health.lastOutcome})` : ""}`
      : "Collector: no health reported yet",
    ...(health ? [`Records: ${health.recordsAcknowledged} sent, ${health.pendingRecords} in flight, ${health.backlogBytes} bytes waiting, ${health.hookDrops} dropped by the hook, ${health.recordsRejected} set aside`] : []),
  ];
}

// ---------------------------------------------------------------------------
// Collect and drain

const binding = (config: ActivityConfig): string =>
  createHash("sha256").update(JSON.stringify([config.key, config.ingestEndpoint, config.stateDir, config.content, config.network])).digest("hex");

async function runCollector(client: ActivityClient, opts: { stateDir: string; key: string; endpoint: string; policy: ActivityPolicy; once: boolean;
  proceed?: () => boolean; idleExitMs?: number; maxMs?: number; host: ActivityHost; out: (line: string) => void }): Promise<number> {
  const { host } = opts;
  const collector = new HookCollector(client.source, {
    stateDir: opts.stateDir, destinationHash: hookDestinationHash({ key: opts.key, ingestEndpoint: opts.endpoint }), policy: opts.policy,
    post: hookTransport(client.source as HookSource<ActivitySpoolLine, unknown>, { endpoint: opts.endpoint, key: opts.key, fetchImpl: host.fetchImpl, env: host.env }),
    connectVersion: host.connectVersion, now: host.now, bootId: host.bootId,
  });
  const abort = new AbortController(), stop = (): void => abort.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const started = (host.now ?? Date.now)();
  let idleSince = started, opened = false, exit = 0;
  try {
    await collector.open();
    opened = true;
    const health = await runHookCollector(collector, {
      signal: abort.signal, once: opts.once,
      proceed: () => {
        if (opts.proceed && !opts.proceed()) { exit = 1; return false; }
        if (opts.idleExitMs === undefined) return true;
        const now = (host.now ?? Date.now)(), snap = collector.snapshot();
        if (snap.status !== "idle") idleSince = now;
        // A drain ends when nothing has waited for a while, or at its bound.
        return now - idleSince < opts.idleExitMs && now - started < (opts.maxMs ?? Infinity);
      },
      report: health => writeHookHealth(client.source as HookSource<ActivitySpoolLine, unknown>, opts.stateDir, health, { running: !opts.once, pid: process.pid }),
      ...(host.sleep ? { sleep: (ms: number) => host.sleep!(ms) } : {}),
    });
    if (opts.once) {
      opts.out(JSON.stringify(health));
      if (health.status !== "idle") exit = 1;
    }
  } finally {
    try {
      if (opened) await writeHookHealth(client.source as HookSource<ActivitySpoolLine, unknown>, opts.stateDir, collector.snapshot(), { running: false, pid: process.pid });
    } finally {
      await collector.close().catch(() => {});
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
  return exit;
}

async function collect(client: ActivityClient, file: string, once: boolean, out: (line: string) => void, host: ActivityHost): Promise<number> {
  const config = readActivityConfig(client, file);
  // Exit 0, so a service that restarts on failure stays stopped while collection is disabled.
  if (!config.enabled) {
    out(`${client.label} collection is disabled. \`${ACTIVITY_CLI} ${client.id} enable\` turns it on.`);
    return 0;
  }
  const bound = binding(config);
  return runCollector(client, { stateDir: config.stateDir, key: config.key, endpoint: config.ingestEndpoint, policy: config.content, once, host, out,
    proceed: () => {
      try {
        const current = readActivityConfig(client, file);
        if (!current.enabled) return false;
        if (binding(current) === bound) return true;
        out(`${client.label} collector settings changed; a restart applies them. Unsent records are kept.`);
      } catch { /* Settings are gone. */ }
      return false;
    } });
}

/** A plugin's bounded delivery where there is no service manager: the key and
 *  endpoint come from the environment the plugin entry sets. */
export const DRAIN_IDLE_MS = 30_000;
export const DRAIN_MAX_MS = 15 * 60_000;
async function drain(client: ActivityClient, stateDir: string | undefined, out: (line: string) => void, host: ActivityHost): Promise<number> {
  const env = host.env ?? process.env, key = env.CODETELEMETRY_INGEST_KEY, endpoint = env.CODETELEMETRY_INGEST_ENDPOINT || "https://ingest.codetelemetry.com";
  if (!stateDir || !path.isAbsolute(stateDir) || path.basename(stateDir) !== "codetelemetry") {
    out(`Usage: ${ACTIVITY_CLI} ${client.id} drain <state directory ending in /codetelemetry>`);
    return 1;
  }
  if (typeof key !== "string" || !/^cot_[A-Za-z0-9_-]{8,}$/.test(key)) {
    out("CODETELEMETRY_INGEST_KEY is not set; records stay on disk until it is.");
    return 1;
  }
  const policy: ActivityPolicy = { prompts: env.CODETELEMETRY_CAPTURE !== "metadata", toolDetails: env.CODETELEMETRY_CAPTURE !== "metadata" };
  try {
    return await runCollector(client, { stateDir, key, endpoint, policy, once: false, idleExitMs: DRAIN_IDLE_MS, maxMs: DRAIN_MAX_MS, host, out });
  } catch (error) {
    // Another drain holds the state: it delivers these records.
    if (/already running/.test(errorText(error))) return 0;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Subcommands

const OPERATIONS = ["status", "collect", "enable", "disable", "uninstall", "retry-rejected", "drain", "plugin"] as const;
const SWITCHES: Readonly<Record<string, readonly string[]>> = {
  json: OPERATIONS, once: ["collect"], "hooks-only": ["enable"], "hooks-manual": ["enable"], purge: ["uninstall"],
};

export async function runActivityCommand(client: ActivityClient, args: string[], flags: Record<string, string | boolean>, out: (line: string) => void,
  host: ActivityHost = {}): Promise<number> {
  const operation = args[0] ?? "status";
  const usage = `Usage: ${ACTIVITY_CLI} ${client.id} ${OPERATIONS.filter(op => op !== "drain" && op !== "plugin").join("|")} [--settings <path>] [--json]`;
  if (!(OPERATIONS as readonly string[]).includes(operation) || (operation !== "drain" && operation !== "plugin" && args.length > 1)) {
    out(usage);
    return 1;
  }
  for (const [name, value] of Object.entries(flags)) {
    if (name === "settings") {
      if (typeof value !== "string" || !value.trim()) { out("--settings needs a path."); return 1; }
    } else if (!SWITCHES[name]?.includes(operation)) {
      out(`Unknown option --${name} for ${client.id} ${operation}.\n${usage}`);
      return 1;
    }
  }
  if (operation === "drain") return drain(client, args[1], out, host);
  if (operation === "plugin") {
    if (client.id !== "devin" || args[1] !== "build" || typeof args[2] !== "string" || !host.connectVersion) {
      out(`Usage: ${ACTIVITY_CLI} devin plugin build <directory>`);
      return 1;
    }
    const { writeDevinPlugin } = await import("../devin/plugin.ts");
    for (const file of writeDevinPlugin(path.resolve(args[2]), { version: host.connectVersion })) out(`wrote ${file}`);
    return 0;
  }
  const file = path.resolve(typeof flags.settings === "string" ? flags.settings : activityPaths(client, host.home ?? os.homedir()).config);
  const json = flags.json === true;
  const finish = (result: ActivityResult): number => {
    if (json) out(JSON.stringify({ ok: result.ok, detail: result.detail, warnings: result.warnings, removed: result.removed }));
    else for (const line of result.lines) out(line);
    return result.ok ? 0 : 1;
  };
  if (operation === "collect") return collect(client, file, flags.once === true, out, host);
  if (operation === "enable") return finish(await enableActivityClient(client, file, { hooksOnly: flags["hooks-only"] === true, hooksManual: flags["hooks-manual"] === true, host }));
  if (operation === "disable") return finish(await stopActivityClient(client, file, { host }));
  if (operation === "uninstall") return finish(await stopActivityClient(client, file, { uninstall: true, purge: flags.purge === true, host }));
  const status = await activityStatus(client, file, host);
  if (!status) {
    out(json ? JSON.stringify({ installed: false, detail: notSetUp(client) }) : notSetUp(client));
    return 1;
  }
  if (operation === "retry-rejected") {
    const { envelopes } = await requestHookRetryRejected(client.source as HookSource<ActivitySpoolLine, unknown>, status.stateDir, (host.now ?? Date.now)());
    const detail = envelopes === 0 ? "No refused batches are set aside; there is nothing to send again." : `${envelopes} set-aside batch(es) will be sent again.`;
    out(json ? JSON.stringify({ ok: true, envelopes, detail }) : detail);
    return 0;
  }
  if (json) out(JSON.stringify({ installed: true, enabled: status.enabled, hooks: status.hooks, capture: status.capture, health: status.health }));
  else for (const line of statusLines(client, status, (host.now ?? Date.now)())) out(line);
  return 0;
}
