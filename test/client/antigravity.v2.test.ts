import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { antigravityHookProgram, antigravityPayload } from "../../src/client/antigravity/source.ts";

const CONV = "11111111-1111-4111-8111-111111111111";

function runHook(program: string, payload: unknown): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, [program], { input: JSON.stringify(payload), encoding: "utf8" });
  return { status: result.status, stdout: result.stdout };
}

function spooled(stateDir: string): Array<Record<string, any>> {
  const dir = path.join(stateDir, "spool");
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter(f => f.endsWith(".jsonl")).sort();
  return files.flatMap(f => fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)));
}

function makeTranscript(root: string, conv: string, rows: unknown[]): string {
  const file = path.join(root, ".gemini", "antigravity", "brain", conv, ".system_generated", "logs", "transcript_full.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

test("Antigravity v2 hook: fresh tool-free turn, replies/reasoning consent isolation, tool duration & sensitive file-body guard", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-v2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, "state");
  fs.mkdirSync(path.join(state, "spool"), { recursive: true });
  const program = path.join(dir, "hook.cjs");
  // Migrated v1 policy: prompts + toolDetails ON, replies + reasoning OFF by default.
  fs.writeFileSync(program, antigravityHookProgram({ stateDir: state, policy: { prompts: true, toolDetails: true } }));

  const nowIso = new Date(Date.now() + 5_000).toISOString();
  const transcript = makeTranscript(dir, CONV, [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: nowIso, content: "<USER_REQUEST>\nSummarize README\n</USER_REQUEST>" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: nowIso, model: "gemini-helium-medium", input_tokens: 2800, cache_read_tokens: 14500, output_tokens: 320, content: "Private reply", thinking: "Private reasoning" },
    { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: nowIso, content: "Created At: 2026-12-30T10:00:02-05:00\nCompleted At: 2026-12-30T10:00:06-05:00\nShowing lines 1-2\n1: SECRET BODY" },
  ]);

  assert.equal(runHook(program, { hookEventName: "SessionStart", conversationId: CONV, transcriptPath: transcript }).status, 0);
  assert.equal(runHook(program, {
    hookEventName: "PostToolUse", conversationId: CONV, transcriptPath: transcript, stepIdx: 2, error: "",
    toolCall: { id: "t1", name: "read_file", args: { Path: "/home/user/README.md", StartLine: 1, EndLine: 10 } },
  }).status, 0);
  assert.equal(runHook(program, {
    hookEventName: "Stop", conversationId: CONV, transcriptPath: transcript,
    lastUserInput: "Summarize README", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: true,
  }).status, 0);
  assert.equal(runHook(program, {
    hookEventName: "Stop", conversationId: CONV, transcriptPath: transcript,
    lastUserInput: "Summarize README", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false,
  }).status, 0);
  // Replay of identical Stop produces 0 extra stop records (atomic claim).
  assert.equal(runHook(program, {
    hookEventName: "Stop", conversationId: CONV, transcriptPath: transcript,
    lastUserInput: "Summarize README", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false,
  }).status, 0);

  const lines = spooled(state);
  const models = lines.filter(l => l.hook === "model_call");
  const tools = lines.filter(l => l.hook === "tool");
  const stops = lines.filter(l => l.hook === "stop");
  assert.equal(models.length, 1);
  assert.equal(models[0].payload.input_tokens, 2800);
  assert.equal(models[0].payload.cache_read_tokens, 14500);
  assert.equal(models[0].payload.output_tokens, 320);
  assert.equal(models[0].payload.content, undefined, "replies default false on migrated installs");
  assert.equal(models[0].payload.thinking, undefined, "reasoning default false");
  assert.deepEqual(models[0].payload.content_status, { reply: "disabled", reasoning: "disabled" });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].payload.duration_ms, 4000);
  assert.deepEqual(tools[0].payload.tool_input, { Path: "/home/user/README.md", StartLine: 1, EndLine: 10 });
  assert.equal(tools[0].payload.output, undefined, "sensitive read_file body excluded");
  assert.equal(tools[0].payload.content_status.input, "captured");
  assert.equal(tools[0].payload.content_status.output, "unsupported");
  assert.equal(stops.length, 1, "continuationActive=true ignored and replay deduplicated");
  assert.equal(stops[0].payload.prompt_step, 0);
});

test("Antigravity v2 hook: repeated prompts retain ambiguity and symlink escape is rejected", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-v2-ambig-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, "state");
  fs.mkdirSync(path.join(state, "spool"), { recursive: true });
  const program = path.join(dir, "hook.cjs");
  fs.writeFileSync(program, antigravityHookProgram({ stateDir: state, policy: { prompts: true, toolDetails: true } }));

  const nowIso = new Date(Date.now() + 5_000).toISOString();
  const transcript = makeTranscript(dir, CONV, [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: nowIso, content: "<USER_REQUEST>\nRun cat present.txt\n</USER_REQUEST>" },
    { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: nowIso, content: "<USER_REQUEST>\nRun cat absent.txt\n</USER_REQUEST>" },
    { step_index: 8, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: nowIso, content: "<USER_REQUEST>\nRun cat present.txt\n</USER_REQUEST>" },
  ]);

  // Repeated prompt text -> ambiguous -> must NOT emit stop bound to step 8.
  runHook(program, {
    hookEventName: "Stop", conversationId: CONV, transcriptPath: transcript,
    lastUserInput: "Run cat present.txt", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false,
  });
  // Unique prompt text -> resolves cleanly to step 4.
  runHook(program, {
    hookEventName: "Stop", conversationId: CONV, transcriptPath: transcript,
    lastUserInput: "Run cat absent.txt", terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false,
  });
  const stops = spooled(state).filter(l => l.hook === "stop");
  assert.deepEqual(stops.map(s => s.payload.prompt_step), [4]);

  // Symlink escape outside surface root is rejected.
  const outside = path.join(dir, "outside.jsonl");
  fs.writeFileSync(outside, JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nsecret\n</USER_REQUEST>" }) + "\n");
  const linkDir = path.join(dir, ".gemini", "antigravity", "brain", "22222222-2222-4222-8222-222222222222", ".system_generated", "logs");
  fs.mkdirSync(linkDir, { recursive: true });
  const symlinkPath = path.join(linkDir, "transcript_full.jsonl");
  fs.symlinkSync(outside, symlinkPath);
  runHook(program, {
    hookEventName: "Stop", conversationId: "22222222-2222-4222-8222-222222222222", transcriptPath: symlinkPath,
    lastUserInput: "secret", terminationReason: "NO_TOOL_CALL", fullyIdle: true,
  });
  assert.equal(spooled(state).filter(l => l.session === "22222222-2222-4222-8222-222222222222").length, 0);
});

test("Antigravity v2 payload: replies=false reasoning=true emits thinking only without reply text", () => {
  const line = {
    v: 1 as const, id: "a".repeat(32), t: "1798642800000000000", hook: "model_call", session: CONV,
    p: { prompts: true, toolDetails: true, replies: true, reasoning: true },
    payload: {
      step_index: 1, surface: "app", model: "gemini-helium-medium",
      input_tokens: 100, cache_read_tokens: 200, output_tokens: 50,
      content: "Reply text", thinking: "Thinking text",
      content_status: { reply: "captured", reasoning: "captured" },
    },
  };
  const thinkingOnly = antigravityPayload(line, { prompts: true, toolDetails: true, replies: false, reasoning: true });
  assert.equal(thinkingOnly.content, undefined);
  assert.equal(thinkingOnly.thinking, "Thinking text");
  assert.deepEqual(thinkingOnly.content_status, { reply: "disabled", reasoning: "captured" });
});
