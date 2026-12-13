// Devin (CLI, Desktop and Cloud) for the activity-hook client: the hook
// program's capture function, the config.json entries, and the collector source
// of devin-hooks-source-v1. The wire contract is docs/devin-hooks-contract.md in
// the private service; what a record means is decided there.
//
// Devin reports a shell command that ran and failed as a success; the exit
// code it appends to the output is the outcome the service can rely on. A tool
// that fails fires no PostToolUse, so the collector tells the service which
// calls of a turn never reported a result.

import fs from "node:fs";
import path from "node:path";
import { holdsCredentialStrict as holdsCredential } from "../collector/scrub.ts";
import type { ImportAttributes, ImportLog } from "../import/model.ts";
import { toOtlpLogs } from "../import/otlpImport.ts";
import type { HookContext, HookLimits, HookSource } from "../hooks/collector.ts";
import { ACTIVITY_HOOK_LIMITS, activityHookProgram, type ActivitySpoolLine } from "../hooks/program.ts";
import { ACTIVITY_LIMITS, CONNECT_VERSION, activityPolicyIsReduced, activityRecordBytes, isActivityPolicy, parseActivitySpoolLine,
  type ActivityLimits, type ActivityPolicy } from "../hooks/activity.ts";

export const DEVIN_SOURCE_FORMAT = "devin-hooks-source-v1";
export const DEVIN_CONTRACT = "devin-hooks-v1";
export const DEVIN_SOURCE_EVENT = "devin.source_record";
export const DEVIN_SOURCE_SCOPE = Object.freeze({ name: "codetelemetry-connect.devin-hooks", version: "1" });
export const DEVIN_FILE_MARKER = "CodeTelemetry Devin hooks collector v1";
/** Events Connect registers. PreToolUse only feeds the collector's context. */
export const DEVIN_HOOK_EVENTS = ["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"] as const;
const UPLOADED_HOOKS = ["UserPromptSubmit", "PostToolUse", "Stop"];
/** Set by the Cloud plugin entry's `env`, and nowhere else. */
export const DEVIN_SURFACE_VARIABLE = "CODETELEMETRY_DEVIN_SURFACE";
/** Where a local install keeps its hook program, relative to the home directory.
 *  The plugin's hook records nothing when it finds one: one stream per machine. */
export const DEVIN_LOCAL_PROGRAM = ".local/share/codetelemetry/devin-hooks-v1/hook.cjs";

// ── The hook program ─────────────────────────────────────────────────────────

const CAPTURE = String.raw`
var TRAILER = /\n\nExit code: (-?\d{1,10})(?=\n|$)/g;
var SHELL_HEADER = /^Output from command in shell [0-9a-f]{1,16}:\n/;
var INPUT = { exec: ["command"], read: ["file_path"], write: ["file_path"], edit: ["file_path"] };
// Devin's own exit code line, the last one: what follows it is Devin's note.
function trailer(raw) {
  var found, last = null;
  TRAILER.lastIndex = 0;
  while ((found = TRAILER.exec(raw)) !== null) last = found;
  return last;
}
// The agent binary that ran this hook names the surface: the CLI's versioned
// install, or the copy bundled inside Devin Desktop. Linux only; elsewhere unknown.
function surface() {
  if (process.env[SURFACE_VARIABLE] === "cloud") return { surface: "cloud" };
  var exe;
  try { exe = fs.readlinkSync("/proc/" + process.ppid + "/exe"); } catch (error) { return { surface: "unknown" }; }
  var version = /\/_versions\/([0-9][A-Za-z0-9._+-]{0,63})\/bin\/devin$/.exec(exe);
  if (/\/devin\/cli\/_versions\//.test(exe)) return version ? { surface: "cli", devin_version: version[1] } : { surface: "cli" };
  if (/\/extensions\/windsurf\/devin\/bin\/devin$/.test(exe)) return { surface: "desktop" };
  return { surface: "unknown" };
}
// In a plugin, a local install on this machine records instead.
function standDown() {
  return PLUGIN && typeof process.env.HOME === "string" && fs.existsSync(process.env.HOME + "/" + LOCAL_PROGRAM);
}
// A plugin has no service manager: start the bounded drain unless one started lately.
function drain() {
  if (!PLUGIN || !DRAIN.length) return;
  try {
    var mark = STATE + "/drain-started", now = Date.now();
    try { if (now - fs.statSync(mark).mtimeMs < DRAIN_GAP_MS) return; } catch (error) {}
    fs.writeFileSync(mark, String(now), { mode: 384 });
    var child = require("child_process").spawn(DRAIN[0], DRAIN.slice(1).concat([STATE]), { detached: true, stdio: "ignore", env: process.env });
    child.unref();
  } catch (error) {}
}
function capture(input) {
  var hook = input.hook_event_name;
  if (HOOKS.indexOf(hook) < 0) return true;
  if (standDown()) return true;
  // A plugin's capture choice is its entry's CODETELEMETRY_CAPTURE: "metadata" keeps no content.
  if (PLUGIN && process.env.CODETELEMETRY_CAPTURE === "metadata") { POLICY.prompts = false; POLICY.toolDetails = false; }
  var session = input.session_id;
  if (typeof session !== "string" || !IDENTITY.test(session)) return false;
  var base = surface();
  text(base, "prompt_id", input.prompt_id, 256);
  var payload, id;
  if (hook === "UserPromptSubmit") {
    if (typeof base.prompt_id !== "string") return false;
    payload = base;
    if (typeof input.prompt === "string") {
      payload.prompt_length = input.prompt.length;
      if (POLICY.prompts) payload.prompt = promptText(input.prompt);
    }
    id = eventId(session, "prompt", base.prompt_id);
  } else if (hook === "Stop") {
    payload = base;
    id = eventId(session, "stop", base.prompt_id || session);
  } else {
    payload = base;
    text(payload, "tool_use_id", input.tool_use_id, 256);
    text(payload, "tool_name", input.tool_name, 128);
    if (typeof payload.tool_use_id !== "string" || typeof payload.tool_name !== "string") return false;
    if (hook === "PostToolUse") {
      var response = isObject(input.tool_response) ? input.tool_response : {}, raw = typeof response.output === "string" ? response.output.replace(/\r\n/g, "\n") : "";
      var found = payload.tool_name === "exec" ? trailer(raw) : null;
      var output = found ? raw.slice(0, found.index).replace(SHELL_HEADER, "").replace(/\n*$/, "\n") : raw;
      if (found) payload.exit_code = Number(found[1]);
      if (typeof response.success === "boolean") payload.reported_success = response.success;
      payload.output_bytes = Buffer.byteLength(output, "utf8");
      if (typeof response.error === "string") payload.error_bytes = Buffer.byteLength(response.error, "utf8");
      if (POLICY.toolDetails) {
        var keys = own(INPUT, payload.tool_name) ? INPUT[payload.tool_name] : [], args = {}, i;
        for (i = 0; i < keys.length; i++) {
          if (isObject(input.tool_input)) verbatim(args, keys[i], input.tool_input[keys[i]], LIMITS.inputChars, keys[i] === "command");
        }
        if (Object.keys(args).length && JSON.stringify(args).length <= LIMITS.inputChars) payload.tool_input = args;
        content(payload, "output", output, LIMITS.contentChars);
        content(payload, "error", response.error, LIMITS.contentChars);
        verbatim(payload, "project_path", process.env.DEVIN_PROJECT_DIR, 2048, false);
      }
    }
    id = eventId(session, hook === "PostToolUse" ? "tool" : "start", payload.tool_use_id);
  }
  emit(hook, session, id, payload);
  drain();
  return true;
}
`;

export type DevinProgramOptions = {
  policy: ActivityPolicy;
  /** A local install's state directory, or null for the plugin's program,
   *  whose state lives under PLUGIN_DATA. */
  stateDir: string | null;
  /** The plugin's drain command (absolute program first); the state directory is appended. */
  drain?: readonly string[];
};

export function devinHookProgram(opts: DevinProgramOptions): string {
  const plugin = opts.stateDir === null;
  return activityHookProgram({
    marker: DEVIN_FILE_MARKER, regenerate: plugin ? "devin plugin build" : "login --client devin", stateDir: opts.stateDir,
    stateEnv: "PLUGIN_DATA", policy: opts.policy, contract: DEVIN_CONTRACT,
    constants: { HOOKS: DEVIN_HOOK_EVENTS, SURFACE_VARIABLE: DEVIN_SURFACE_VARIABLE, LOCAL_PROGRAM: DEVIN_LOCAL_PROGRAM, PLUGIN: plugin,
      DRAIN: plugin ? [...(opts.drain ?? [])] : [], DRAIN_GAP_MS: 30_000 },
    capture: CAPTURE,
  });
}

// ── config.json ──────────────────────────────────────────────────────────────

export type DevinHooksResult = { status: "created" | "updated" | "unchanged"; backupPath?: string };
export type HooksState = "installed" | "missing" | "partial";
const CONFIG_BYTES = 1024 * 1024;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Connect's group under one event: the launcher, matched to every tool where the event has tools. */
export function devinHookGroup(event: string, command: string): Record<string, unknown> {
  const hooks = [{ type: "command", command: `${command} ${event}`, timeout: 10 }];
  return event === "PreToolUse" || event === "PostToolUse" ? { matcher: "", hooks } : { hooks };
}
const ours = (group: unknown, command: string): boolean => isRecord(group) && Array.isArray(group.hooks) &&
  group.hooks.some(hook => isRecord(hook) && typeof hook.command === "string" && hook.command.startsWith(`${command} `));
const anyOurs = (group: unknown, launcher: RegExp): boolean => isRecord(group) && Array.isArray(group.hooks) &&
  group.hooks.some(hook => isRecord(hook) && typeof hook.command === "string" && launcher.test(hook.command.replace(/\\/g, "/")));
const LAUNCHER = /\/codetelemetry\/devin-hooks-v1\/hook\.(?:sh|cmd"?) /;

function readConfig(file: string): Record<string, unknown> | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > CONFIG_BYTES) throw new Error(`${file} is not a regular file Connect can edit.`);
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not plain JSON (Devin also accepts comments, which Connect does not rewrite); add the hook entries by hand.`);
  }
  if (!isRecord(parsed) || (parsed.hooks !== undefined && !isRecord(parsed.hooks))) throw new Error(`${file} does not hold a JSON object with a "hooks" object.`);
  return parsed;
}

function writeConfig(file: string, config: Record<string, unknown>, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.codetelemetry-${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode });
  fs.renameSync(temporary, file);
}

/** Add Connect's group under each event of the `hooks` key. Every other key,
 *  event and group is kept; the first edit keeps a copy of the file. */
export function installDevinHooks(opts: { configFile: string; command: string }): DevinHooksResult {
  const existing = readConfig(opts.configFile);
  const config: Record<string, unknown> = existing ? { ...existing } : { version: 1 };
  const hooks: Record<string, unknown> = isRecord(config.hooks) ? { ...config.hooks } : {};
  let changed = false;
  for (const event of DEVIN_HOOK_EVENTS) {
    const groups = Array.isArray(hooks[event]) ? [...(hooks[event] as unknown[])] : [];
    const want = devinHookGroup(event, opts.command);
    const kept = groups.filter(group => !anyOurs(group, LAUNCHER) || ours(group, opts.command) && JSON.stringify(group) === JSON.stringify(want));
    if (!kept.some(group => JSON.stringify(group) === JSON.stringify(want))) kept.push(want);
    if (JSON.stringify(kept) !== JSON.stringify(groups)) changed = true;
    hooks[event] = kept;
  }
  if (!changed && existing) return { status: "unchanged" };
  let backupPath: string | undefined;
  if (existing) {
    backupPath = `${opts.configFile}.codetelemetry-backup`;
    if (!fs.existsSync(backupPath)) fs.copyFileSync(opts.configFile, backupPath);
  }
  const mode = existing ? fs.statSync(opts.configFile).mode & 0o777 : 0o600;
  writeConfig(opts.configFile, { ...config, hooks }, mode);
  return { status: existing ? "updated" : "created", ...(backupPath ? { backupPath } : {}) };
}

/** Take Connect's groups out; an event left with no group is removed. */
export function removeDevinHooks(opts: { configFile: string }): boolean {
  let existing: Record<string, unknown> | null;
  try {
    existing = readConfig(opts.configFile);
  } catch {
    return false;
  }
  if (!existing || !isRecord(existing.hooks)) return false;
  const hooks: Record<string, unknown> = { ...existing.hooks };
  let removed = false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter(group => !anyOurs(group, LAUNCHER));
    if (kept.length === groups.length) continue;
    removed = true;
    if (kept.length) hooks[event] = kept; else delete hooks[event];
  }
  if (!removed) return false;
  const { hooks: _old, ...rest } = existing;
  writeConfig(opts.configFile, Object.keys(hooks).length ? { ...rest, hooks } : rest, fs.statSync(opts.configFile).mode & 0o777);
  return true;
}

export function devinHooksState(opts: { configFile: string; command?: string }): HooksState {
  let existing: Record<string, unknown> | null;
  try {
    existing = readConfig(opts.configFile);
  } catch {
    return "missing";
  }
  const hooks = isRecord(existing?.hooks) ? existing!.hooks as Record<string, unknown> : {};
  const present = DEVIN_HOOK_EVENTS.filter(event => Array.isArray(hooks[event]) && (hooks[event] as unknown[])
    .some(group => opts.command === undefined ? anyOurs(group, LAUNCHER) : JSON.stringify(group) === JSON.stringify(devinHookGroup(event, opts.command))));
  return present.length === DEVIN_HOOK_EVENTS.length ? "installed" : present.length ? "partial" : "missing";
}

// ── The collector source ─────────────────────────────────────────────────────

const SURFACES = new Set(["cli", "desktop", "cloud", "unknown"]);
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const isId = (value: unknown): value is string => typeof value === "string" && IDENTITY.test(value);
type Turn = { session: string; prompt: string; started: Array<[string, string]>; finished: string[] };

/** Calls a turn started and has not finished, per session and prompt: a Stop
 *  carries the ones that never reported a result. Bounded in turns and calls. */
class DevinContext implements HookContext<ActivitySpoolLine> {
  private turns = new Map<string, Turn>();
  private limits: ActivityLimits;
  constructor(saved: unknown, limits: ActivityLimits) {
    this.limits = limits;
    if (!Array.isArray(saved)) return;
    for (const entry of saved.slice(-limits.conversations * limits.turns)) {
      if (!isRecord(entry) || !isId(entry.session) || !isId(entry.prompt) || !Array.isArray(entry.started) || !Array.isArray(entry.finished)) continue;
      const started = entry.started.filter((pair): pair is [string, string] => Array.isArray(pair) && pair.length === 2 && isId(pair[0]) &&
        typeof pair[1] === "string" && pair[1].length <= 128).slice(-limits.calls);
      this.turns.set(`${entry.session}\u0000${entry.prompt}`, { session: entry.session, prompt: entry.prompt, started,
        finished: entry.finished.filter(isId).slice(-limits.calls) });
    }
  }
  private turn(line: ActivitySpoolLine): Turn | null {
    const prompt = line.payload.prompt_id;
    if (!isId(prompt)) return null;
    const key = `${line.session}\u0000${prompt}`;
    let turn = this.turns.get(key);
    if (!turn) {
      turn = { session: line.session, prompt, started: [], finished: [] };
      this.turns.set(key, turn);
      while (this.turns.size > this.limits.conversations * this.limits.turns) this.turns.delete(this.turns.keys().next().value!);
    }
    return turn;
  }
  observe(line: ActivitySpoolLine): void {
    const id = line.payload.tool_use_id;
    if (line.hook === "Stop") {
      if (isId(line.payload.prompt_id)) this.turns.delete(`${line.session}\u0000${line.payload.prompt_id}`);
      return;
    }
    if (!isId(id) || (line.hook !== "PreToolUse" && line.hook !== "PostToolUse")) return;
    const turn = this.turn(line);
    if (!turn) return;
    if (line.hook === "PreToolUse") {
      if (!turn.started.some(([started]) => started === id)) turn.started = [...turn.started, [id, String(line.payload.tool_name ?? "")] as [string, string]].slice(-this.limits.calls);
    } else if (!turn.finished.includes(id)) turn.finished = [...turn.finished, id].slice(-this.limits.calls);
  }
  attach(line: ActivitySpoolLine, ahead: Iterable<ActivitySpoolLine>): { context: Record<string, unknown>; settle(): void } {
    if (line.hook !== "Stop" || !isId(line.payload.prompt_id)) return { context: {}, settle: () => {} };
    const turn = this.turns.get(`${line.session}\u0000${line.payload.prompt_id}`);
    if (!turn) return { context: {}, settle: () => {} };
    // A result written just after the Stop by a concurrent hook still counts.
    const late = new Set<string>();
    let looked = 0;
    for (const next of ahead) {
      if (++looked > 16) break;
      if (next.hook === "PostToolUse" && next.session === line.session && isId(next.payload.tool_use_id)) late.add(next.payload.tool_use_id as string);
    }
    const unfinished = turn.started.filter(([id]) => !turn.finished.includes(id) && !late.has(id))
      .map(([tool_use_id, tool_name]) => ({ tool_use_id, tool_name }));
    return { context: unfinished.length ? { unfinished } : {}, settle: () => {} };
  }
  snapshot(): Turn[] {
    return [...this.turns.values()];
  }
}

const copy = (out: Record<string, unknown>, from: Record<string, unknown>, key: string, ok: (value: unknown) => boolean): void => {
  if (Object.hasOwn(from, key) && ok(from[key])) out[key] = from[key];
};
const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;
const isInt32 = (value: unknown): boolean => Number.isSafeInteger(value) && Math.abs(value as number) <= 2147483648;
const isText = (max: number) => (value: unknown): boolean => typeof value === "string" && value.length > 0 && value.length <= max;
const clean = (max: number) => (value: unknown): boolean => isText(max)(value) && !holdsCredential(value as string);
const INPUT_KEYS: Readonly<Record<string, readonly string[]>> = { exec: ["command"], read: ["file_path"], write: ["file_path"], edit: ["file_path"] };

/** The payload of a record as it is sent now: copied again by name, under the
 *  capture options in force. */
export function devinPayload(line: ActivitySpoolLine, policy: ActivityPolicy): Record<string, unknown> {
  const from = line.payload, out: Record<string, unknown> = {};
  copy(out, from, "surface", value => typeof value === "string" && SURFACES.has(value));
  copy(out, from, "devin_version", isText(64));
  copy(out, from, "prompt_id", isId);
  if (line.hook === "UserPromptSubmit") {
    copy(out, from, "prompt_length", isCount);
    if (policy.prompts) copy(out, from, "prompt", clean(ACTIVITY_HOOK_LIMITS.promptChars));
    return out;
  }
  if (line.hook === "Stop") return out;
  copy(out, from, "tool_use_id", isId);
  copy(out, from, "tool_name", isText(128));
  copy(out, from, "reported_success", value => typeof value === "boolean");
  copy(out, from, "exit_code", isInt32);
  for (const key of ["output_bytes", "error_bytes"]) copy(out, from, key, isCount);
  if (!policy.toolDetails) return out;
  const input = from.tool_input, keys = INPUT_KEYS[String(from.tool_name)] ?? [];
  if (isRecord(input) && Object.keys(input).length && Object.keys(input).every(key => keys.includes(key) && clean(ACTIVITY_HOOK_LIMITS.inputChars)(input[key])) &&
    JSON.stringify(input).length <= ACTIVITY_HOOK_LIMITS.inputChars) out.tool_input = input;
  copy(out, from, "output", clean(ACTIVITY_HOOK_LIMITS.contentChars));
  copy(out, from, "error", clean(ACTIVITY_HOOK_LIMITS.contentChars));
  copy(out, from, "project_path", value => clean(2048)(value) && /^\//.test(value as string));
  return out;
}

function resource(connectVersion: string | undefined): ImportAttributes {
  if (connectVersion !== undefined && !CONNECT_VERSION.test(connectVersion)) throw new Error("invalid Connect version for the Devin source envelope");
  return { "service.name": "devin", "codetelemetry.connect.version": connectVersion };
}

export function devinEnvelope(logs: ImportLog[], connectVersion?: string): string {
  return JSON.stringify(toOtlpLogs(logs, resource(connectVersion), DEVIN_SOURCE_SCOPE));
}

function frame(line: ActivitySpoolLine, policy: ActivityPolicy, context: Record<string, unknown>): ImportLog | null {
  const payload = devinPayload(line, policy);
  if (line.hook === "UserPromptSubmit" && !isId(payload.prompt_id)) return null;
  if (line.hook === "PostToolUse" && (!isId(payload.tool_use_id) || typeof payload.tool_name !== "string")) return null;
  const record = JSON.stringify({ hook: line.hook, payload, context: Array.isArray(context.unfinished) ? { unfinished: context.unfinished } : {} });
  if (Buffer.byteLength(record) > ACTIVITY_HOOK_LIMITS.recordBytes) return null;
  return {
    timeUnixNano: line.t,
    attributes: { "event.name": DEVIN_SOURCE_EVENT, "session.id": line.session, "source.event.id": line.id,
      "devin.source.version": 1, "devin.source.record": record },
  };
}

export const DEVIN_HOOK_SOURCE: HookSource<ActivitySpoolLine, ActivityPolicy> = Object.freeze({
  label: "Devin",
  format: DEVIN_SOURCE_FORMAT,
  limits: ACTIVITY_LIMITS,
  spool: { segmentMs: ACTIVITY_HOOK_LIMITS.segmentMs, segmentBytes: ACTIVITY_HOOK_LIMITS.segmentBytes, lineBytes: ACTIVITY_HOOK_LIMITS.lineBytes },
  uploaded: new Set(UPLOADED_HOOKS),
  parseLine: (bytes: Uint8Array) => parseActivitySpoolLine(bytes, DEVIN_HOOK_EVENTS),
  timeMs: (line: ActivitySpoolLine) => Number(BigInt(line.t) / 1_000_000n),
  isPolicy: isActivityPolicy,
  copyPolicy: (policy: ActivityPolicy) => ({ prompts: policy.prompts, toolDetails: policy.toolDetails }),
  reduced: activityPolicyIsReduced,
  context: (saved: unknown, limits: HookLimits) => new DevinContext(saved, limits as ActivityLimits),
  empty: () => false,
  frame,
  envelope: devinEnvelope,
  recordBytes: activityRecordBytes(DEVIN_SOURCE_SCOPE),
});
