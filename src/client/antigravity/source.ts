// Antigravity (App, IDE and CLI) for the activity-hook client: the hook
// program's capture function, the hooks.json entry, and the collector source of
// antigravity-hooks-source-v1 (record version 2). The wire contract is
// docs/antigravity-hooks-contract.md in the private service; what a record
// means is decided there.
//
// Reads a bounded local transcript tail (O_NOFOLLOW | O_NONBLOCK, validated
// against the surface root and conversationId): USER_INPUT steps become prompt
// records, PLANNER_RESPONSE steps become model_call records (with separate
// input/cache_read/output token counters and opt-in replies/reasoning), tool
// steps supply exit codes, durations, and allowlisted inputs, and terminal Stop
// events resolve strictly unique prompt steps via in-memory comparison with
// atomic claims.

import fs from "node:fs";
import os from "node:os";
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
export const ANTIGRAVITY_SOURCE_VERSION = 2;
export const ANTIGRAVITY_SOURCE_EVENT = "antigravity.source_record";
export const ANTIGRAVITY_SOURCE_SCOPE = Object.freeze({ name: "codetelemetry-connect.antigravity-hooks", version: "1" });
export const ANTIGRAVITY_FILE_MARKER = "CodeTelemetry Antigravity hooks collector v1";
/** The named entry Connect owns in hooks.json. */
export const ANTIGRAVITY_HOOK_NAME = "codetelemetry";
/** The events the entry registers. PreToolUse is not: it must answer a permission decision. */
export const ANTIGRAVITY_HOOK_EVENTS = ["SessionStart", "PostToolUse", "Stop"] as const;
/** What the launcher prints for every event, before the program starts. */
export const ANTIGRAVITY_HOOK_RESPONSE = "{}";

// ── The hook program ─────────────────────────────────────────────────────────

const CAPTURE = String.raw`
var REQUEST = /<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>/;
var EXIT = /Command exited with code (-?\d{1,10})\./;
var OUTPUT = /\nCommand output:\n([\s\S]*)$/;
var CREATED_AT = /^Created At:\s*([^\n]+)$/m;
var COMPLETED_AT = /^Completed At:\s*([^\n]+)$/m;
var SENSITIVE_BODY_TOOLS = { read_file: 1, write_file: 1, edit_file: 1 };
var TERMINATION_REASONS = {
  NO_TOOL_CALL: 1, MAX_INVOCATIONS: 1, MAX_FORCED_INVOCATIONS: 1, MAX_TOKEN_BUDGET_EXCEEDED: 1,
  ERROR: 1, USER_CANCELED: 1, TERMINAL_STEP_TYPE: 1, TERMINAL_CUSTOM_HOOK: 1, INJECTED_RESPONSE: 1
};
function surfaceOf(file) {
  if (/\/\.gemini\/antigravity\//.test(file)) return "app";
  if (/\/\.gemini\/antigravity-cli\//.test(file)) return "cli";
  if (/\/\.gemini\/antigravity-ide\//.test(file)) return "ide";
  return "unknown";
}
function surfaceRootOf(file) {
  var m = /^(.*\/\.gemini\/antigravity(?:-cli|-ide)?)(?:\/|$)/.exec(file);
  return m ? m[1] : null;
}
function transcriptPath(value, conversation) {
  if (typeof value !== "string" || value.length > 4096 || value.indexOf("\u0000") >= 0) return null;
  var windows = process.platform === "win32", home = windows ? process.env.USERPROFILE : process.env.HOME;
  if (windows) value = value.replace(/\\/g, "/");
  if (value.indexOf("~/") === 0 && typeof home === "string") value = home + value.slice(1);
  if (windows) value = value.replace(/\\/g, "/");
  if (value.indexOf("/../") >= 0 || value.indexOf("../") === 0) return null;
  // Antigravity names transcript_full.jsonl; its docs name transcript.jsonl beside it.
  if (!(windows ? /^[A-Za-z]:\/[^:]+$/.test(value) : /^\//.test(value))) return null;
  if (!/\/transcript(?:_full)?\.jsonl$/.test(value)) return null;
  var root = surfaceRootOf(value);
  if (!root) return null;
  // Verify canonical containment inside surface root (reject symlink escapes).
  try {
    var realRoot = fs.realpathSync(root);
    var realFile = fs.realpathSync(value);
    var normRoot = windows ? realRoot.replace(/\\/g, "/") : realRoot;
    var normFile = windows ? realFile.replace(/\\/g, "/") : realFile;
    if (normFile !== normRoot && normFile.indexOf(normRoot + "/") !== 0) return null;
  } catch (error) { return null; }
  return value;
}
// The transcript's last records, oldest first, from a bounded read of its end.
// Never through a link, never waiting on a FIFO put in its place.
// Returns { steps, completeCoverage } where completeCoverage is true only if
// the full file fit in the tail, 0 malformed lines were skipped, and step 0
// (or an empty file) is at the start.
function tail(file) {
  var c = fs.constants, fd, out = [], malformed = 0, fullFile = false;
  try {
    if (process.platform === "win32" && !fs.lstatSync(file).isFile()) return { steps: out, completeCoverage: false };
    fd = fs.openSync(file, c.O_RDONLY | (c.O_NOFOLLOW || 0) | (c.O_NONBLOCK || 0)); } catch (error) { return { steps: out, completeCoverage: false }; }
  try {
    var stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { steps: out, completeCoverage: false };
    fullFile = stat.size <= LIMITS.transcriptTailBytes;
    var length = Math.min(stat.size, LIMITS.transcriptTailBytes), buffer = Buffer.alloc(length);
    var read = fs.readSync(fd, buffer, 0, length, stat.size - length);
    var lines = buffer.toString("utf8", 0, read).split("\n");
    if (!fullFile) lines.shift();
    var start = Math.max(0, lines.length - LIMITS.transcriptRecords);
    if (start > 0) fullFile = false;
    for (var i = start; i < lines.length; i++) {
      if (!lines[i]) continue;
      try {
        var record = JSON.parse(lines[i].replace(/^\uFEFF/, ""));
        if (isObject(record) && isInteger(record.step_index) && record.step_index >= 0) out.push(record);
        else malformed++;
      } catch (error) { malformed++; }
    }
  } finally { fs.closeSync(fd); }
  var complete = fullFile && malformed === 0 && (out.length === 0 || out[0].step_index === 0);
  return { steps: out, completeCoverage: complete };
}
function stateDirFor(name) {
  var directory = STATE + "/" + name;
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true, mode: 448 });
  return directory;
}
function readMark(kind, conversation) {
  try {
    var value = fs.readFileSync(stateDirFor(kind) + "/" + conversation, { encoding: "latin1", flag: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) });
    return /^\d{1,8}$/.test(value) ? +value : -1;
  } catch (error) { return -1; }
}
function writeMark(kind, conversation, step) {
  try {
    var file = stateDirFor(kind) + "/" + conversation, temporary = file + "." + process.pid + ".tmp";
    fs.writeFileSync(temporary, String(step), { mode: 384 });
    fs.renameSync(temporary, file);
  } catch (error) {}
}
function readClaims(conversation) {
  try {
    var raw = fs.readFileSync(stateDirFor("stops") + "/" + conversation, { encoding: "utf8", flag: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) });
    var arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter(function(n) { return isInteger(n) && n >= 0; }) : [];
  } catch (error) { return []; }
}
function writeClaims(conversation, claims) {
  try {
    var file = stateDirFor("stops") + "/" + conversation, temporary = file + "." + process.pid + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(claims.slice(-64)), { mode: 384 });
    fs.renameSync(temporary, file);
  } catch (error) {}
}
function readActivation() {
  var file = STATE + "/activation.json";
  var now = Date.now();
  var st = { v2_activated_at_ms: now, intervals: {} };
  try {
    var parsed = JSON.parse(fs.readFileSync(file, { encoding: "utf8", flag: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) }));
    if (isObject(parsed) && isInteger(parsed.v2_activated_at_ms)) st = parsed;
  } catch (error) {}
  if (!isObject(st.intervals)) st.intervals = {};
  var fields = ["prompts", "replies", "toolDetails", "reasoning"];
  var changed = false;
  for (var i = 0; i < fields.length; i++) {
    var f = fields[i], on = Boolean(POLICY[f]);
    if (on) {
      if (!isInteger(st.intervals[f])) { st.intervals[f] = now; changed = true; }
    } else {
      if (st.intervals[f] !== null && st.intervals[f] !== undefined) { st.intervals[f] = null; changed = true; }
    }
  }
  if (changed || !fs.existsSync(file)) {
    try {
      var tmp = file + "." + process.pid + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(st), { mode: 384 });
      fs.renameSync(tmp, file);
    } catch (error) {}
  }
  return st;
}
function fieldAllowed(act, field, stepMs) {
  if (!POLICY[field]) return false;
  var start = act.intervals && act.intervals[field];
  if (!isInteger(start)) return false;
  // Never allow missing timestamps or clock uncertainty to expand consent backward.
  if (!isFinite(stepMs) || stepMs <= 0) return true;
  return stepMs >= start;
}
function nanos(iso) {
  var ms = typeof iso === "string" ? Date.parse(iso) : NaN;
  return isFinite(ms) && ms > 0 ? String(ms) + "000000" : undefined;
}
function msOf(iso) {
  var ms = typeof iso === "string" ? Date.parse(iso) : NaN;
  return isFinite(ms) && ms > 0 ? ms : NaN;
}
function extractPromptText(step) {
  var raw = typeof step.content === "string" ? step.content.replace(/\r\n/g, "\n") : "";
  var m = REQUEST.exec(raw);
  return m ? m[1] : null;
}
function captureToolArgs(name, rawArgs) {
  if (!isObject(rawArgs)) return undefined;
  var args = {};
  if (name === "run_command") {
    verbatim(args, "CommandLine", rawArgs.CommandLine, LIMITS.inputChars, true);
    verbatim(args, "Cwd", rawArgs.Cwd, 2048, false);
  } else if (name === "read_file") {
    verbatim(args, "Path", rawArgs.Path, 2048, false);
    if (isInteger(rawArgs.StartLine)) args.StartLine = rawArgs.StartLine;
    if (isInteger(rawArgs.EndLine)) args.EndLine = rawArgs.EndLine;
  } else if (name === "write_file") {
    verbatim(args, "Path", rawArgs.Path, 2048, false);
    if (typeof rawArgs.Overwrite === "boolean") args.Overwrite = rawArgs.Overwrite;
    if (typeof rawArgs.Append === "boolean") args.Append = rawArgs.Append;
  } else if (name === "edit_file") {
    verbatim(args, "Path", rawArgs.Path, 2048, false);
  } else if (name === "search_web") {
    verbatim(args, "query", rawArgs.query, LIMITS.inputChars, true);
    verbatim(args, "domain", rawArgs.domain, 256, false);
  } else if (name === "invoke_subagent") {
    verbatim(args, "TypeName", rawArgs.TypeName, 128, false);
    verbatim(args, "Role", rawArgs.Role, 128, false);
    verbatim(args, "Model", rawArgs.Model, 128, false);
    verbatim(args, "Workspace", rawArgs.Workspace, 64, false);
  } else if (name === "webview_browser") {
    verbatim(args, "action", rawArgs.action, 128, false);
  } else if (name === "list_dir") {
    verbatim(args, "DirectoryPath", rawArgs.DirectoryPath, 2048, false);
  } else if (name === "grep_search") {
    verbatim(args, "Query", rawArgs.Query, LIMITS.inputChars, true);
    verbatim(args, "SearchPath", rawArgs.SearchPath, 2048, false);
  }
  return Object.keys(args).length && JSON.stringify(args).length <= LIMITS.inputChars ? args : undefined;
}
function capture(input) {
  var hook = input.hookEventName || input.hook_event_name;
  if (hook !== "SessionStart" && hook !== "PostToolUse" && hook !== "Stop") return true;
  var conversation = input.conversationId;
  if (typeof conversation !== "string" || !IDENTITY.test(conversation)) return false;
  var act = readActivation();
  if (hook === "SessionStart") {
    // Establish step 0 inclusive baseline before any prompt or reply exists.
    if (readMark("sessions", conversation) < 0) writeMark("sessions", conversation, 0);
    return true;
  }
  var file = transcriptPath(input.transcriptPath, conversation);
  var surface = file ? surfaceOf(file) : "unknown";
  var tailed = file ? tail(file) : { steps: [], completeCoverage: false };
  var steps = tailed.steps;
  var i, step, latest = -1;
  var writtenPrompt = readMark("prompts", conversation), highestPrompt = writtenPrompt;
  var writtenModel = readMark("models", conversation), highestModel = writtenModel;
  // 1. Emit new USER_INPUT (USER_EXPLICIT) prompts.
  for (i = 0; i < steps.length; i++) {
    step = steps[i];
    if (step.type !== "USER_INPUT" || step.source !== "USER_EXPLICIT" || step.step_index <= writtenPrompt) continue;
    if (step.step_index > highestPrompt) highestPrompt = step.step_index;
    var pText = extractPromptText(step);
    var prompt = { step_index: step.step_index, surface: surface };
    if (pText !== null) {
      prompt.prompt_length = pText.length;
      if (POLICY.prompts) {
        var scrubbed = promptText(pText);
        if (scrubbed !== undefined) {
          prompt.prompt = scrubbed;
          prompt.content_status = { prompt: "captured" };
        } else {
          prompt.content_status = { prompt: "withheld_credential" };
        }
      } else {
        prompt.content_status = { prompt: "disabled" };
      }
    } else {
      prompt.content_status = { prompt: "unavailable" };
    }
    emit("prompt", conversation, eventId(conversation, "prompt", step.step_index), prompt, nanos(step.created_at));
  }
  if (highestPrompt > writtenPrompt && failed === 0) writeMark("prompts", conversation, highestPrompt);

  // 2. Emit new PLANNER_RESPONSE model_call records.
  var lastPromptBefore = -1;
  for (i = 0; i < steps.length; i++) {
    step = steps[i];
    if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
      if (step.step_index > lastPromptBefore) lastPromptBefore = step.step_index;
      continue;
    }
    if (step.type !== "PLANNER_RESPONSE" || step.step_index <= writtenModel) continue;
    if (step.step_index > highestModel) highestModel = step.step_index;
    var mc = { step_index: step.step_index, surface: surface };
    if (lastPromptBefore >= 0) mc.prompt_step = lastPromptBefore;
    text(mc, "model", step.model, 128);
    if (isInteger(step.input_tokens) && step.input_tokens >= 0) mc.input_tokens = step.input_tokens;
    if (isInteger(step.cache_read_tokens) && step.cache_read_tokens >= 0) mc.cache_read_tokens = step.cache_read_tokens;
    if (isInteger(step.output_tokens) && step.output_tokens >= 0) mc.output_tokens = step.output_tokens;
    var stepMs = msOf(step.created_at);
    var replyStatus = "unavailable", reasoningStatus = "unavailable";
    if (typeof step.content === "string" && step.content.length > 0) {
      if (fieldAllowed(act, "replies", stepMs)) {
        content(mc, "content", step.content, LIMITS.promptChars);
        replyStatus = mc.content !== undefined ? "captured" : "withheld_credential";
      } else {
        replyStatus = "disabled";
      }
    }
    if (typeof step.thinking === "string" && step.thinking.length > 0) {
      if (fieldAllowed(act, "reasoning", stepMs)) {
        content(mc, "thinking", step.thinking, LIMITS.contentChars);
        reasoningStatus = mc.thinking !== undefined ? "captured" : "withheld_credential";
      } else {
        reasoningStatus = "disabled";
      }
    }
    mc.content_status = { reply: replyStatus, reasoning: reasoningStatus };
    emit("model_call", conversation, eventId(conversation, "model_call", step.step_index), mc, nanos(step.created_at));
  }
  if (highestModel > writtenModel && failed === 0) writeMark("models", conversation, highestModel);

  // 3. Terminal Stop: strictly unique candidate match in memory + atomic claim.
  if (hook === "Stop") {
    if (input.continuationActive === true) return true;
    var reason = typeof input.terminationReason === "string" && TERMINATION_REASONS[input.terminationReason] ? input.terminationReason : null;
    if (!reason || !tailed.completeCoverage) return true;
    var targetText = typeof input.lastUserInput === "string" ? input.lastUserInput.replace(/\r\n/g, "\n") : "";
    var matches = [];
    for (i = 0; i < steps.length; i++) {
      step = steps[i];
      if (step.type !== "USER_INPUT" || step.source !== "USER_EXPLICIT") continue;
      var extracted = extractPromptText(step);
      if (extracted !== null && extracted === targetText) matches.push(step.step_index);
    }
    if (matches.length !== 1) return true;
    var promptStep = matches[0];
    var claims = readClaims(conversation);
    if (claims.indexOf(promptStep) >= 0) return true;
    var stopRec = {
      prompt_step: promptStep,
      termination_reason: reason,
      surface: surface,
      error_bytes: typeof input.error === "string" ? Buffer.byteLength(input.error, "utf8") : 0
    };
    if (typeof input.fullyIdle === "boolean") stopRec.fully_idle = input.fullyIdle;
    if (POLICY.toolDetails) content(stopRec, "error", input.error, LIMITS.contentChars);
    emit("stop", conversation, eventId(conversation, "stop", promptStep), stopRec);
    if (failed === 0) {
      claims.push(promptStep);
      writeClaims(conversation, claims);
    }
    return true;
  }

  // 4. PostToolUse: tool metadata, duration_ms, allowlisted input, non-sensitive output.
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
  var cMatch = CREATED_AT.exec(body), dMatch = COMPLETED_AT.exec(body);
  if (cMatch && dMatch) {
    var cMs = msOf(cMatch[1].trim()), dMs = msOf(dMatch[1].trim());
    if (isFinite(cMs) && isFinite(dMs) && dMs >= cMs && (dMs - cMs) <= 2147483647) tool.duration_ms = dMs - cMs;
  }
  output = OUTPUT.exec(body);
  output = output ? output[1].replace(/\r\n/g, "\n") : undefined;
  if (output !== undefined) tool.output_bytes = Buffer.byteLength(output, "utf8");
  var inStatus = "unavailable", outStatus = SENSITIVE_BODY_TOOLS[call.name] ? "unsupported" : "unavailable", errStatus = "unavailable";
  if (POLICY.toolDetails) {
    var capturedArgs = captureToolArgs(call.name, call.args);
    if (capturedArgs !== undefined) { tool.tool_input = capturedArgs; inStatus = "captured"; }
    else if (isObject(call.args) && Object.keys(call.args).length > 0) inStatus = "unsupported";
    if (!SENSITIVE_BODY_TOOLS[call.name] && output !== undefined) {
      content(tool, "output", output, LIMITS.contentChars);
      outStatus = tool.output !== undefined ? "captured" : "withheld_credential";
    }
    if (typeof input.error === "string" && input.error.length > 0) {
      content(tool, "error", input.error, LIMITS.contentChars);
      errStatus = tool.error !== undefined ? "captured" : "withheld_credential";
    }
    if (Array.isArray(input.workspacePaths)) verbatim(tool, "workspace_path", input.workspacePaths[0], 2048, false);
  } else {
    if (isObject(call.args) && Object.keys(call.args).length > 0) inStatus = "disabled";
    if (!SENSITIVE_BODY_TOOLS[call.name] && output !== undefined) outStatus = "disabled";
    if (typeof input.error === "string" && input.error.length > 0) errStatus = "disabled";
  }
  tool.content_status = { input: inStatus, output: outStatus, error: errStatus };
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
  return { SessionStart: [handler], PostToolUse: [{ matcher: "", hooks: [handler] }], Stop: [handler] };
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
const UPLOADED = new Set(["prompt", "tool", "model_call", "stop", "parent_link"]);
const CONTENT_STATUSES = new Set(["captured", "disabled", "unsupported", "withheld_credential", "unavailable"]);
const TERMINATION_REASONS = new Set([
  "NO_TOOL_CALL", "MAX_INVOCATIONS", "MAX_FORCED_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED",
  "ERROR", "USER_CANCELED", "TERMINAL_STEP_TYPE", "TERMINAL_CUSTOM_HOOK", "INJECTED_RESPONSE",
]);
const SENSITIVE_BODY_TOOLS = new Set(["read_file", "write_file", "edit_file"]);

type Conversation = { session: string; prompts: number[]; models?: number[]; stops?: number[] };

/** The steps already sent, per conversation: each prompt, model_call, and stop
 *  is sent once. Bounded in conversations and steps. */
class AntigravityContext implements HookContext<ActivitySpoolLine> {
  private conversations = new Map<string, { prompts: number[]; models: number[]; stops: number[] }>();
  private limits: ActivityLimits;
  constructor(saved: unknown, limits: ActivityLimits) {
    this.limits = limits;
    if (!Array.isArray(saved)) return;
    for (const entry of saved.slice(-limits.conversations)) {
      if (!isRecord(entry) || typeof entry.session !== "string" || !Array.isArray(entry.prompts)) continue;
      this.conversations.set(entry.session, {
        prompts: entry.prompts.filter(isStep).slice(-limits.promptSteps),
        models: Array.isArray(entry.models) ? entry.models.filter(isStep).slice(-limits.promptSteps) : [],
        stops: Array.isArray(entry.stops) ? entry.stops.filter(isStep).slice(-limits.promptSteps) : [],
      });
    }
  }
  private keyOf(line: ActivitySpoolLine): { bucket: "prompts" | "models" | "stops"; step: number } | null {
    if (line.hook === "prompt" && isStep(line.payload.step_index)) return { bucket: "prompts", step: line.payload.step_index };
    if (line.hook === "model_call" && isStep(line.payload.step_index)) return { bucket: "models", step: line.payload.step_index };
    if (line.hook === "stop" && isStep(line.payload.prompt_step)) return { bucket: "stops", step: line.payload.prompt_step };
    return null;
  }
  private sent(line: ActivitySpoolLine): boolean {
    const k = this.keyOf(line);
    if (!k) return false;
    return (this.conversations.get(line.session)?.[k.bucket] ?? []).includes(k.step);
  }
  observe(line: ActivitySpoolLine): void {
    const k = this.keyOf(line);
    if (!k || this.sent(line)) return;
    const cur = this.conversations.get(line.session) ?? { prompts: [], models: [], stops: [] };
    const next = { ...cur, [k.bucket]: [...cur[k.bucket], k.step].slice(-this.limits.promptSteps) };
    this.conversations.delete(line.session);
    this.conversations.set(line.session, next);
    while (this.conversations.size > this.limits.conversations) this.conversations.delete(this.conversations.keys().next().value!);
  }
  attach(line: ActivitySpoolLine): { context: Record<string, unknown>; settle(): void } {
    return { context: this.sent(line) ? { sent: true } : {}, settle: () => {} };
  }
  snapshot(): Conversation[] {
    return [...this.conversations.entries()].map(([session, c]) => ({
      session,
      prompts: c.prompts,
      ...(c.models.length ? { models: c.models } : {}),
      ...(c.stops.length ? { stops: c.stops } : {}),
    }));
  }
}

const copy = (out: Record<string, unknown>, from: Record<string, unknown>, key: string, ok: (value: unknown) => boolean): void => {
  if (Object.hasOwn(from, key) && ok(from[key])) out[key] = from[key];
};
const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;
const isInt32 = (value: unknown): boolean => Number.isSafeInteger(value) && Math.abs(value as number) <= 2147483648;
const isText = (max: number) => (value: unknown): boolean => typeof value === "string" && value.length > 0 && value.length <= max;
const clean = (max: number) => (value: unknown): boolean => isText(max)(value) && !holdsCredential(value as string);
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

const TOOL_INPUT_ALLOWED: Readonly<Record<string, Readonly<Record<string, "string" | "number" | "boolean">>>> = {
  run_command: { CommandLine: "string", Cwd: "string" },
  read_file: { Path: "string", StartLine: "number", EndLine: "number" },
  write_file: { Path: "string", Overwrite: "boolean", Append: "boolean" },
  edit_file: { Path: "string" },
  search_web: { query: "string", domain: "string" },
  invoke_subagent: { TypeName: "string", Role: "string", Model: "string", Workspace: "string" },
  webview_browser: { action: "string" },
  list_dir: { DirectoryPath: "string" },
  grep_search: { Query: "string", SearchPath: "string" },
};

function filterContentStatus(raw: unknown, keys: readonly string[]): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const key of keys) {
    const val = raw[key];
    if (typeof val === "string" && CONTENT_STATUSES.has(val)) out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The payload of a record as it is sent now: copied again by name, under the
 *  capture options currently in force. */
export function antigravityPayload(line: ActivitySpoolLine, policy: ActivityPolicy): Record<string, unknown> {
  const from = line.payload, out: Record<string, unknown> = {};
  copy(out, from, "surface", value => typeof value === "string" && SURFACES.has(value));
  if (typeof from.parent_session_id === "string" && IDENTITY.test(from.parent_session_id) && from.parent_session_id !== line.session) {
    out.parent_session_id = from.parent_session_id;
    copy(out, from, "agent_name", isText(64));
    copy(out, from, "nesting_depth", value => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 16);
  }

  if (line.hook === "prompt") {
    copy(out, from, "step_index", isStep);
    copy(out, from, "prompt_length", isCount);
    if (policy.prompts) copy(out, from, "prompt", clean(ACTIVITY_HOOK_LIMITS.promptChars));
    const st = filterContentStatus(from.content_status, ["prompt"]);
    if (st) out.content_status = policy.prompts ? st : { prompt: "disabled" };
    return out;
  }

  if (line.hook === "model_call") {
    copy(out, from, "step_index", isStep);
    copy(out, from, "prompt_step", isStep);
    copy(out, from, "model", isText(128));
    for (const key of ["input_tokens", "cache_read_tokens", "output_tokens"]) copy(out, from, key, isCount);
    if (policy.replies) copy(out, from, "content", clean(ACTIVITY_HOOK_LIMITS.promptChars));
    if (policy.reasoning) copy(out, from, "thinking", clean(ACTIVITY_HOOK_LIMITS.contentChars));
    const st = filterContentStatus(from.content_status, ["reply", "reasoning"]);
    if (st) {
      out.content_status = {
        reply: policy.replies ? (st.reply ?? "unavailable") : "disabled",
        reasoning: policy.reasoning ? (st.reasoning ?? "unavailable") : "disabled",
      };
    }
    return out;
  }

  if (line.hook === "stop") {
    copy(out, from, "prompt_step", isStep);
    copy(out, from, "termination_reason", value => typeof value === "string" && TERMINATION_REASONS.has(value));
    if (typeof from.fully_idle === "boolean") out.fully_idle = from.fully_idle;
    copy(out, from, "error_bytes", isCount);
    if (policy.toolDetails) copy(out, from, "error", clean(ACTIVITY_HOOK_LIMITS.contentChars));
    return out;
  }

  if (line.hook === "parent_link") {
    return out;
  }

  // tool
  copy(out, from, "step_index", isStep);
  for (const key of ["tool_name", "model", "step_status"]) copy(out, from, key, isText(128));
  for (const key of ["error_bytes", "output_bytes", "duration_ms"]) copy(out, from, key, isCount);
  copy(out, from, "exit_code", isInt32);
  copy(out, from, "prompt_step", isStep);
  const st = filterContentStatus(from.content_status, ["input", "output", "error"]);
  if (!policy.toolDetails) {
    if (st) out.content_status = { input: st.input === "captured" ? "disabled" : st.input, output: st.output === "captured" ? "disabled" : st.output, error: st.error === "captured" ? "disabled" : st.error };
    return out;
  }
  const toolName = typeof out.tool_name === "string" ? out.tool_name : "";
  const allowed = TOOL_INPUT_ALLOWED[toolName];
  const input = from.tool_input;
  if (allowed && isRecord(input) && Object.keys(input).length > 0 &&
    Object.keys(input).every(key => Object.hasOwn(allowed, key) && typeof input[key] === allowed[key] && (allowed[key] !== "string" || clean(2048)(input[key]))) &&
    JSON.stringify(input).length <= ACTIVITY_HOOK_LIMITS.inputChars) out.tool_input = input;
  if (!SENSITIVE_BODY_TOOLS.has(toolName)) copy(out, from, "output", clean(ACTIVITY_HOOK_LIMITS.contentChars));
  copy(out, from, "error", clean(ACTIVITY_HOOK_LIMITS.contentChars));
  copy(out, from, "workspace_path", value => clean(2048)(value) && /^(?:\/|[A-Za-z]:[\\/])/.test(value as string));
  if (st) out.content_status = st;
  return out;
}

function resource(connectVersion: string | undefined): ImportAttributes {
  if (connectVersion !== undefined && !CONNECT_VERSION.test(connectVersion)) throw new Error("invalid Connect version for the Antigravity source envelope");
  const host = os.hostname().trim().toLowerCase();
  return {
    "service.name": "antigravity",
    "codetelemetry.connect.version": connectVersion,
    ...(host ? { "service.instance.id": host, "host.name": host } : {}),
    "os.type": process.platform,
  };
}

export function antigravityEnvelope(logs: ImportLog[], connectVersion?: string): string {
  return JSON.stringify(toOtlpLogs(logs, resource(connectVersion), ANTIGRAVITY_SOURCE_SCOPE));
}

function frame(line: ActivitySpoolLine, policy: ActivityPolicy): ImportLog | null {
  const payload = antigravityPayload(line, policy);
  if (line.hook === "prompt" && !isStep(payload.step_index)) return null;
  if (line.hook === "tool" && (!isStep(payload.step_index) || typeof payload.tool_name !== "string")) return null;
  if (line.hook === "model_call" && !isStep(payload.step_index)) return null;
  if (line.hook === "stop" && (!isStep(payload.prompt_step) || typeof payload.termination_reason !== "string")) return null;
  if (line.hook === "parent_link" && typeof payload.parent_session_id !== "string") return null;
  const record = JSON.stringify({ kind: line.hook, payload });
  if (Buffer.byteLength(record) > ACTIVITY_HOOK_LIMITS.recordBytes) return null;
  return {
    timeUnixNano: line.t,
    attributes: { "event.name": ANTIGRAVITY_SOURCE_EVENT, "session.id": line.session, "source.event.id": line.id,
      "antigravity.source.version": ANTIGRAVITY_SOURCE_VERSION, "antigravity.source.record": record },
  };
}

/** Remove stale prompt/model/stop/session marks of conversations idle past the record expiry. */
async function sweepPromptMarks(stateDir: string, now: number, limits: HookLimits): Promise<void> {
  for (const sub of ["prompts", "models", "stops", "sessions"]) {
    const directory = path.join(stateDir, sub);
    let handle: fs.Dir;
    try {
      handle = await fs.promises.opendir(directory, { bufferSize: 64 });
    } catch {
      continue;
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
}

export const ANTIGRAVITY_HOOK_SOURCE: HookSource<ActivitySpoolLine, ActivityPolicy> = Object.freeze({
  label: "Antigravity",
  format: ANTIGRAVITY_SOURCE_FORMAT,
  limits: ACTIVITY_LIMITS,
  spool: { segmentMs: ACTIVITY_HOOK_LIMITS.segmentMs, segmentBytes: ACTIVITY_HOOK_LIMITS.segmentBytes, lineBytes: ACTIVITY_HOOK_LIMITS.lineBytes },
  uploaded: UPLOADED,
  parseLine: (bytes: Uint8Array) => parseActivitySpoolLine(bytes, ["prompt", "tool", "model_call", "stop", "parent_link"]),
  timeMs: (line: ActivitySpoolLine) => Number(BigInt(line.t) / 1_000_000n),
  isPolicy: isActivityPolicy,
  copyPolicy: (policy: ActivityPolicy) => ({
    prompts: policy.prompts,
    toolDetails: policy.toolDetails,
    ...(policy.replies !== undefined ? { replies: policy.replies } : {}),
    ...(policy.reasoning !== undefined ? { reasoning: policy.reasoning } : {}),
  }),
  reduced: activityPolicyIsReduced,
  context: (saved: unknown, limits: HookLimits) => new AntigravityContext(saved, limits as ActivityLimits),
  empty: (_line: ActivitySpoolLine, _policy: ActivityPolicy, context: Record<string, unknown>) => context.sent === true,
  frame: (line: ActivitySpoolLine, policy: ActivityPolicy) => frame(line, policy),
  envelope: antigravityEnvelope,
  recordBytes: activityRecordBytes(ANTIGRAVITY_SOURCE_SCOPE),
  sweep: sweepPromptMarks,
});
