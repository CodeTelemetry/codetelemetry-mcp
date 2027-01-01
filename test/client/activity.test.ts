// Antigravity and Devin on the shared hook collector: the generated hook
// programs on synthetic hook payloads and transcripts, the agents' hook files,
// the collector sources, the install lifecycle in a sandboxed home, and the
// Devin Cloud plugin. Nothing here reaches the real ~/.gemini, ~/.config/devin,
// a service manager or the network.

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { ANTIGRAVITY_CLIENT } from "../../src/client/antigravity/client.ts";
import { ANTIGRAVITY_HOOK_NAME, ANTIGRAVITY_HOOK_SOURCE, antigravityHookProgram, antigravityHooksState, installAntigravityHooks,
  removeAntigravityHooks } from "../../src/client/antigravity/source.ts";
import { DEVIN_CLIENT } from "../../src/client/devin/client.ts";
import { DEVIN_HOOK_SOURCE, DEVIN_LOCAL_PROGRAM, devinHookProgram, devinHooksState, installDevinHooks, removeDevinHooks } from "../../src/client/devin/source.ts";
import { devinPluginFiles } from "../../src/client/devin/plugin.ts";
import { HookCollector, hookDestinationHash } from "../../src/client/hooks/collector.ts";
import { activityHookLauncher } from "../../src/client/hooks/launchers.ts";
import { activityPaths, runActivityCommand, type ActivityHost } from "../../src/client/hooks/client.ts";
import { onboard } from "../../src/client/onboard.ts";
import type { FetchLike } from "../../src/client/otlp.ts";

const KEY = "cot_" + "synthetic".repeat(4);
const INGEST = "https://ingest.example.invalid";
const ON = { prompts: true, toolDetails: true }, OFF = { prompts: false, toolDetails: false };
const eventId = (contract: string, session: string, kind: string, key: string | number) =>
  createHash("sha256").update([contract, session, kind, String(key)].join("\0")).digest("hex").slice(0, 32);

function scratch(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
type Spooled = { v: 1; id: string; t: string; hook: string; session: string; p: typeof ON; payload: Record<string, any> };
function spooled(stateDir: string): Spooled[] {
  const spool = path.join(stateDir, "spool");
  if (!fs.existsSync(spool)) return [];
  return fs.readdirSync(spool).sort().flatMap(name => fs.readFileSync(path.join(spool, name), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)));
}
function runHook(program: string, payload: unknown, env: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, [program], { input: JSON.stringify(payload), env: { PATH: process.env.PATH, ...env }, timeout: 10_000 });
  return { status: result.status, stdout: result.stdout.toString() };
}

// ── Antigravity ──────────────────────────────────────────────────────────────

const CONVERSATION = "3f2b9c1e-0000-4000-8000-00000000a001";
/** A synthetic Antigravity transcript: two prompts, a passing and a failing command, a continuation's system message. */
function agTranscript(dir: string, surfaceDir = "antigravity"): string {
  const file = path.join(dir, ".gemini", surfaceDir, "brain", CONVERSATION, ".system_generated", "logs", "transcript_full.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const steps = [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2100-01-01T00:00:01Z",
      content: "<USER_REQUEST>\nlist the files\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command" }] },
    { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "Created At: x\nCommand exited with code 0.\n\nCommand output:\na.txt\r\nb.txt\r\n" },
    { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE" },
    { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2100-01-01T00:00:09Z",
      content: "<USER_REQUEST>\nlist the files\n</USER_REQUEST>" },
    { step_index: 5, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user." },
    { step_index: 6, source: "MODEL", type: "GENERIC", status: "DONE", content: "Command exited with code 2.\n\nCommand output:\nls: cannot access 'x': No such file\r\n" },
  ];
  fs.writeFileSync(file, steps.map(step => JSON.stringify(step)).join("\n") + "\n");
  return file;
}
const agPayload = (transcriptPath: string, hook: string, extra: Record<string, unknown> = {}) => ({
  conversationId: CONVERSATION, transcriptPath, hookEventName: hook, cwd: "/work", workspacePaths: ["/work/repo"], modelName: "gemini-test",
  lastUserInput: "list the files", ...extra,
});
const tool = (stepIdx: number, command: string) => ({ stepIdx, toolCall: { name: "run_command", args: { CommandLine: command, WaitMsBeforeAsync: "5000" } }, error: "" });

test("Antigravity hook: each prompt step once, the exit code from the tool's own step, the surface from the transcript's directory", t => {
  const dir = scratch(t, "ag-hook-"), state = path.join(dir, "state");
  fs.mkdirSync(path.join(state, "spool"), { recursive: true });
  const program = path.join(dir, "hook.cjs");
  fs.writeFileSync(program, antigravityHookProgram({ stateDir: state, policy: ON }));
  const transcript = agTranscript(dir);
  for (const payload of [agPayload(transcript, "PostToolUse", tool(2, "ls")), agPayload(transcript, "PostToolUse", tool(6, "ls x")),
    agPayload(transcript, "Stop"), agPayload(transcript, "PreInvocation")]) {
    assert.deepEqual(runHook(program, payload), { status: 0, stdout: "" });
  }
  const lines = spooled(state);
  assert.deepEqual(lines.map(line => [line.hook, line.payload.step_index]),
    [["prompt", 0], ["prompt", 4], ["model_call", 1], ["model_call", 3], ["tool", 2], ["tool", 6]],
    "both prompts and both model calls once, the system message never, PreInvocation nothing");
  const [first, second, _m1, _m2, ok, failed] = lines;
  assert.equal(first.payload.prompt, "list the files");
  assert.equal(second.payload.prompt, first.payload.prompt, "identical text, a second prompt");
  assert.equal(first.t, "4102444801000000000", "a prompt's time is its transcript step's");
  assert.deepEqual([ok.payload.exit_code, ok.payload.prompt_step, ok.payload.output, ok.payload.tool_input], [0, 0, "a.txt\nb.txt\n", { CommandLine: "ls" }]);
  assert.deepEqual([failed.payload.exit_code, failed.payload.error_bytes, failed.payload.prompt_step], [2, 0, 4], "a failing command is its exit code, not its empty error");
  assert.ok(lines.every(line => line.payload.surface === "app" && line.session === CONVERSATION));
  assert.deepEqual(lines.map(line => line.id), [
    eventId("antigravity-hooks-v1", CONVERSATION, "prompt", 0), eventId("antigravity-hooks-v1", CONVERSATION, "prompt", 4),
    eventId("antigravity-hooks-v1", CONVERSATION, "model_call", 1), eventId("antigravity-hooks-v1", CONVERSATION, "model_call", 3),
    eventId("antigravity-hooks-v1", CONVERSATION, "tool", 2), eventId("antigravity-hooks-v1", CONVERSATION, "tool", 6),
  ]);
  assert.equal(fs.existsSync(path.join(state, "dropped")), false);
  // The same events again write the tools again (their ids are fixed) and no prompt or model_call.
  runHook(program, agPayload(transcript, "PostToolUse", tool(2, "ls")));
  assert.deepEqual(spooled(state).slice(6).map(line => line.hook), ["tool"]);
});

test("Antigravity hook: content only under its options, a credential scrubbed, a bad event counted, the CLI and IDE named", t => {
  const dir = scratch(t, "ag-hook-"), state = path.join(dir, "state");
  fs.mkdirSync(path.join(state, "spool"), { recursive: true });
  const program = path.join(dir, "hook.cjs");
  fs.writeFileSync(program, antigravityHookProgram({ stateDir: state, policy: OFF }));
  const transcript = agTranscript(dir, "antigravity-cli");
  runHook(program, agPayload(transcript, "PostToolUse", { ...tool(2, "ls"), error: "boom AKIAABCDEFGHIJKLMNOP" }));
  for (const line of spooled(state)) {
    for (const key of ["prompt", "tool_input", "output", "error", "workspace_path"]) assert.ok(!(key in line.payload), key);
    assert.equal(line.payload.surface, "cli");
  }
  assert.ok(spooled(state).every(line => line.p.prompts === false && line.p.toolDetails === false));
  const enriched = path.join(dir, "on.cjs"), onState = path.join(dir, "on");
  fs.mkdirSync(path.join(onState, "spool"), { recursive: true });
  fs.writeFileSync(enriched, antigravityHookProgram({ stateDir: onState, policy: ON }));
  runHook(enriched, agPayload(agTranscript(dir, "antigravity-ide"), "PostToolUse", { ...tool(2, "export TOKEN=sk-ant-0123456789abcdefghij"), error: "denied for AKIAABCDEFGHIJKLMNOP" }));
  const toolLine = spooled(onState).find(line => line.hook === "tool")!;
  assert.equal(toolLine.payload.surface, "ide");
  assert.equal(toolLine.payload.tool_input, undefined, "a command carrying a secret is withheld whole");
  assert.ok(!JSON.stringify(toolLine).includes("AKIAABCDEFGHIJKLMNOP") && /<REDACTED>/.test(toolLine.payload.error));
  // A conversation id that is not an identity is a dropped event.
  runHook(enriched, { ...agPayload(transcript, "PostToolUse", tool(2, "ls")), conversationId: "a b" });
  assert.equal(fs.readFileSync(path.join(onState, "dropped"), "utf8"), ".");
  // The launcher answers {} before anything can fail, even with no interpreter.
  const launcher = activityHookLauncher({ marker: "m", stateDir: onState, program: enriched, node: { execPath: "/nonexistent/node" }, response: "{}" });
  const sh = path.join(dir, "hook.sh");
  fs.writeFileSync(sh, launcher, { mode: 0o700 });
  const answered = spawnSync("/bin/sh", [sh, "Stop"], { input: "{}", env: { PATH: "/nonexistent" } });
  assert.deepEqual([answered.status, answered.stdout.toString()], [0, "{}\n"]);
});

test("Antigravity hooks.json: one named entry, every other entry kept, removal restores the file", t => {
  const dir = scratch(t, "ag-hooks-"), file = path.join(dir, "config", "hooks.json");
  assert.deepEqual(installAntigravityHooks({ hooksFile: file, command: "/x/hook.sh" }), { status: "created" });
  assert.equal(antigravityHooksState({ hooksFile: file, command: "/x/hook.sh" }), "installed");
  assert.equal(removeAntigravityHooks({ hooksFile: file, createdByConnect: true }), true);
  assert.equal(fs.existsSync(file), false, "a file Connect created and emptied is removed");
  const mine = { "my-linter": { PostToolUse: [{ matcher: "run_command", hooks: [{ command: "./lint.sh" }] }] }, "safety-gate": { enabled: false } };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(mine));
  const result = installAntigravityHooks({ hooksFile: file, command: "/x/hook.sh" });
  assert.equal(result.status, "updated");
  assert.ok(result.backupPath && fs.existsSync(result.backupPath));
  const merged = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(merged), ["my-linter", "safety-gate", ANTIGRAVITY_HOOK_NAME]);
  assert.deepEqual({ "my-linter": merged["my-linter"], "safety-gate": merged["safety-gate"] }, mine);
  assert.deepEqual(installAntigravityHooks({ hooksFile: file, command: "/x/hook.sh" }), { status: "unchanged" });
  assert.equal(antigravityHooksState({ hooksFile: file, command: "/y/hook.sh" }), "partial");
  removeAntigravityHooks({ hooksFile: file, createdByConnect: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), mine);
  fs.writeFileSync(file, "{ not json");
  assert.throws(() => installAntigravityHooks({ hooksFile: file, command: "/x/hook.sh" }), /not valid JSON/);
});

// ── Devin ────────────────────────────────────────────────────────────────────

const SESSION = "quiet-otter";
const dvPayload = (hook: string, extra: Record<string, unknown> = {}) => ({ hook_event_name: hook, session_id: SESSION, prompt_id: "p-1", ...extra });

test("Devin hook: exec's outcome is the last exit code line, Devin's notes are dropped, a failing call is only a start", t => {
  const dir = scratch(t, "dv-hook-"), state = path.join(dir, "state");
  fs.mkdirSync(path.join(state, "spool"), { recursive: true });
  const program = path.join(dir, "hook.cjs");
  fs.writeFileSync(program, devinHookProgram({ stateDir: state, policy: ON }));
  const events = [
    dvPayload("SessionStart", { source: "startup", prompt_id: undefined }),
    dvPayload("UserPromptSubmit", { prompt: "run the tests", source: "user" }),
    dvPayload("PreToolUse", { tool_name: "exec", tool_use_id: "call_a", tool_input: { command: "npm test" } }),
    dvPayload("PostToolUse", { tool_name: "exec", tool_use_id: "call_a", tool_input: { command: "npm test" },
      tool_response: { success: true, error: null, output: "Output from command in shell 1a2b:\nprints\nExit code: 7 in a test name\n\n\nExit code: 1\n\n`| head` was parsed out.\n<truncation_notice>\nFull output written to: /tmp/devin-overflows-1/x\n</truncation_notice>" } }),
    dvPayload("PreToolUse", { tool_name: "read", tool_use_id: "call_b", tool_input: { file_path: "/w/missing" } }),
    dvPayload("Stop", { stop_hook_active: false, last_assistant_message: "done" }),
  ];
  for (const event of events) assert.deepEqual(runHook(program, event), { status: 0, stdout: "" });
  const lines = spooled(state);
  assert.deepEqual(lines.map(line => line.hook), ["UserPromptSubmit", "PreToolUse", "PostToolUse", "PreToolUse", "Stop"], "SessionStart is not registered");
  const post = lines[2].payload;
  assert.deepEqual([post.exit_code, post.reported_success, post.output], [1, true, "prints\nExit code: 7 in a test name\n"],
    "the last exit code line is Devin's; its notes and the overflow path are never kept");
  assert.ok(!JSON.stringify(lines).includes("devin-overflows") && !JSON.stringify(lines).includes("last_assistant_message"));
  assert.deepEqual(lines.map(line => line.id), [eventId("devin-hooks-v1", SESSION, "prompt", "p-1"), eventId("devin-hooks-v1", SESSION, "start", "call_a"),
    eventId("devin-hooks-v1", SESSION, "tool", "call_a"), eventId("devin-hooks-v1", SESSION, "start", "call_b"), eventId("devin-hooks-v1", SESSION, "stop", "p-1")]);
  assert.ok(lines.every(line => line.payload.surface === "unknown"), "this test's parent is not a devin binary");
});

test("Devin plugin hook: state under PLUGIN_DATA, the Cloud marker, stand-down beside a local install, metadata by its entry's env", t => {
  const dir = scratch(t, "dv-plugin-"), home = path.join(dir, "home"), data = path.join(dir, "data");
  fs.mkdirSync(home, { recursive: true });
  const files = devinPluginFiles({ version: "9.9.9" });
  const program = path.join(dir, "hook.cjs");
  fs.writeFileSync(program, files["hook.cjs"]);
  const env = { HOME: home, PLUGIN_DATA: data, CODETELEMETRY_DEVIN_SURFACE: "cloud" };
  // No drain is started in this test: the gap file says one started just now.
  fs.mkdirSync(path.join(data, "codetelemetry"), { recursive: true });
  fs.writeFileSync(path.join(data, "codetelemetry", "drain-started"), "now");
  runHook(program, dvPayload("UserPromptSubmit", { prompt: "hello" }), env);
  let lines = spooled(path.join(data, "codetelemetry"));
  assert.deepEqual(lines.map(line => [line.hook, line.payload.surface, line.payload.prompt]), [["UserPromptSubmit", "cloud", "hello"]]);
  runHook(program, dvPayload("UserPromptSubmit", { prompt: "again", prompt_id: "p-2" }), { ...env, CODETELEMETRY_CAPTURE: "metadata" });
  lines = spooled(path.join(data, "codetelemetry"));
  assert.equal(lines[1].payload.prompt, undefined);
  assert.equal(lines[1].payload.prompt_length, 5);
  fs.mkdirSync(path.dirname(path.join(home, DEVIN_LOCAL_PROGRAM)), { recursive: true });
  fs.writeFileSync(path.join(home, DEVIN_LOCAL_PROGRAM), "// local install");
  runHook(program, dvPayload("UserPromptSubmit", { prompt_id: "p-3" }), env);
  assert.equal(spooled(path.join(data, "codetelemetry")).length, 2, "a local install records; the plugin does not");
  const manifest = JSON.parse(files[".devin-plugin/plugin.json"]), hooks = JSON.parse(files["hooks.json"]);
  assert.deepEqual([manifest.name, manifest.version], ["codetelemetry", "9.9.9"]);
  assert.deepEqual(Object.keys(hooks), ["UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"]);
  assert.match(hooks.PostToolUse[0].hooks[0].command, /^node "\$\{PLUGIN_ROOT\}\/hook\.cjs" PostToolUse$/);
  assert.match(files["hook.cjs"], /"\/usr\/bin\/env","npx","-y","@codetelemetry\/connect@9\.9\.9","devin","drain"/, "the drain is pinned to the release");
  assert.throws(() => devinPluginFiles({ version: "latest" }), /exact Connect version/);
});

test("Devin config.json: Connect's groups under each event, the user's hooks and keys kept, removal leaves them", t => {
  const dir = scratch(t, "dv-config-"), file = path.join(dir, "devin", "config.json");
  const user = { version: 1, permissions: { allow: ["Exec(git)"] }, hooks: { PreToolUse: [{ matcher: "exec", hooks: [{ type: "command", command: "./guard.sh" }] }] } };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(user));
  const command = "/h/.local/share/codetelemetry/devin-hooks-v1/hook.sh";
  assert.equal(installDevinHooks({ configFile: file, command }).status, "updated");
  const merged = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(merged.permissions, user.permissions);
  assert.deepEqual(merged.hooks.PreToolUse[0], user.hooks.PreToolUse[0], "the user's group first, unchanged");
  assert.equal(devinHooksState({ configFile: file, command }), "installed");
  assert.equal(installDevinHooks({ configFile: file, command }).status, "unchanged");
  assert.equal(removeDevinHooks({ configFile: file }), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), user);
  fs.writeFileSync(file, '{ // a comment\n "version": 1 }');
  assert.throws(() => installDevinHooks({ configFile: file, command }), /not plain JSON/);
});

// ── Collector sources ────────────────────────────────────────────────────────

function collectorFor(t: TestContext, source: typeof ANTIGRAVITY_HOOK_SOURCE, lines: Spooled[], policy = ON) {
  const stateDir = scratch(t, "activity-collector-");
  fs.mkdirSync(path.join(stateDir, "spool"), { recursive: true });
  // Two buckets back from the clock: settled and closed.
  const now = 4_102_444_800_000 + 3 * 600_000;
  fs.writeFileSync(path.join(stateDir, "spool", `seg-${Math.floor(now / 600_000) - 2}.jsonl`), lines.map(line => JSON.stringify(line)).join("\n") + "\n");
  const posts: Array<{ body: any; key: string }> = [];
  const collector = new HookCollector(source, { stateDir, destinationHash: hookDestinationHash({ key: KEY, ingestEndpoint: INGEST }), policy,
    post: async (body, key) => { posts.push({ body: JSON.parse(body), key }); return { outcome: "ok", detail: "accepted", httpStatus: 200 }; },
    now: () => now, random: () => 0, connectVersion: "0.12.0" });
  return { collector, posts, stateDir };
}
const recordsOf = (body: any, key: string) => body.resourceLogs[0].scopeLogs[0].logRecords.map((row: any) => {
  const attrs = Object.fromEntries(row.attributes.map((a: any) => [a.key, a.value.stringValue ?? Number(a.value.intValue)]));
  return { ...attrs, record: JSON.parse(attrs[key]) };
});
const line = (hook: string, session: string, payload: Record<string, unknown>, id: string, t = "4102444800500000000", p = ON): Spooled =>
  ({ v: 1, id, t, hook, session, p, payload });

test("the Antigravity source: its wire names, each prompt step sent once, content reduced to the options in force", async t => {
  const prompt = line("prompt", CONVERSATION, { step_index: 0, surface: "app", prompt_length: 5, prompt: "hello" }, "a".repeat(32));
  const again = line("prompt", CONVERSATION, { step_index: 0, surface: "app", prompt_length: 5, prompt: "hello" }, "a".repeat(32));
  const toolLine = line("tool", CONVERSATION, { step_index: 2, surface: "app", tool_name: "run_command", exit_code: 1, error_bytes: 0, prompt_step: 0,
    tool_input: { CommandLine: "ls" }, output: "x\n", unknown_key: "dropped" }, "b".repeat(32));
  const { collector, posts } = collectorFor(t, ANTIGRAVITY_HOOK_SOURCE, [prompt, again, toolLine], { prompts: true, toolDetails: false });
  await collector.open();
  t.after(() => collector.close());
  await collector.tick({ immediate: true });
  assert.equal(posts.length, 1);
  const { body } = posts[0];
  const resMap = Object.fromEntries(body.resourceLogs[0].resource.attributes.map((a: any) => [a.key, a.value.stringValue]));
  assert.equal(resMap["service.name"], "antigravity");
  assert.equal(resMap["codetelemetry.connect.version"], "0.12.0");
  assert.equal(resMap["os.type"], process.platform);
  assert.ok(typeof resMap["service.instance.id"] === "string" && resMap["service.instance.id"].length > 0);
  assert.deepEqual(body.resourceLogs[0].scopeLogs[0].scope, { name: "codetelemetry-connect.antigravity-hooks", version: "1" });
  const records = recordsOf(body, "antigravity.source.record");
  assert.deepEqual(records.map((r: any) => [r["event.name"], r["session.id"], r["source.event.id"], r["antigravity.source.version"], r.record.kind]),
    [["antigravity.source_record", CONVERSATION, "a".repeat(32), 2, "prompt"], ["antigravity.source_record", CONVERSATION, "b".repeat(32), 2, "tool"]],
    "the repeated prompt step is consumed and not sent");
  assert.equal(records[0].record.payload.prompt, "hello");
  assert.deepEqual(records[1].record.payload, { step_index: 2, surface: "app", tool_name: "run_command", error_bytes: 0, exit_code: 1, prompt_step: 0 },
    "tool details are off now: no input or output, and an unknown key never travels");
});

test("the Devin source: a Stop carries the calls its turn started and never finished; a late result in the same read still counts", async t => {
  const L = [
    line("UserPromptSubmit", SESSION, { prompt_id: "p-1", surface: "cli", prompt_length: 3 }, "1".repeat(32)),
    line("PreToolUse", SESSION, { prompt_id: "p-1", surface: "cli", tool_use_id: "call_a", tool_name: "read" }, "2".repeat(32)),
    line("PreToolUse", SESSION, { prompt_id: "p-1", surface: "cli", tool_use_id: "call_b", tool_name: "read" }, "3".repeat(32)),
    line("PreToolUse", SESSION, { prompt_id: "p-1", surface: "cli", tool_use_id: "call_c", tool_name: "exec" }, "4".repeat(32)),
    line("PostToolUse", SESSION, { prompt_id: "p-1", surface: "cli", tool_use_id: "call_b", tool_name: "read", reported_success: true, output_bytes: 9 }, "5".repeat(32)),
    line("Stop", SESSION, { prompt_id: "p-1", surface: "cli" }, "6".repeat(32)),
    // Written by a concurrent hook just after the Stop.
    line("PostToolUse", SESSION, { prompt_id: "p-1", surface: "cli", tool_use_id: "call_c", tool_name: "exec", exit_code: 0, output_bytes: 1 }, "7".repeat(32)),
  ];
  const { collector, posts } = collectorFor(t, DEVIN_HOOK_SOURCE, L);
  await collector.open();
  t.after(() => collector.close());
  await collector.tick({ immediate: true });
  const records = recordsOf(posts[0].body, "devin.source.record");
  assert.deepEqual(records.map((r: any) => r.record.hook), ["UserPromptSubmit", "PostToolUse", "Stop", "PostToolUse"], "PreToolUse only feeds the context");
  assert.deepEqual(records[2].record.context, { unfinished: [{ tool_use_id: "call_a", tool_name: "read" }] });
  assert.equal(posts[0].body.resourceLogs[0].resource.attributes[0].value.stringValue, "devin");
});

// ── Lifecycle ────────────────────────────────────────────────────────────────

function host(t: TestContext): { home: string; host: ActivityHost; calls: string[]; fetchImpl: FetchLike; formatChecks: () => number } {
  const home = scratch(t, "activity-home-"), fixtures = scratch(t, "activity-runtime-");
  fs.writeFileSync(path.join(fixtures, "bin.ts"), 'import "./cli.ts";\n');
  fs.writeFileSync(path.join(fixtures, "cli.ts"), "export {};\n");
  const calls: string[] = [];
  let checks = 0;
  const fetchImpl: FetchLike = async (input, init) => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const format = headers["x-codetelemetry-source-format"];
    if (String(input) === `${INGEST}/v1/logs` && format) { checks++; return new Response("{}", { status: 200, headers: { "x-codetelemetry-source-format": format } }); }
    return new Response("{}", { status: 404 });
  };
  return { home, calls, fetchImpl, formatChecks: () => checks, host: {
    home, platform: "linux", nodeVersion: "24.1.0", uid: 501, env: {}, node: { execPath: process.execPath }, runtimeSource: fixtures, extension: ".ts",
    execute: (command, args) => { calls.push([command, ...args].join(" ").replaceAll(home, "<home>")); return ""; }, fetchImpl,
  } };
}

for (const client of [ANTIGRAVITY_CLIENT, DEVIN_CLIENT]) {
  test(`${client.label}: login installs settings, hook program, launcher, service and hook entries; disable and uninstall --purge take them back`, async t => {
    const sandbox = host(t), paths = activityPaths(client, sandbox.home);
    const userHooks = client.id === "antigravity" ? { mine: { Stop: [{ command: "./notify.sh" }] } }
      : { version: 1, hooks: { Stop: [{ hooks: [{ type: "command", command: "./notify.sh" }] }] } };
    fs.mkdirSync(path.dirname(paths.hooksFile), { recursive: true });
    fs.writeFileSync(paths.hooksFile, JSON.stringify(userHooks));
    const log: string[] = [];
    const result = await onboard({ client: client.id, key: KEY, endpoints: { ingestEndpoint: INGEST }, sendTest: false, verify: false, fetchImpl: sandbox.fetchImpl,
      logger: entry => log.push(entry), activity: { host: sandbox.host } });
    assert.ok(result.ok, JSON.stringify(result.steps));
    assert.equal(sandbox.formatChecks(), 1, "the format is checked before the key is stored");
    assert.deepEqual(result.activity?.hooks, "installed");
    assert.equal(result.activity?.service, "started");
    for (const file of [paths.config, paths.hook, paths.hookProgram, paths.collectorLauncher]) assert.ok(fs.existsSync(file), file);
    assert.equal(fs.statSync(paths.config).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(paths.hookProgram, "utf8").includes(KEY), "the hook program never holds the key");
    assert.match(fs.readFileSync(paths.collectorLauncher, "utf8"), new RegExp(` ${client.id} collect --settings `));
    assert.ok(sandbox.calls.some(call => call.includes(client.service.linuxName)), "the user service is started");
    assert.ok(log.some(entry => entry.startsWith(`Installed for ${client.label}:`)));
    const status = { lines: [] as string[] };
    assert.equal(await runActivityCommand(client, ["status"], {}, entry => status.lines.push(entry), sandbox.host), 0);
    assert.match(status.lines.join("\n"), new RegExp(`${client.label} collection: enabled[^]*Hooks: installed`));
    assert.equal(await runActivityCommand(client, ["disable"], {}, () => {}, sandbox.host), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(paths.hooksFile, "utf8")), userHooks, "disable leaves only the user's own hooks");
    assert.equal(await runActivityCommand(client, ["uninstall"], { purge: true }, () => {}, sandbox.host), 0);
    for (const target of [paths.config, paths.shareDir, paths.stateDir]) assert.equal(fs.existsSync(target), false, target);
    assert.deepEqual(JSON.parse(fs.readFileSync(paths.hooksFile, "utf8")), userHooks);
  });

  test(`${client.label}: a failed service start puts everything back and leaves no key on disk`, async t => {
    const sandbox = host(t), paths = activityPaths(client, sandbox.home);
    const failing = { ...sandbox.host, execute: (command: string, args: string[]) => {
      if (args.some(arg => /start|bootstrap/.test(arg))) throw new Error(`refused ${KEY}`);
      return "";
    } };
    await assert.rejects(onboard({ client: client.id, key: KEY, endpoints: { ingestEndpoint: INGEST }, sendTest: false, verify: false, fetchImpl: sandbox.fetchImpl,
      activity: { host: failing } }), /Nothing was installed/);
    for (const target of [paths.config, paths.shareDir, paths.stateDir, paths.hooksFile]) assert.equal(fs.existsSync(target), false, target);
  });
}

test("the CLI routes antigravity and devin subcommands and refuses what they do not take", async t => {
  const sandbox = host(t), out: string[] = [];
  assert.equal(await runActivityCommand(DEVIN_CLIENT, ["status"], {}, entry => out.push(entry), sandbox.host), 1);
  assert.match(out.join("\n"), /Devin collection is not set up on this machine\. Run: npx -y @codetelemetry\/connect login --client devin/);
  assert.equal(await runActivityCommand(ANTIGRAVITY_CLIENT, ["status"], { purge: true }, entry => out.push(entry), sandbox.host), 1);
  assert.equal(await runActivityCommand(DEVIN_CLIENT, ["drain", "/tmp/elsewhere"], {}, entry => out.push(entry), { ...sandbox.host, env: { CODETELEMETRY_INGEST_KEY: KEY } }), 1,
    "a drain only reads a state directory named codetelemetry");
  assert.equal(await runActivityCommand(DEVIN_CLIENT, ["drain", "/tmp/x/codetelemetry"], {}, entry => out.push(entry), { ...sandbox.host, env: {} }), 1);
  assert.match(out.join("\n"), /CODETELEMETRY_INGEST_KEY is not set; records stay on disk until it is\./);
});
