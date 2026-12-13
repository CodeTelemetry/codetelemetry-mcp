// Antigravity (App, IDE and CLI) for the activity-hook client: the hook
// program's capture function, the hooks.json entry, and the collector source of
// antigravity-hooks-source-v1. The wire contract is docs/antigravity-hooks-contract.md
// in the private service; what a record means is decided there.
//
// The hook reads the end of the transcript the event names (a bounded local
// read, no network): a prompt is a USER_INPUT step, and a tool's exit code is
// in its own step. Antigravity reports a command that ran and failed with an
// empty error, so the exit code is the outcome the service can rely on.

import fs from "node:fs";
import path from "node:path";
import { holdsCredentialStrict as holdsCredential } from "../collector/scrub.ts";
import type { ImportAttributes, ImportLog } from "../import/model.ts";
import { toOtlpLogs } from "../import/otlpImport.ts";
import type { HookContext, HookLimits, HookSource } from "../hooks/collector.ts";
import { ACTIVITY_HOOK_LIMITS, activityHookProgram, type ActivitySpoolLine } from "../hooks/program.ts";
import { ACTIVITY_LIMITS, CONNECT_VERSION, activityPolicyIsReduced, activityRecordBytes, isActivityPolicy, parseActivitySpoolLine,
  type ActivityLimits, type ActivityPolicy } from "../hooks/activity.ts";

export const ANTIGRAVITY_SOURCE_FORMAT = "antigravity-hooks-source-v1";
export const ANTIGRAVITY_CONTRACT = "antigravity-hooks-v1";
export const ANTIGRAVITY_SOURCE_EVENT = "antigravity.source_record";
export const ANTIGRAVITY_SOURCE_SCOPE = Object.freeze({ name: "codetelemetry-connect.antigravity-hooks", version: "1" });
export const ANTIGRAVITY_FILE_MARKER = "CodeTelemetry Antigravity hooks collector v1";
/** The named entry Connect owns in hooks.json. */
export const ANTIGRAVITY_HOOK_NAME = "codetelemetry";
/** The events the entry registers. PreToolUse is not: it must answer a permission decision. */
export const ANTIGRAVITY_HOOK_EVENTS = ["PostToolUse", "Stop"] as const;
/** What the launcher prints for every event, before the program starts. */
export const ANTIGRAVITY_HOOK_RESPONSE = "{}";

// ── The hook program ─────────────────────────────────────────────────────────

const CAPTURE = String.raw`
var REQUEST = /<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>/;
var EXIT = /Command exited with code (-?\d{1,10})\./;
var OUTPUT = /\nCommand output:\n([\s\S]*)$/;
function surfaceOf(file) {
  if (/\/\.gemini\/antigravity\//.test(file)) return "app";
  if (/\/\.gemini\/antigravity-cli\//.test(file)) return "cli";
  if (/\/\.gemini\/antigravity-ide\//.test(file)) return "ide";
  return "unknown";
}
function transcriptPath(value) {
  if (typeof value !== "string" || value.length > 4096 || value.indexOf("\u0000") >= 0) return null;
  var windows = process.platform === "win32", home = windows ? process.env.USERPROFILE : process.env.HOME;
  if (windows) value = value.replace(/\\/g, "/");
  if (value.indexOf("~/") === 0 && typeof home === "string") value = home + value.slice(1);
  if (windows) value = value.replace(/\\/g, "/");
  // Antigravity names transcript_full.jsonl; its docs name transcript.jsonl beside it.
  return (windows ? /^[A-Za-z]:\/[^:]+$/.test(value) : /^\//.test(value)) && /\/transcript(?:_full)?\.jsonl$/.test(value) ? value : null;
}
// The transcript's last records, oldest first, from a bounded read of its end.
// Never through a link, never waiting on a FIFO put in its place.
function tail(file) {
  var c = fs.constants, fd, out = [];
  try {
    if (process.platform === "win32" && !fs.lstatSync(file).isFile()) return out;
    fd = fs.openSync(file, c.O_RDONLY | (c.O_NOFOLLOW || 0) | (c.O_NONBLOCK || 0)); } catch (error) { return out; }
  try {
    var stat = fs.fstatSync(fd);
    if (!stat.isFile()) return out;
    var length = Math.min(stat.size, LIMITS.transcriptTailBytes), buffer = Buffer.alloc(length);
    var read = fs.readSync(fd, buffer, 0, length, stat.size - length);
    var lines = buffer.toString("utf8", 0, read).split("\n");
    if (stat.size > length) lines.shift();
    for (var i = Math.max(0, lines.length - LIMITS.transcriptRecords); i < lines.length; i++) {
      if (!lines[i]) continue;
      try {
        var record = JSON.parse(lines[i].replace(/^\uFEFF/, ""));
        if (isObject(record) && isInteger(record.step_index) && record.step_index >= 0) out.push(record);
      } catch (error) {}
    }
  } finally { fs.closeSync(fd); }
  return out;
}
// The highest prompt step this conversation's hooks have written: a prompt is
// spooled once, not on every event whose tail still holds it. Concurrent hooks
// may both write one; the collector sends it once and its event id is fixed.
function marks() {
  var directory = STATE + "/prompts";
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true, mode: 448 });
  return directory;
}
function lastPrompt(conversation) {
  try {
    var value = fs.readFileSync(marks() + "/" + conversation, { encoding: "latin1", flag: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) });
    return /^\d{1,8}$/.test(value) ? +value : -1;
  } catch (error) { return -1; }
}
function markPrompt(conversation, step) {
  try {
    var file = marks() + "/" + conversation, temporary = file + "." + process.pid + ".tmp";
    fs.writeFileSync(temporary, String(step), { mode: 384 });
    fs.renameSync(temporary, file);
  } catch (error) {}
}
function nanos(iso) {
  var ms = typeof iso === "string" ? Date.parse(iso) : NaN;
  return isFinite(ms) && ms > 0 ? String(ms) + "000000" : undefined;
}
function capture(input) {
  var hook = input.hookEventName || input.hook_event_name;
  if (hook !== "PostToolUse" && hook !== "Stop") return true;
  var conversation = input.conversationId;
  if (typeof conversation !== "string" || !IDENTITY.test(conversation)) return false;
  var file = transcriptPath(input.transcriptPath);
  var surface = file ? surfaceOf(file) : "unknown";
  var steps = file ? tail(file) : [];
  var i, step, latest = -1, written = lastPrompt(conversation), highest = written;
  // The prompts after the last one written.
  for (i = 0; i < steps.length; i++) {
    step = steps[i];
    if (step.type !== "USER_INPUT" || step.source !== "USER_EXPLICIT" || step.step_index <= written) continue;
    if (step.step_index > highest) highest = step.step_index;
    var match = REQUEST.exec(typeof step.content === "string" ? step.content.replace(/\r\n/g, "\n") : "");
    var prompt = { step_index: step.step_index, surface: surface };
    if (match) {
      prompt.prompt_length = match[1].length;
      if (POLICY.prompts) prompt.prompt = promptText(match[1]);
    }
    emit("prompt", conversation, eventId(conversation, "prompt", step.step_index), prompt, nanos(step.created_at));
  }
  if (highest > written && failed === 0) markPrompt(conversation, highest);
  if (hook !== "PostToolUse") return true;
  var index = input.stepIdx, call = isObject(input.toolCall) ? input.toolCall : {};
  if (!isInteger(index) || index < 0 || typeof call.name !== "string") return false;
  var tool = { step_index: index, surface: surface, error_bytes: typeof input.error === "string" ? Buffer.byteLength(input.error, "utf8") : 0 };
  text(tool, "tool_name", call.name, 128);
  text(tool, "model", input.modelName, 128);
  var own = null;
  for (i = 0; i < steps.length; i++) {
    step = steps[i];
    if (step.step_index === index) own = step;
    else if (step.step_index < index && step.type === "USER_INPUT" && step.source === "USER_EXPLICIT" && step.step_index > latest) latest = step.step_index;
  }
  if (latest >= 0) tool.prompt_step = latest;
  var body = own && typeof own.content === "string" ? own.content.replace(/\r\n/g, "\n") : "", output;
  if (own) text(tool, "step_status", own.status, 32);
  var exit = EXIT.exec(body);
  if (exit) tool.exit_code = Number(exit[1]);
  output = OUTPUT.exec(body);
  output = output ? output[1].replace(/\r\n/g, "\n") : undefined;
  if (output !== undefined) tool.output_bytes = Buffer.byteLength(output, "utf8");
  if (POLICY.toolDetails) {
    if (call.name === "run_command" && isObject(call.args)) {
      var args = {};
      verbatim(args, "CommandLine", call.args.CommandLine, LIMITS.inputChars, true);
      verbatim(args, "Cwd", call.args.Cwd, 2048, false);
      if (Object.keys(args).length && JSON.stringify(args).length <= LIMITS.inputChars) tool.tool_input = args;
    }
    content(tool, "output", output, LIMITS.contentChars);
    content(tool, "error", input.error, LIMITS.contentChars);
    if (Array.isArray(input.workspacePaths)) verbatim(tool, "workspace_path", input.workspacePaths[0], 2048, false);
  }
  emit("tool", conversation, eventId(conversation, "tool", index), tool);
  return true;
}
`;

export function antigravityHookProgram(opts: { stateDir: string; policy: ActivityPolicy }): string {
  return activityHookProgram({ marker: ANTIGRAVITY_FILE_MARKER, regenerate: "login --client antigravity", stateDir: opts.stateDir,
    policy: opts.policy, contract: ANTIGRAVITY_CONTRACT, constants: {}, capture: CAPTURE });
}

// ── hooks.json ───────────────────────────────────────────────────────────────

/** Connect's entry: the launcher under every event it registers. */
export function antigravityHookEntry(command: string): Record<string, unknown> {
  const handler = { type: "command", command, timeout: 10 };
  return { PostToolUse: [{ matcher: "", hooks: [handler] }], Stop: [handler] };
}

export type HooksFileResult = { status: "created" | "updated" | "unchanged"; backupPath?: string };
export type HooksState = "installed" | "missing" | "partial";
const HOOKS_BYTES = 1024 * 1024;

function readHooks(file: string): Record<string, unknown> | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > HOOKS_BYTES) throw new Error(`${file} is not a regular file Connect can edit.`);
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; Connect does not edit it. Fix it, or add the entry by hand.`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} does not hold a JSON object of named hooks.`);
  return parsed as Record<string, unknown>;
}

function writeHooks(file: string, hooks: Record<string, unknown>, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.codetelemetry-${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(hooks, null, 2)}\n`, { mode });
  fs.renameSync(temporary, file);
}

/** Put Connect's named entry in hooks.json. Every other entry is kept byte for
 *  byte as JSON; the first edit of a file Connect did not create keeps a copy. */
export function installAntigravityHooks(opts: { hooksFile: string; command: string }): HooksFileResult {
  const existing = readHooks(opts.hooksFile), entry = antigravityHookEntry(opts.command);
  if (existing && JSON.stringify(existing[ANTIGRAVITY_HOOK_NAME]) === JSON.stringify(entry)) return { status: "unchanged" };
  let backupPath: string | undefined;
  if (existing && Object.keys(existing).some(name => name !== ANTIGRAVITY_HOOK_NAME)) {
    backupPath = `${opts.hooksFile}.codetelemetry-backup`;
    if (!fs.existsSync(backupPath)) fs.copyFileSync(opts.hooksFile, backupPath);
  }
  const mode = existing ? fs.statSync(opts.hooksFile).mode & 0o777 : 0o600;
  writeHooks(opts.hooksFile, { ...(existing ?? {}), [ANTIGRAVITY_HOOK_NAME]: entry }, mode);
  return { status: existing ? "updated" : "created", ...(backupPath ? { backupPath } : {}) };
}

/** Take Connect's entry out. A file Connect created and that holds nothing else is removed. */
export function removeAntigravityHooks(opts: { hooksFile: string; createdByConnect: boolean }): boolean {
  let existing: Record<string, unknown> | null;
  try {
    existing = readHooks(opts.hooksFile);
  } catch {
    return false;
  }
  if (!existing || !Object.hasOwn(existing, ANTIGRAVITY_HOOK_NAME)) return false;
  const { [ANTIGRAVITY_HOOK_NAME]: _ours, ...rest } = existing;
  if (opts.createdByConnect && !Object.keys(rest).length) fs.rmSync(opts.hooksFile, { force: true });
  else writeHooks(opts.hooksFile, rest, fs.statSync(opts.hooksFile).mode & 0o777);
  return true;
}

export function antigravityHooksState(opts: { hooksFile: string; command?: string }): HooksState {
  let existing: Record<string, unknown> | null;
  try {
    existing = readHooks(opts.hooksFile);
  } catch {
    return "missing";
  }
  const ours = existing?.[ANTIGRAVITY_HOOK_NAME];
  if (ours === undefined) return "missing";
  if (opts.command === undefined) return "installed";
  return JSON.stringify(ours) === JSON.stringify(antigravityHookEntry(opts.command)) ? "installed" : "partial";
}

// ── The collector source ─────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isStep = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 10_000_000;
const SURFACES = new Set(["app", "ide", "cli", "unknown"]);
const UPLOADED = new Set(["prompt", "tool"]);

type Conversation = { session: string; prompts: number[] };

/** The prompt steps already sent, per conversation: each step is sent once,
 *  whichever event found it. Bounded in conversations and steps. */
class AntigravityContext implements HookContext<ActivitySpoolLine> {
  private conversations = new Map<string, number[]>();
  private limits: ActivityLimits;
  constructor(saved: unknown, limits: ActivityLimits) {
    this.limits = limits;
    if (!Array.isArray(saved)) return;
    for (const entry of saved.slice(-limits.conversations)) {
      if (!isRecord(entry) || typeof entry.session !== "string" || !Array.isArray(entry.prompts)) continue;
      this.conversations.set(entry.session, entry.prompts.filter(isStep).slice(-limits.promptSteps));
    }
  }
  private sent(line: ActivitySpoolLine): boolean {
    return line.hook === "prompt" && (this.conversations.get(line.session) ?? []).includes(line.payload.step_index as number);
  }
  observe(line: ActivitySpoolLine): void {
    if (line.hook !== "prompt" || !isStep(line.payload.step_index) || this.sent(line)) return;
    const steps = [...(this.conversations.get(line.session) ?? []), line.payload.step_index].slice(-this.limits.promptSteps);
    this.conversations.delete(line.session);
    this.conversations.set(line.session, steps);
    while (this.conversations.size > this.limits.conversations) this.conversations.delete(this.conversations.keys().next().value!);
  }
  attach(line: ActivitySpoolLine): { context: Record<string, unknown>; settle(): void } {
    return { context: this.sent(line) ? { sent: true } : {}, settle: () => {} };
  }
  snapshot(): Conversation[] {
    return [...this.conversations.entries()].map(([session, prompts]) => ({ session, prompts }));
  }
}

const copy = (out: Record<string, unknown>, from: Record<string, unknown>, key: string, ok: (value: unknown) => boolean): void => {
  if (Object.hasOwn(from, key) && ok(from[key])) out[key] = from[key];
};
const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;
const isInt32 = (value: unknown): boolean => Number.isSafeInteger(value) && Math.abs(value as number) <= 2147483648;
const isText = (max: number) => (value: unknown): boolean => typeof value === "string" && value.length > 0 && value.length <= max;
const clean = (max: number) => (value: unknown): boolean => isText(max)(value) && !holdsCredential(value as string);

/** The payload of a record as it is sent now: copied again by name, under the
 *  capture options in force. */
export function antigravityPayload(line: ActivitySpoolLine, policy: ActivityPolicy): Record<string, unknown> {
  const from = line.payload, out: Record<string, unknown> = {};
  copy(out, from, "step_index", isStep);
  copy(out, from, "surface", value => typeof value === "string" && SURFACES.has(value));
  if (line.hook === "prompt") {
    copy(out, from, "prompt_length", isCount);
    if (policy.prompts) copy(out, from, "prompt", clean(ACTIVITY_HOOK_LIMITS.promptChars));
    return out;
  }
  for (const key of ["tool_name", "model", "step_status"]) copy(out, from, key, isText(128));
  for (const key of ["error_bytes", "output_bytes"]) copy(out, from, key, isCount);
  copy(out, from, "exit_code", isInt32);
  copy(out, from, "prompt_step", isStep);
  if (!policy.toolDetails) return out;
  const input = from.tool_input;
  if (isRecord(input) && Object.keys(input).every(key => ["CommandLine", "Cwd"].includes(key) && clean(2048)(input[key])) &&
    JSON.stringify(input).length <= ACTIVITY_HOOK_LIMITS.inputChars) out.tool_input = input;
  copy(out, from, "output", clean(ACTIVITY_HOOK_LIMITS.contentChars));
  copy(out, from, "error", clean(ACTIVITY_HOOK_LIMITS.contentChars));
  copy(out, from, "workspace_path", value => clean(2048)(value) && /^\//.test(value as string));
  return out;
}

function resource(connectVersion: string | undefined): ImportAttributes {
  if (connectVersion !== undefined && !CONNECT_VERSION.test(connectVersion)) throw new Error("invalid Connect version for the Antigravity source envelope");
  return { "service.name": "antigravity", "codetelemetry.connect.version": connectVersion };
}

export function antigravityEnvelope(logs: ImportLog[], connectVersion?: string): string {
  return JSON.stringify(toOtlpLogs(logs, resource(connectVersion), ANTIGRAVITY_SOURCE_SCOPE));
}

function frame(line: ActivitySpoolLine, policy: ActivityPolicy): ImportLog | null {
  const payload = antigravityPayload(line, policy);
  if (!isStep(payload.step_index) || (line.hook === "tool" && typeof payload.tool_name !== "string")) return null;
  const record = JSON.stringify({ kind: line.hook, payload });
  if (Buffer.byteLength(record) > ACTIVITY_HOOK_LIMITS.recordBytes) return null;
  return {
    timeUnixNano: line.t,
    attributes: { "event.name": ANTIGRAVITY_SOURCE_EVENT, "session.id": line.session, "source.event.id": line.id,
      "antigravity.source.version": 1, "antigravity.source.record": record },
  };
}

/** Remove the prompt marks of conversations idle past the record expiry: at
 *  most 64 a tick, from a bounded listing. */
async function sweepPromptMarks(stateDir: string, now: number, limits: HookLimits): Promise<void> {
  const directory = path.join(stateDir, "prompts");
  let handle: fs.Dir;
  try {
    handle = await fs.promises.opendir(directory, { bufferSize: 64 });
  } catch {
    return;
  }
  let seen = 0, removed = 0;
  try {
    for await (const entry of handle) {
      if (++seen > limits.spoolEntries || removed >= 64) break;
      if (!entry.isFile()) continue;
      const file = path.join(directory, entry.name);
      const stat = await fs.promises.lstat(file).catch(() => null);
      if (stat && now - stat.mtimeMs > limits.expireMs) {
        await fs.promises.unlink(file).catch(() => {});
        removed++;
      }
    }
  } finally {
    await handle.close().catch(() => {});
  }
}

export const ANTIGRAVITY_HOOK_SOURCE: HookSource<ActivitySpoolLine, ActivityPolicy> = Object.freeze({
  label: "Antigravity",
  format: ANTIGRAVITY_SOURCE_FORMAT,
  limits: ACTIVITY_LIMITS,
  spool: { segmentMs: ACTIVITY_HOOK_LIMITS.segmentMs, segmentBytes: ACTIVITY_HOOK_LIMITS.segmentBytes, lineBytes: ACTIVITY_HOOK_LIMITS.lineBytes },
  uploaded: UPLOADED,
  parseLine: (bytes: Uint8Array) => parseActivitySpoolLine(bytes, ["prompt", "tool"]),
  timeMs: (line: ActivitySpoolLine) => Number(BigInt(line.t) / 1_000_000n),
  isPolicy: isActivityPolicy,
  copyPolicy: (policy: ActivityPolicy) => ({ prompts: policy.prompts, toolDetails: policy.toolDetails }),
  reduced: activityPolicyIsReduced,
  context: (saved: unknown, limits: HookLimits) => new AntigravityContext(saved, limits as ActivityLimits),
  empty: (_line: ActivitySpoolLine, _policy: ActivityPolicy, context: Record<string, unknown>) => context.sent === true,
  frame: (line: ActivitySpoolLine, policy: ActivityPolicy) => frame(line, policy),
  envelope: antigravityEnvelope,
  recordBytes: activityRecordBytes(ANTIGRAVITY_SOURCE_SCOPE),
  sweep: sweepPromptMarks,
});
