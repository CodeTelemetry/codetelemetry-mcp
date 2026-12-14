import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { seedGraderConfig } from "../src/client/graderSeed.ts";
import { callTool, TOOLS, type ToolContext } from "../src/tools.ts";
import { OnboardingSession } from "../src/session.ts";

function fixture(t: { after(fn: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ct-grader-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, write(file: string, text: string) { const dest = path.join(root, file); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, text); } };
}

test("seed discovers instructions, scoped skills, nested scripts, targets and language conventions without executing files", (t) => {
  const f = fixture(t);
  f.write("AGENTS.md", "Run unit tests and lint. Follow the security-review skill.");
  f.write("packages/service/agents.md", "Service-specific instruction.");
  f.write(".claude/skills/security-review/SKILL.md", "Check for unsafe queries.");
  f.write(".agents/skills/review/SKILL.md", "Review changes.");
  f.write(".codex/skills/test/SKILL.md", "Test changes.");
  f.write("package.json", JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: {
    test: "node tests.js", lint: "eslint .", build: "tsc", deploy: "touch SHOULD_NOT_EXIST",
    "test:watch": "vitest --watch", "lint:fix": "eslint --fix .", format: "prettier --write .", "format:check": "prettier --check .",
  } }));
  f.write("packages/service/package.json", '{"scripts":{"test":"vitest run"}}');
  f.write("Makefile", "test lint: setup\n\t$(shell touch SHOULD_NOT_EXIST)\n.PHONY: test lint\nrelease: test\n");
  f.write("justfile", "check:\n    echo check\n");
  f.write("py/pyproject.toml", '[project]\ndependencies = ["pytest>=8"]\n[tool.ruff.lint]\n');
  f.write("rust/Cargo.toml", '[package]\nname = "example"');
  f.write("go/go.mod", "module example.com/example\n");
  f.write("java/pom.xml", "<project/>");
  f.write("gradle/build.gradle.kts", "plugins {}");
  f.write("gradle/gradlew", "#!/bin/sh\ntouch SHOULD_NOT_EXIST\n");
  f.write("php/composer.json", '{"scripts":{"test":"phpunit"}}');
  f.write("dotnet/App.csproj", "<Project/>");
  f.write("ruby/Rakefile", "task :test do\nend\n");
  f.write("elixir/mix.exs", "defmodule Example.MixProject do\nend");
  f.write("swift/Package.swift", "import PackageDescription");
  f.write("c/CMakeLists.txt", "enable_testing()");
  f.write("node_modules/hidden/AGENTS.md", "hidden instruction");
  f.write(".git/AGENTS.md", "hidden git instruction");
  f.write(".claude/settings.json", '{"secrets":"never read"}');
  const result = seedGraderConfig({ root: f.root, features: "Tests and lint", repositoryId: "example/repo" });
  assert.equal(result.features, "Tests and lint");
  assert.equal(result.sources.length, 5);
  const commands = [...result.candidates, ...["swift", "rust", "c", "elixir", "dotnet", "java", "gradle", "php", "ruby", "py", "go"].flatMap((directory) => seedGraderConfig({ root: path.join(f.root, directory), features: "Tests and lint" }).candidates)].map((c) => c.command);
  for (const command of ["pnpm run test", "pnpm run lint", "pnpm run format:check", "npm run test", "make test", "make lint", "just check", "python -m pytest", "ruff check .", "go test ./...", "cargo test", "mvn test", "./gradlew test", "composer run test", "dotnet test App.csproj", "rake test", "mix test", "swift test", "ctest --test-dir build"]) assert.ok(commands.includes(command), `Missing ${command}`);
  assert.ok(!commands.some((command) => /deploy|release|watch|fix|run format$/.test(command)));
  assert.ok(result.candidates.every((candidate) => candidate.check.repositoryId === "example/repo"));
  const go = result.candidates.find((c) => c.command === "go test ./...")!;
  assert.equal(go.inferred, true);
  assert.equal(go.check.name, "Unit tests · go test ./...");
  assert.match(go.check.description!, /one successful run/);
  assert.match(go.check.description!, /Inferred from go\/go.mod/);
  assert.deepEqual((go.check.matcherRule.include as any).all.slice(-2), [
    { field: "operation", operator: "equals", value: "test" },
    { field: "normalizedArguments", operator: "contains", value: ["<path>"] },
  ]);
  assert.equal(fs.existsSync(path.join(f.root, "SHOULD_NOT_EXIST")), false);
  assert.ok(result.candidates.length > 10);
});

test("seeds omit checkout paths and do not grant duplicate package credit", (t) => {
  const f = fixture(t);
  f.write("Makefile", "build:\n\tmake check\n");
  for (const pkg of ["alpha", "beta"]) {
    f.write(pkg + "/package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
  }
  const seed = seedGraderConfig({ root: f.root, repositoryId: "demo", features: "Test and build" });
  assert.equal(seed.candidates.length, 3);
  assert(!JSON.stringify(seed.candidates).includes(f.root));
  assert(!JSON.stringify(seed.candidates).includes("workingDirectory"));
  const scripts = seed.candidates.filter(c => c.command === "npm run test");
  assert.equal(scripts.length, 2);
  assert(scripts.every(c => !c.check.enabled && c.check.repositoryId === "demo"));
  assert(seed.warnings.some(w => w.includes("npm run test")));
  const build = seed.candidates.find(c => c.command === "make build")!;
  assert.equal(build.check.enabled, true);
  assert.match(JSON.stringify(build.check.matcherRule.include), /operation/);
});

test("check changes can omit focus and use executed-test evidence", async () => {
  const session = new OnboardingSession();
  session.setKey("cot_" + "gradertestsynthetic0000000001", "pasted");
  const sent: unknown[] = [];
  const ctx: ToolContext = { session, endpointsOverride: { apiBase: "https://example.test" }, fetchImpl: async (url, init) => {
    assert.equal(String(url), "https://example.test/api/agent/grader/configure");
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, config: { warnings: [{ code: "client_recorded_field" }] } });
  } };
  const expectedRevision = "a".repeat(64);
  const upsert = { expectedRevision, upsertChecks: [{ id: "unit", name: "Unit tests", category: "unit_test",
    weight: 1, enabled: true, satisfactionMode: "successful", aggregationMode: "once", minimumOccurrences: 1,
    evidenceRequirement: "tests_executed", matcherRule: { include: { field: "operation", operator: "equals", value: "test" } } }] };
  const remove = { expectedRevision, removeCheckIds: ["unit"] };
  for (const args of [upsert, remove, { ...remove, features: "new focus" }]) {
    const result = await callTool("update_grader_config", args, ctx);
    assert.equal(result.ok, true);
    assert.deepEqual((result.config as any).warnings, [{ code: "client_recorded_field" }]);
    assert.deepEqual(sent.at(-1), args);
  }
  for (const features of ["", "   ", null, 1, "a".repeat(4001)]) {
    assert.equal((await callTool("update_grader_config", { ...remove, features }, ctx)).error, "bad_input");
  }
  assert.equal(sent.length, 3);
});

test("command preview validates input, requires a key and sends only the command", async () => {
  const session = new OnboardingSession();
  const commands = [{ executable: "task", operation: "build", packageScript: null, countsAsRun: true }];
  let calls = 0;
  const ctx: ToolContext = { session, endpointsOverride: { apiBase: "https://example.test" }, fetchImpl: async (url, init) => {
    calls++;
    assert.equal(String(url), "https://example.test/api/agent/grader/interpret");
    assert.deepEqual(JSON.parse(String(init?.body)), { command: "task build" });
    return Response.json({ ok: true, config: { commands } });
  } };
  const name = "interpret_grader_command";
  assert.equal((await callTool(name, { command: "task build" }, ctx)).error, "no_key");
  session.setKey("cot_" + "graderpreviewsynthetic00000001", "pasted");
  for (const args of [{}, {command: " "}, {command: "x".repeat(1001)}, {command: "test", grader: "default"}]) {
    assert.equal((await callTool(name, args, ctx)).error, "bad_input");
  }
  assert.deepEqual((await callTool(name, { command: "task build" }, ctx)).commands, commands);
  assert.equal(calls, 1);
});

test("seed bounds malformed/oversized sources, skips links and never scans global skills implicitly", (t) => {
  const f = fixture(t);
  f.write("AGENTS.md", "A".repeat(10_000));
  f.write("package.json", "bad json");
  f.write("large/Makefile", "x".repeat(70_000));
  f.write("external/SKILL.md", "External skill contents");
  fs.symlinkSync(path.join(f.root, "external"), path.join(f.root, "linked"), "dir");
  fs.symlinkSync(path.join(f.root, "external/SKILL.md"), path.join(f.root, "external/AGENTS.md"));
  const result = seedGraderConfig({ root: f.root, features: "Review" });
  assert.equal(result.truncated, true);
  assert.equal(result.sources[0]?.text.length, 3000);
  assert.ok(result.warnings.some((w) => w.includes("Invalid JSON")));
  assert.ok(result.warnings.some((w) => w.includes("oversized")));
  assert.ok(result.sources.every((s) => !s.path.startsWith("linked/")));
  assert.throws(() => seedGraderConfig({ root: f.root, features: "Review", skillPaths: ["linked/SKILL.md"] }), /symbolic links/);
  assert.throws(() => seedGraderConfig({ root: f.root, features: "Review", skillPaths: ["package.json"] }), /SKILL.md/);
});

test("seed candidate ids are stable, external skills explicit, and candidate limits report truncation", (t) => {
  const f = fixture(t);
  const external = fixture(t);
  f.write("package.json", JSON.stringify({ scripts: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`test:${i}`, "node test.js"])) }));
  external.write("SKILL.md", "Selected user skill");
  const a = seedGraderConfig({ root: f.root, features: "Tests" });
  const b = seedGraderConfig({ root: f.root, features: "Tests", skillPaths: [path.join(external.root, "SKILL.md")] });
  assert.ok(a.candidates.length > 0 && a.candidates.length <= 30);
  assert.equal(a.truncated, true);
  assert.equal(a.sources.length, 0);
  assert.equal(b.sources[0]?.text, "Selected user skill");
  assert.deepEqual(a.candidates.slice(0, b.candidates.length).map((c) => c.check.id), b.candidates.map((c) => c.check.id));
});

test("Grader tools read/write only selected checks and retain typed failures and secrets", async (t) => {
  const f = fixture(t);
  f.write("package.json", '{"scripts":{"test":"node --test"}}');
  const session = new OnboardingSession();
  let requests: Array<{ url: string; auth: string | null; body: any }> = [];
  let reply: { status: number; body: unknown } = { status: 200, body: { ok: true, config: { revision: "a".repeat(64), draft: { checks: [] } } } };
  const ctx: ToolContext = { session, endpointsOverride: { apiBase: "https://example.test" }, fetchImpl: async (url, init) => {
    requests.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  } };
  const seed = await callTool("seed_grader_config", { repositoryPath: f.root, features: "Tests" }, ctx);
  assert.equal(seed.ok, true, "local seeding needs no key");
  assert.equal(requests.length, 0);
  assert.equal((await callTool("get_grader_config", {}, ctx)).error, "no_key");
  const key = "cot_" + "graderconfigtest00000000000001";
  session.setKey(key, "pasted");
  const read = await callTool("get_grader_config", { offset: 2, limit: 3 }, ctx);
  assert.equal(read.ok, true);
  assert.equal(requests[0]!.url, "https://example.test/api/agent/grader");
  assert.equal(requests[0]!.auth, `Bearer ${key}`);
  assert.deepEqual(requests[0]!.body, { offset: 2, limit: 3 });
  assert.equal(read.settingsUrl, "https://example.test/app/validation");
  const change = { expectedRevision: "a".repeat(64), features: "Only unit tests", upsertChecks: [(seed.seed as any).candidates[0].check] };
  const saved = await callTool("update_grader_config", change, ctx);
  assert.equal(saved.ok, true);
  assert.equal(requests[1]!.url, "https://example.test/api/agent/grader/configure");
  assert.deepEqual(requests[1]!.body, change);
  assert.ok(!JSON.stringify(saved).includes(key));
  // A linked check as get_grader_config returns it saves with its linkage.
  const step = (name: string) => ({ name, matcherRule: { include: { field: "executable", operator: "equals", value: "signadot" } }, requireSuccess: true });
  const linked = { id: "vendor.signadot-validation", name: "Signadot validation completed", category: "environment_validation", weight: 20,
    satisfactionMode: "composite", minimumOccurrences: 1, aggregationMode: "once", enabled: true, linkage: "signadot",
    components: [step("Sandbox ready"), step("Request or test targeted it"), step("Validation succeeded")] };
  const linkedChange = { ...change, upsertChecks: [linked] };
  assert.equal((await callTool("update_grader_config", linkedChange, ctx)).ok, true);
  assert.deepEqual(requests[2]!.body, linkedChange);
  const requiredLinked = { ...linkedChange, upsertChecks: [{ ...linked, beforePush: true }] };
  assert.equal((await callTool("update_grader_config", requiredLinked, ctx)).ok, true);
  assert.deepEqual(requests[3]!.body, requiredLinked);
  // A task-scoped check (ELL-607) passes its issue scope through unchanged.
  const task = { ...change, upsertChecks: [{ ...change.upsertChecks[0], issues: ["example-org/parceldesk#1", "example-org/parceldesk#2"] }] };
  assert.equal((await callTool("update_grader_config", task, ctx)).ok, true);
  assert.deepEqual(requests[4]!.body, task);
  for (const [status, body, expected] of [
    [409, { error: "conflict", message: "changed draft" }, "conflict"],
    [401, {}, "unauthenticated"], [429, {}, "rate_limited"], [404, {}, "not_supported"],
    [503, { error: "not_configured" }, "not_configured"], [200, {}, "grader_failed"],
  ] as const) {
    reply = { status, body };
    assert.equal((await callTool("update_grader_config", change, ctx)).error, expected);
  }
  const count = requests.length;
  for (const [name, args] of [
    ["seed_grader_config", { features: "" }], ["seed_grader_config", { features: "Tests", skillPaths: [5] }],
    ["get_grader_config", { tenantId: "other" }], ["get_grader_config", { offset: -1 }], ["get_grader_config", { limit: 20 }],
    ["update_grader_config", { ...change, expectedRevision: "bad" }],
    ["update_grader_config", { ...change, upsertChecks: [] }],
    ["update_grader_config", { ...change, upsertChecks: [null] }],
    ["update_grader_config", { ...change, upsertChecks: [{}] }],
    ["update_grader_config", { ...change, upsertChecks: [change.upsertChecks[0], change.upsertChecks[0]] }],
    ["update_grader_config", { ...change, upsertChecks: [{ ...change.upsertChecks[0], weight: -1 }] }],
    ["update_grader_config", { ...change, upsertChecks: [{ ...linked, linkage: "other" }] }],
    ["update_grader_config", { ...change, upsertChecks: [{ ...linked, components: linked.components.slice(0, 2) }] }],
    ["update_grader_config", { ...change, upsertChecks: [{ ...change.upsertChecks[0], linkage: "signadot" }] }],
    ["update_grader_config", { ...change, upsertChecks: [{ ...linked, satisfactionMode: "successful", matcherRule: linked.components[0]!.matcherRule }] }],
    ["update_grader_config", { ...change, upsertChecks: [{ ...change.upsertChecks[0], matcherRule: { include: { field: "unknown", operator: "equals", value: "test" } } }] }],
    ["update_grader_config", { ...change, upsertChecks: [{ ...change.upsertChecks[0], issues: [] }] }],
    ["update_grader_config", { ...change, upsertChecks: [{ ...change.upsertChecks[0], issues: ["Example-Org/ParcelDesk#1"] }] }],
    ["update_grader_config", { ...change, upsertChecks: [{ ...change.upsertChecks[0], issues: ["example-org/parceldesk#1", "example-org/parceldesk#1"] }] }],
    ["update_grader_config", { ...change, upsertChecks: [{ ...change.upsertChecks[0], issues: ["parceldesk#1"] }] }],
    ["update_grader_config", { ...change, publish: true }],
    ["update_grader_config", { ...change, removeCheckIds: [3] }],
  ] as const) assert.equal((await callTool(name, args, ctx)).error, "bad_input");
  assert.equal(requests.length, count, "invalid requests never reach the backend");
  ctx.fetchImpl = async () => new Response("x".repeat(70 * 1024), { status: 200 });
  assert.equal((await callTool("update_grader_config", change, ctx)).error, "save_uncertain", "oversized responses require readback");
  let attempts = 0;
  ctx.fetchImpl = async () => { attempts++; throw new Error("connection lost"); };
  const uncertain = await callTool("update_grader_config", change, ctx);
  assert.equal(uncertain.error, "save_uncertain");
  assert.match(String(uncertain.message), /Read the current draft before retrying/);
  assert.equal(attempts, 1, "uncertain writes are never retried automatically");
});


test("home and filesystem roots are not implicit project discovery scopes", () => {
  for (const root of [os.homedir(), path.parse(os.homedir()).root]) {
    assert.throws(() => seedGraderConfig({ root, features: "Tests" }), /Choose a project directory/);
  }
});

test("IaC artifacts detect repository context, preserve literal inputs, and never call the service", async (t) => {
  const f = fixture(t);
  f.write("infra/main.tf", "# existing Terraform");
  f.write("package.json", '{"scripts":{"test":"node --test"}}');
  const checks = seedGraderConfig({ root: f.root, features: "Tests" }).candidates.map(c => c.check);
  checks[0]!.description = 'Literal ${file("/etc/passwd")} and %{if true}, $${already} and $5';
  let requests = 0;
  const ctx: ToolContext = { session: new OnboardingSession(), fetchImpl: async () => { requests++; throw new Error("unexpected request"); } };
  const args = { repositoryPath: f.root, features: 'Tests ${literal}', checks };
  const result: any = await callTool("write_grader_config_artifact", args, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.artifact.format, "terraform");
  assert.equal(path.basename(result.artifact.path), "codetelemetry-grader.tf");
  const hcl = fs.readFileSync(result.artifact.path, "utf8");
  assert.match(hcl, /checks_json = jsonencode\(\[/);
  assert.match(hcl, /codetelemetry_grader_requested_features = "Tests \$\$\{literal\}"/);
  assert.match(hcl, /\$\$\{file/);
  assert.match(hcl, /%%\{if/);
  const previous = fs.readFileSync(result.artifact.path, "utf8");
  assert.equal((await callTool("write_grader_config_artifact", args, ctx)).error, "artifact_exists");
  assert.equal(fs.readFileSync(result.artifact.path, "utf8"), previous);
  assert.equal(requests, 0);
  assert.equal(fs.statSync(result.artifact.path).mode & 0o777, 0o600);

  const p = fixture(t);
  p.write("Pulumi.yaml", "runtime: python\nname: example\n");
  const pulumi: any = await callTool("write_grader_config_artifact", { ...args, repositoryPath: p.root }, ctx);
  assert.equal(pulumi.artifact.format, "pulumi");
  const program = fs.readFileSync(pulumi.artifact.path, "utf8");
  assert.match(program, /^runtime: yaml$/m);
  assert.match(program, /type: codetelemetry:index\/graderConfig:GraderConfig/);
  assert.match(program, /parameters: \["\.\/bin\/terraform-provider-codetelemetry"\]/);
  const flow = program.split("        fn::secret:\n          fn::toJSON:\n")[1]!;
  assert.deepEqual(JSON.parse(flow.replaceAll("$$", "$")), checks);

});

test("IaC artifacts require unambiguous context and refuse unsafe destinations and invalid checks", async (t) => {
  const f = fixture(t);
  f.write("package.json", '{"scripts":{"test":"node --test"}}');
  const checks = seedGraderConfig({ root: f.root, features: "Tests" }).candidates.map(c => c.check);
  const ctx = { session: new OnboardingSession() };
  const args = { repositoryPath: f.root, features: "Tests", checks };
  assert.equal((await callTool("write_grader_config_artifact", args, ctx)).error, "artifact_failed");
  f.write("main.tf", "# Terraform"); f.write("Pulumi.yaml", "runtime: nodejs");
  assert.equal((await callTool("write_grader_config_artifact", args, ctx)).error, "artifact_failed");
  for (const bad of [{ checks: [null] }, { checks: [checks[0], checks[0]] }, { format: "shell" }, { features: "" }, { outputPath: "/tmp/out.tf" }]) {
    assert.equal((await callTool("write_grader_config_artifact", { ...args, ...bad }, ctx)).error, "bad_input");
  }
  fs.symlinkSync(path.join(f.root, "package.json"), path.join(f.root, "codetelemetry-grader.tf.json"));
  assert.equal((await callTool("write_grader_config_artifact", { ...args, format: "terraform" }, ctx)).error, "artifact_exists");
  assert.match(fs.readFileSync(path.join(f.root, "package.json"), "utf8"), /scripts/);
  const credential = await callTool("write_grader_config_artifact", { ...args, format: "pulumi", features: "cot_" + "01234567890123456789" }, ctx);
  assert.equal(credential.error, "artifact_failed");
  assert.equal(fs.existsSync(path.join(f.root, "codetelemetry-grader.pulumi.yaml")), false);
});

test("publication completes setup without UI, validates exact revisions, and never retries uncertain writes", async () => {
  const session = new OnboardingSession();
  const requests: Array<{ url: string; body: unknown }> = [];
  const publication = { published: true, policyId: "default", publishedVersion: 4, publishedAt: "2026-11-02T12:00:00.000Z", revision: "b".repeat(64), draftVersion: 5, totalChecks: 8 };
  let reply: { status: number; body: unknown } = { status: 200, body: { ok: true, config: publication } };
  const ctx: ToolContext = { session, endpointsOverride: { apiBase: "https://example.test" }, fetchImpl: async (url, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${key}`);
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  } };
  assert.equal((await callTool("publish_grader_config", { expectedRevision: "a".repeat(64) }, ctx)).error, "no_key");
  const key = "cot_" + "publishgrader00000000000001";
  session.setKey(key, "pasted");
  const args = { expectedRevision: "a".repeat(64) };
  const result = await callTool("publish_grader_config", args, ctx);
  assert.equal(result.ok, true);
  assert.deepEqual(result.config, publication);
  assert.deepEqual(requests, [{ url: "https://example.test/api/agent/grader/publish", body: args }]);
  assert.match(String(result.note), /Future evaluations/);
  assert.ok(!JSON.stringify(result).includes(key));
  for (const invalid of [{}, { expectedRevision: "bad" }, { ...args, publish: true }, { ...args, tenantId: "other" }]) {
    assert.equal((await callTool("publish_grader_config", invalid, ctx)).error, "bad_input");
  }
  assert.equal(requests.length, 1);
  for (const [status, body, error] of [
    [409, { error: "conflict", message: "changed draft" }, "conflict"],
    [401, {}, "unauthenticated"], [429, {}, "rate_limited"], [404, {}, "not_supported"],
    [500, {}, "publish_uncertain"], [200, {}, "publish_uncertain"],
    [200, { ok: true, config: {} }, "publish_uncertain"],
    [200, { ok: true, config: { ...publication, revision: args.expectedRevision } }, "publish_uncertain"],
  ] as const) {
    reply = { status, body };
    assert.equal((await callTool("publish_grader_config", args, ctx)).error, error);
  }
  let attempts = 0;
  ctx.fetchImpl = async () => { attempts++; throw new Error("lost response after commit"); };
  const uncertain = await callTool("publish_grader_config", args, ctx);
  assert.equal(uncertain.error, "publish_uncertain");
  assert.match(String(uncertain.message), /publishedVersion and revision/);
  assert.equal(attempts, 1);
  ctx.fetchImpl = async () => new Response("x".repeat(70 * 1024), { status: 200 });
  assert.equal((await callTool("publish_grader_config", args, ctx)).error, "publish_uncertain");
});


test("history Grader tools are thin bounded RPCs with IDs and no local environment", async () => {
  const session = new OnboardingSession(); session.setKey("cot_syntheticgraderhistory000001", "pasted");
  const requests: Array<{ url: string; body: unknown }> = [];
  const ctx: ToolContext = { session, endpointsOverride: { apiBase: "https://example.test" }, fetchImpl: async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ ok: true, config: { runId: "12345678-1234-1234-1234-123456789abc", status: "queued" } }));
  } };
  const runId = "12345678-1234-1234-1234-123456789abc", candidateIds = ["history.synthetic"], expectedRevision = "a".repeat(64);
  const operations = [
    ["discover_grader_checks", "discover", { repository: "example/repo", features: "Common tests", days: 30 }],
    ["backtest_grader_checks", "backtest", { discoveryId: runId, candidateIds }],
    ["get_grader_run", "runs", { runId, cursor: "5" }],
    ["save_grader_draft", "save-draft", { backtestId: runId, candidateIds, expectedRevision }],
  ] as const;
  for (const [name, route, args] of operations) {
    assert.equal((await callTool(name, args, ctx)).ok, true);
    assert.deepEqual(requests[requests.length - 1], { url: `https://example.test/api/agent/grader/${route}`, body: args });
    assert.equal((await callTool(name, { ...args, repositoryPath: "/must-not-be-read" }, ctx)).error, "bad_input");
  }
  assert.equal((await callTool("discover_grader_checks", { repository: "repo", features: "Tests", days: "30" }, ctx)).error, "bad_input");
  assert.equal((await callTool("backtest_grader_checks", { discoveryId: runId, candidateIds: ["same", "same"] }, ctx)).error, "bad_input");
  let calls = 0; ctx.fetchImpl = async () => { calls++; throw new Error("connection lost"); };
  assert.equal((await callTool("save_grader_draft", operations[3][2], ctx)).error, "save_uncertain"); assert.equal(calls, 1);
});


test("history Grader inputs match the shared public wire contract", () => {
  const contracts = JSON.parse(fs.readFileSync(new URL("./fixtures/grader-run-inputs.json", import.meta.url), "utf8"));
  for (const [name, schema] of Object.entries(contracts)) assert.deepEqual(TOOLS.find(t => t.name === name)?.inputSchema, schema);
});

test("a call names one of the workspace's Graders by ID, and no ID is the default Grader", async () => {
  const session = new OnboardingSession(); session.setKey("cot_syntheticnamedgrader0000001", "pasted");
  const requests: Array<{ url: string; body: any }> = [];
  const grader = "g-0123456789ab", revision = "a".repeat(64), runId = "12345678-1234-1234-1234-123456789abc";
  const graders = [{ name: "Default", default: true }, { grader, name: "Release branch", default: false }];
  const publication = { published: true, grader, policyId: grader, publishedVersion: 2, publishedAt: "2026-12-05T12:00:00.000Z", revision: "b".repeat(64), draftVersion: 3, totalChecks: 1 };
  const ctx: ToolContext = { session, endpointsOverride: { apiBase: "https://example.test" }, fetchImpl: async (url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push({ url: String(url), body });
    const config = String(url).endsWith("/publish") ? publication : { ...(body.grader ? { grader: body.grader } : {}), graders, revision, runId, status: "completed" };
    return new Response(JSON.stringify({ ok: true, config }));
  } };
  const last = () => requests[requests.length - 1]!;

  // The draft tools: the ID travels in the request, and the review link opens that Grader.
  const read = await callTool("get_grader_config", { grader }, ctx);
  assert.equal(read.ok, true);
  assert.deepEqual(last(), { url: "https://example.test/api/agent/grader", body: { grader } });
  assert.equal(read.settingsUrl, `https://example.test/app/validation?grader=${grader}`);
  assert.deepEqual((read.config as any).graders, graders);
  assert.equal((await callTool("get_grader_config", {}, ctx)).settingsUrl, "https://example.test/app/validation");
  assert.deepEqual(last().body, {}, "no ID is sent for the default Grader");
  const change = { expectedRevision: revision, features: "Release checks", removeCheckIds: ["unit-tests"], grader };
  const saved = await callTool("update_grader_config", change, ctx);
  assert.equal(saved.ok, true); assert.deepEqual(last(), { url: "https://example.test/api/agent/grader/configure", body: change });
  assert.equal(saved.settingsUrl, `https://example.test/app/validation?grader=${grader}`);
  const published = await callTool("publish_grader_config", { expectedRevision: revision, grader }, ctx);
  assert.equal(published.ok, true); assert.deepEqual(last(), { url: "https://example.test/api/agent/grader/publish", body: { expectedRevision: revision, grader } });
  assert.deepEqual(published.config, publication, "the publication says which Grader it published");

  // The history tools.
  for (const [name, route, args] of [
    ["backtest_grader_checks", "backtest", { repository: "example/repo", draftRevision: revision, checkIds: ["unit-tests"], grader }],
    ["get_grader_run", "runs", { runId, grader }],
    ["save_grader_draft", "save-draft", { backtestId: runId, candidateIds: ["history.synthetic"], expectedRevision: revision, grader }],
  ] as const) {
    assert.equal((await callTool(name, args, ctx)).ok, true);
    assert.deepEqual(last(), { url: `https://example.test/api/agent/grader/${route}`, body: args });
  }
  assert.equal((await callTool("discover_grader_checks", { repository: "example/repo", features: "Tests", grader }, ctx)).error, "bad_input", "discovery reads no Grader");

  // A name, the default's policy id, another shape or a non-string never reaches the service.
  const sent = requests.length;
  for (const bad of ["Release branch", "default", "g-0123456789AB", "g-0123456789abc", "", 7, null]) {
    for (const [name, args] of [
      ["get_grader_config", {}], ["update_grader_config", { expectedRevision: revision, features: "x", removeCheckIds: ["unit-tests"] }],
      ["publish_grader_config", { expectedRevision: revision }], ["get_grader_run", { runId }],
      ["backtest_grader_checks", { repository: "example/repo", draftRevision: revision, checkIds: ["unit-tests"] }],
      ["save_grader_draft", { backtestId: runId, candidateIds: ["history.synthetic"], expectedRevision: revision }],
    ] as const) assert.equal((await callTool(name, { ...args, grader: bad }, ctx)).error, "bad_input", `${name} refuses grader ${JSON.stringify(bad)}`);
  }
  assert.equal(requests.length, sent);
});

test("path and baseline checks round trip and stay intact in a local artifact", async t => {
  const root = fixture(t).root;
  const session = new OnboardingSession();
  session.setKey("cot_" + "gradertestsynthetic0000000001", "pasted");
  const baseline = { reason: "Existing fixture failure", baselineEvidence: "Reproduces on the default branch" };
  const check = { id: "client", checkVersion: 3, name: "Client tests", category: "unit_test", weight: 2,
    enabled: true, minimumOccurrences: 1, aggregationMode: "once", satisfactionMode: "successful",
    matcherRule: { include: { field: "operation", operator: "equals", value: "test" } },
    changedPaths: ["client/**/*.ts", "libs/ui/"], knownFailure: { ...baseline, failedTests: 1, passedTests: 10 } };
  const revision = "a".repeat(64);
  const sent: unknown[] = [];
  const ctx: ToolContext = { session, endpointsOverride: { apiBase: "https://example.test" }, fetchImpl: async (url, init) => {
    if (String(url).endsWith("/configure")) sent.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, config: { revision, draft: { checks: [check] }, capabilities: { changedPaths: true, knownFailure: true } } });
  } };
  const read = await callTool("get_grader_config", {}, ctx);
  const checks = (read.config as { draft: { checks: unknown[] } }).draft.checks;
  const update = (args: unknown[]) => callTool("update_grader_config", { expectedRevision: revision, upsertChecks: args }, ctx);
  assert.equal((await update(checks)).ok, true);
  assert.deepEqual(sent, [{ expectedRevision: revision, upsertChecks: [check] }]);
  assert.equal((await update([{ ...check, knownFailure: baseline }])).ok, true);
  const out: any = await callTool("write_grader_config_artifact", { repositoryPath: root, format: "terraform", features: "Client checks", checks }, ctx);
  assert.equal(out.ok, true);
  const hcl = fs.readFileSync(out.artifact.path, "utf8");
  for (const item of ["changedPaths", "knownFailure", "client/**/*.ts", baseline.baselineEvidence]) assert.ok(hcl.includes(item));
  for (const paths of [[], ["../src"], ["src//a"], ["src/a**"], ["/a"], ["a", "a"], ["**/**/**/**"],
    ["a/".repeat(16) + "b"], ["a".repeat(121)], Array.from({ length: 17 }, (_, i) => String(i))]) {
    assert.equal((await update([{ ...check, changedPaths: paths }])).error, "bad_input");
  }
  for (const bad of [{ checkVersion: 0 }, { checkVersion: 1.5 }, { checkVersion: 1000001 },
    { beforePush: true }, { satisfactionMode: "observed" }, { knownFailure: { ...baseline, reason: "  " } },
    { knownFailure: { ...baseline, failedTests: 2 } }, { knownFailure: { ...baseline, passedTests: 4 } },
    { knownFailure: { ...baseline, failedTests: -1 } }, { knownFailure: baseline, evidenceRequirement: "tests_executed" }]) {
    assert.equal((await update([{ ...check, ...bad }])).error, "bad_input");
  }
  assert.equal(sent.length, 2);
});
