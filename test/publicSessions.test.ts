// Public sessions: the MCP tools and the connect CLI read sample and published
// sessions with no credentials (no Authorization header, even when a key is
// held), and the key-authenticated publish tools require an explicit
// acknowledgement. Drives a mock of the CodeTelemetry public routes.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { OnboardingSession } from "../src/session.ts";
import { callTool, type ToolContext } from "../src/tools.ts";
import { runPublicSessionsCommand } from "../src/client/publicSessionsCommand.ts";

const KEY = "cot_" + "publicsessionspublicsession01";
const PUBLIC_ID = `pub_${"A".repeat(43)}`;

type Seen = { method: string; url: string; auth: string; body: string };

function startMock(): Promise<{ base: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const url = req.url || "";
        seen.push({ method: req.method || "", url, auth: String(req.headers.authorization || ""), body });
        const json = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
        if (req.method === "GET" && url === "/api/public/sessions") {
          return json(200, { sessions: [{ id: "s-4f9c", kind: "sample", title: "Refactor Artifact Cache", repo: "infra-control", eventCount: 8 }] });
        }
        if (req.method === "GET" && url === `/api/public/sessions/${PUBLIC_ID}`) {
          return json(200, { id: PUBLIC_ID, kind: "published", service: "claude-code", state: "ready", dataNotice: "published" });
        }
        if (req.method === "POST" && url === "/api/public/sessions/s-4f9c/events") {
          return json(200, { id: "s-4f9c", kind: "sample", events: [{ position: 0, ts: "2026-11-22T12:00:00Z", kind: "prompt", label: "User prompt", detail: "Refactor\u001b[31m the cache" }], nextPosition: 1, dataNotice: "sample" });
        }
        if (req.method === "GET" && url.startsWith("/api/public/sessions/")) return json(404, { error: "public_session_not_found", message: "No public session has this id." });
        if (req.method === "POST" && url.startsWith("/api/agent/")) {
          if (req.headers.authorization !== `Bearer ${KEY}`) return json(401, { error: "invalid or revoked key" });
          if (url === "/api/agent/publish-session") return json(200, { ok: true, publicId: PUBLIC_ID, url: `https://codetelemetry.com/api/public/sessions/${PUBLIC_ID}`,
            pageUrl: `https://codetelemetry.com/public/sessions/${PUBLIC_ID}`,
            pullRequests: [{ url: "https://github.com/example/repo/pull/3", ref: "example/repo#3", source: "gate", checks: [{ at: "2026-11-22T12:00:00Z", headSha: "abcdef1", result: "success", score: 90, threshold: 70 }] }] });
          if (url === "/api/agent/unpublish-session") return json(200, { ok: true, unpublished: true, publicId: PUBLIC_ID });
          if (url === "/api/agent/published-sessions") return json(200, { ok: true, publications: [{ publicId: PUBLIC_ID, sessionId: "s1", service: "claude-code", publishedAt: "2026-11-22T12:00:00Z", pageUrl: `https://codetelemetry.com/public/sessions/${PUBLIC_ID}` }] });
        }
        res.writeHead(404).end();
      });
    });
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo;
      resolve({ base: `http://127.0.0.1:${port}`, seen, close: () => new Promise((r) => srv.close(() => r())) });
    });
  });
}

test("public session tools need no key and never send one", async () => {
  const m = await startMock();
  const ctx: ToolContext = { session: new OnboardingSession(), endpointsOverride: { apiBase: m.base } };
  ctx.session.setKey(KEY, "pasted");
  try {
    const list: any = await callTool("list_public_sessions", {}, ctx);
    assert.equal(list.ok, true);
    assert.equal(list.sessions[0].id, "s-4f9c");
    const detail: any = await callTool("get_public_session", { id: PUBLIC_ID }, ctx);
    assert.equal(detail.kind, "published");
    const events: any = await callTool("read_public_session_events", { id: "s-4f9c", limit: 1 }, ctx);
    assert.equal(events.events.length, 1);
    assert.deepEqual(JSON.parse(m.seen.at(-1)!.body), { limit: 1 }, "the id goes in the path, not the body");
    const missing: any = await callTool("get_public_session", { id: "nope" }, ctx);
    assert.equal(missing.ok, false);
    assert.equal(missing.error, "not_found");
    const bad: any = await callTool("get_public_session", { id: "../../api/agent/cost" }, ctx);
    assert.equal(bad.error, "bad_input");
    assert.ok(m.seen.every((request) => request.auth === ""), "no Authorization header on a public read");
  } finally { await m.close(); }
});

test("publish_session needs a key and an explicit acknowledgement", async () => {
  const m = await startMock();
  const ctx: ToolContext = { session: new OnboardingSession(), endpointsOverride: { apiBase: m.base } };
  try {
    assert.equal((await callTool("publish_session", { sessionId: "s1", acknowledgePublic: true }, ctx) as any).error, "no_key");
    ctx.session.setKey(KEY, "pasted");
    const refused: any = await callTool("publish_session", { sessionId: "s1", acknowledgePublic: false }, ctx);
    assert.equal(refused.ok, false);
    assert.equal(m.seen.length, 0, "nothing is sent without the acknowledgement");
    const ok: any = await callTool("publish_session", { sessionId: "s1", acknowledgePublic: true }, ctx);
    assert.equal(ok.publicId, PUBLIC_ID);
    assert.deepEqual(JSON.parse(m.seen.at(-1)!.body), { sessionId: "s1", acknowledgePublic: true });
    const before = m.seen.length;
    for (const grader of ["", "unknown", null]) {
      assert.equal((await callTool("publish_session", { sessionId: "s1", grader, acknowledgePublic: true }, ctx)).error, "bad_input");
    }
    assert.equal(m.seen.length, before);
    for (const grader of ["default", "g-0123456789ab"]) {
      const args = { sessionId: "s1", service: "claude-code", grader, acknowledgePublic: true };
      assert.equal((await callTool("publish_session", args, ctx)).ok, true);
      assert.deepEqual(JSON.parse(m.seen.at(-1)!.body), args);
    }
    assert.equal((await callTool("list_published_sessions", {}, ctx) as any).publications.length, 1);
    assert.equal((await callTool("unpublish_session", { publicId: PUBLIC_ID }, ctx) as any).unpublished, true);
    assert.ok(!JSON.stringify(ok).includes(KEY), "the key never enters a result");
  } finally { await m.close(); }
});

test("connect public-sessions reads without credentials and prints terminal-safe text", async () => {
  const m = await startMock();
  const lines: string[] = [];
  const out = (line: string) => { lines.push(line); };
  try {
    assert.equal(await runPublicSessionsCommand(["list"], { "api-base": m.base }, out), 0);
    assert.match(lines.join("\n"), /s-4f9c  Refactor Artifact Cache/);
    lines.length = 0;
    assert.equal(await runPublicSessionsCommand(["events", "s-4f9c"], { "api-base": m.base, limit: "1", kinds: "prompt" }, out), 0);
    assert.deepEqual(JSON.parse(m.seen.at(-1)!.body), { limit: 1, kinds: ["prompt"] });
    assert.ok(!lines.join("\n").includes("\u001b"), "control characters are stripped");
    assert.match(lines.join("\n"), /More: --position 1/);
    lines.length = 0;
    assert.equal(await runPublicSessionsCommand(["show", PUBLIC_ID], { "api-base": m.base, json: true }, out), 0);
    assert.equal(JSON.parse(lines.join("\n")).kind, "published");
    lines.length = 0;
    assert.equal(await runPublicSessionsCommand(["show", "nope"], { "api-base": m.base }, out), 1);
    assert.match(lines[0], /No public session/);
    await assert.rejects(runPublicSessionsCommand(["events", "s-4f9c"], { "api-base": m.base, key: KEY }, out), /Unknown public-sessions option --key/);
    await assert.rejects(runPublicSessionsCommand(["events", "s-4f9c"], { "api-base": m.base, limit: "-1" }, out), /non-negative integer/);
    await assert.rejects(runPublicSessionsCommand(["show"], { "api-base": m.base }, out), /show <id>/);
    assert.ok(m.seen.every((request) => request.auth === ""));
  } finally { await m.close(); }
});

test("connect public-sessions publishes only with the acknowledgement and a key from the environment", async () => {
  const m = await startMock();
  const lines: string[] = [];
  const out = (line: string) => { lines.push(line); };
  const env = { CODETELEMETRY_INGEST_KEY: KEY };
  const run = (args: string[], flags: Record<string, string | boolean>, withEnv: Record<string, string | undefined> = env) =>
    runPublicSessionsCommand(args, { "api-base": m.base, ...flags }, out, undefined, withEnv);
  try {
    assert.equal(await run(["publish", "s1"], {}), 1);
    assert.match(lines[0], /Nothing was published/);
    assert.equal(m.seen.length, 0, "nothing is sent without the acknowledgement");
    lines.length = 0;
    assert.equal(await run(["publish", "s1"], { "acknowledge-public": true }, {}), 1);
    assert.match(lines[0], /Set CODETELEMETRY_INGEST_KEY/);
    assert.equal(m.seen.length, 0, "nothing is sent without a key");
    lines.length = 0;
    assert.equal(await run(["publish", "s1"], { "acknowledge-public": true, service: "claude-code" }), 0);
    assert.deepEqual(JSON.parse(m.seen.at(-1)!.body), { sessionId: "s1", service: "claude-code", acknowledgePublic: true });
    assert.equal(m.seen.at(-1)!.auth, `Bearer ${KEY}`);
    assert.match(lines[0], new RegExp(`^Public: https://codetelemetry.com/public/sessions/${PUBLIC_ID}$`));
    assert.match(lines.join("\n"), /pull request: example\/repo#3 · gate success/);
    lines.length = 0;
    assert.equal(await run(["mine"], {}), 0);
    assert.match(lines.join("\n"), /s1 · claude-code/);
    assert.match(lines.at(-1)!, /^1 public session\.$/);
    lines.length = 0;
    assert.equal(await run(["unpublish", PUBLIC_ID], {}), 0);
    assert.match(lines[0], /No longer public/);
    lines.length = 0;
    assert.equal(await run(["mine"], {}, { CODETELEMETRY_INGEST_KEY: "cot_" + "revokedrevokedrevokedrevoked01" }), 1);
    assert.match(lines[0], /invalid or revoked/);
    await assert.rejects(run(["unpublish", "s1"], {}), /unpublish <pub_/);
    await assert.rejects(run(["publish", "s1"], { key: KEY }), /Unknown public-sessions publish option --key/);
    await assert.rejects(run(["mine"], { "acknowledge-public": true }), /Unknown public-sessions mine option/);
    assert.ok(!lines.join("\n").includes(KEY), "the key is never printed");
  } finally { await m.close(); }
});
