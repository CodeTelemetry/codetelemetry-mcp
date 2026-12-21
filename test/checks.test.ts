import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHECK_TOOLS, requestCheck, runChecksCommand } from "../src/client/checks.ts";
const key = "cot_" + "a".repeat(40);
test("standalone v1 transport preserves retries, workspace binding and bounded pages", async () => {
  const bodies: string[] = [];
  const workspace = { tenantId: "test-user", teamId: null, billingAccountId: "test-user" };
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.equal(url, "https://codetelemetry.com/api/agent/checks/v1/create");
    assert.equal(new Headers(init?.headers).get("x-codetelemetry-workspace"), JSON.stringify(workspace));
    assert.equal(init?.redirect, "error"); bodies.push(String(init?.body));
    return new Response(JSON.stringify({ ok: true, config: { contractVersion: 1, checkId: "sample", version: 1, published: false } }));
  };
  const args = { definition: { name: "Sample test", category: "unit_test" }, idempotencyKey: "sample-create" };
  const opts = { operation: "create" as const, key, args, workspace, fetchImpl };
  assert.equal((await requestCheck(opts)).ok, true); assert.equal((await requestCheck(opts)).ok, true);
  assert.equal(bodies[0], bodies[1]); assert.equal(bodies.length, 2);
  for (const extra of [{ grader: "default" }, { workspace: "other" }]) assert.equal((await requestCheck({ ...opts, args: { ...args, ...extra } })).error, "bad_input");
  assert.equal(bodies.length, 2);
  for (const version of [0, -1, "wrong"]) assert.equal((await requestCheck({ ...opts, operation: "results", args: { checkId: "sample", version } })).error, "bad_input");
});
test("errors, unknown contracts and uncertain requests never retry or expose server text", async () => {
  let requests = 0;
  const opts = { operation: "run" as const, args: { runId: "a".repeat(36) }, key };
  const refused = await requestCheck({ ...opts, fetchImpl: async () => { requests++; return new Response(JSON.stringify({ error: "insufficient_scope", message: key }), { status: 403 }); } });
  assert.equal(refused.error, "insufficient_scope"); assert.ok(!JSON.stringify(refused).includes(key));
  assert.equal((await requestCheck({ ...opts, fetchImpl: async () => new Response(JSON.stringify({ ok: true, config: { contractVersion: 2 } })) })).error, "unsupported_contract");
  assert.equal((await requestCheck({ ...opts, fetchImpl: async () => { requests++; throw new Error(key); } })).error, "check_request_uncertain");
  assert.equal(requests, 2);
  const echoed = await requestCheck({ ...opts, fetchImpl: async () => new Response(JSON.stringify({ ok: true, config: { contractVersion: 1, accidental: key } })) });
  assert.ok(!JSON.stringify(echoed).includes(key));
  assert.equal((await requestCheck({ ...opts, fetchImpl: async () => new Response("x".repeat(256 * 1024 + 1)) })).error, "check_request_uncertain");
});
test("CLI reads bounded explicit input and performs only the selected API request", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-cli-"));
  try {
    const file = path.join(dir, "request.json"); fs.writeFileSync(file, JSON.stringify({ checkId: "sample", version: 1, cursor: "next", start: 1, end: 2 }));
    const lines: string[] = []; let requests = 0;
    const result = await runChecksCommand(["results"], { input: file }, line => lines.push(line), async (url, init) => {
      requests++; assert.equal(url, "https://codetelemetry.com/api/agent/checks/v1/results"); assert.equal(JSON.parse(String(init?.body)).cursor, "next");
      return new Response(JSON.stringify({ ok: true, config: { contractVersion: 1, sessions: [], nextCursor: null } }));
    }, { CODETELEMETRY_INGEST_KEY: key });
    assert.equal(result, 0); assert.equal(requests, 1); assert.equal(JSON.parse(lines[0]).contractVersion, 1);
    fs.writeFileSync(file, "invalid " + key);
    await assert.rejects(runChecksCommand(["create"], { input: file }, () => {}), error => {
      assert.ok(!String(error).includes(key)); return /valid JSON object/.test(String(error));
    });
    fs.writeFileSync(file, "x".repeat(48 * 1024 + 1));
    await assert.rejects(runChecksCommand(["create"], { input: file }, () => {}), /48 KiB/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.equal(CHECK_TOOLS.length, 7);
});
