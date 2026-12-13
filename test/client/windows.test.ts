import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ANTIGRAVITY_CLIENT } from "../../src/client/antigravity/client.ts";
import { collectorServiceManager, installCollectorRuntime, removeCollectorUnit, renderCollectorService, startCollectorService,
  stopCollectorService, writeCollectorUnit } from "../../src/client/collector/service.ts";
import { hookCommand, safeWindowsPath } from "../../src/client/collector/windows.ts";
import { cursorStatus, installCursor, uninstallCursor } from "../../src/client/cursor/command.ts";
import { CURSOR_SERVICE, cursorPreflight } from "../../src/client/cursor/preflight.ts";
import { DEVIN_CLIENT } from "../../src/client/devin/client.ts";
import { activityPreflight, activityStatus, installActivityClient, stopActivityClient } from "../../src/client/hooks/client.ts";
import { readKiroConfig, writeKiroConfig } from "../../src/client/kiro/config.ts";
import { enableKiroService, renderKiroService, uninstallKiroService } from "../../src/client/kiro/service.ts";

const native = { skip: process.platform !== "win32" };
const node = "C:\\Program Files\\nodejs\\node.exe";
const options = { key: "cot_synthetic_windows_test_0000000000", ingestEndpoint: "https://ingest.example.test",
  enrich: false, identity: false, checkFormat: false };
function fixture(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "CT~1 Windows "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const runtimeSource = path.join(home, "source");
  fs.mkdirSync(runtimeSource);
  fs.writeFileSync(path.join(runtimeSource, "bin.ts"), "export {};\n");
  const scripts: string[] = [];
  const execute = (cmd: string, args: string[]) => {
    assert.ok(path.win32.isAbsolute(cmd));
    assert.equal(path.win32.basename(cmd), "powershell.exe");
    assert.doesNotMatch(args.join(" "), /cot_synthetic|ExecutionPolicy|RunAs|EncodedCommand/i);
    scripts.push(args.at(-1)!);
    return "";
  };
  return { home, platform: "win32" as const, runtimeSource, execute, scripts, env: {}, now: () => 1_800_000_000_000 };
}

test("Windows definitions use a scoped interactive task, literal paths and guarded cleanup", t => {
  const host = fixture(t);
  assert.deepEqual(collectorServiceManager(host), { available: true, manager: "Task Scheduler" });
  assert.equal(collectorServiceManager({ ...host, execute() { throw Error("unavailable"); } }).available, false);
  const launcher = "C:\\Users\\Jane Doe\\collector.cjs";
  const body = renderCollectorService(CURSOR_SERVICE, "win32", { program: node, args: [launcher] });
  const file = writeCollectorUnit(CURSOR_SERVICE, host, body);
  assert.deepEqual(JSON.parse(body).words, [node, launcher]);
  assert.deepEqual(JSON.parse(renderKiroService("win32", node, "D:\\bin.js", "D:\\User Data\\kiro.json")).words,
    [node, "D:\\bin.js", "kiro", "collect", "--settings", "D:\\User Data\\kiro.json"]);
  startCollectorService(CURSOR_SERVICE, host);
  const start = host.scripts.at(-1)!;
  for (const expected of ["LogonType=3", "RunLevel=0", "Triggers.Create(9).UserId=$sid", "RestartInterval='PT1M'",
    "RegistrationInfo.Description -cne $marker", "RegisterTaskDefinition", "$registered.Run(", "if ($LASTEXITCODE -eq 0) { exit 0 }",
    "Start-Sleep -Seconds 60", launcher]) assert.ok(start.includes(expected));
  stopCollectorService(CURSOR_SERVICE, host);
  assert.match(host.scripts.at(-1)!, /Enabled=\$false[\s\S]*Stop\(0\)/);
  assert.doesNotMatch(host.scripts.at(-1)!, /DeleteTask/);
  assert.equal(removeCollectorUnit(CURSOR_SERVICE, host), true);
  assert.match(host.scripts.at(-1)!, /Unrecognized task[\s\S]*DeleteTask/);
  assert.ok(!fs.existsSync(file));
  fs.writeFileSync(file, "{}");
  assert.throws(() => removeCollectorUnit(CURSOR_SERVICE, host), /unrecognized/);
  assert.equal(fs.readFileSync(file, "utf8"), "{}");
});

test("Windows hooks reject shell expansion, relative paths, devices and shares", () => {
  assert.ok(safeWindowsPath("C:\\Users\\Ada Lovelace\\hook.cmd"));
  assert.ok(safeWindowsPath("C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\hook.cmd"));
  for (const bad of ["..\\x", "\\\\server\\dir", "\\\\?\\C:\\x", "C:/../x", "C:/bad./x", "C:\\x:y", "C:\\x&y",
    "C:\\%USER%\\hook", "C:\\a!b", "C:\\x\"y", "C:\\x\ny", "C:\\$(whoami)"]) assert.equal(safeWindowsPath(bad), false, bad);
  assert.throws(() => hookCommand("C:\\data%TEMP%\\hook.cmd"));
  for (const bad of ["x", "\\\\server\\x", "C:/%PATH%", "C:\\x\n", 'C:\\x"']) {
    assert.throws(() => renderKiroService("win32", node, bad, "C:\\config.json"));
  }
});

function runHook(command: string, data: unknown, output = "", powershell = false) {
  const child = powershell
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { input: JSON.stringify(data), timeout: 6000 })
    : spawnSync("cmd.exe", ["/d", "/s", "/c", '"' + command + '"'], { input: JSON.stringify(data), windowsVerbatimArguments: true, timeout: 6000 });
  assert.equal(child.status, 0, String(child.error ?? child.stderr));
  assert.equal(String(child.stderr), "");
  assert.equal(String(child.stdout).trim(), output);
}
function spool(stateDir: string) {
  const dir = path.join(stateDir, "spool");
  return fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name), "utf8")).join("");
}

test("native Cursor merges hooks once, answers reads on failure and keeps unrelated entries", native, async t => {
  const host = fixture(t);
  const plan = cursorPreflight({ host });
  const original = { version: 1, hooks: { stop: [{ command: "echo existing" }] } };
  fs.mkdirSync(path.dirname(plan.hooksFile));
  fs.writeFileSync(plan.hooksFile, JSON.stringify(original));
  for (let i = 0; i < 2; i++) await installCursor(cursorPreflight({ host }), options);
  assert.equal((await cursorStatus(plan.configPath, host))?.hooks, "installed");
  const hooks = JSON.parse(fs.readFileSync(plan.hooksFile, "utf8")).hooks;
  assert.equal(hooks.beforeSubmitPrompt.length, 1);
  runHook(hooks.beforeSubmitPrompt[0].command, { conversation_id: "test", hook_event_name: "beforeSubmitPrompt", prompt: "secret prompt" });
  assert.match(spool(plan.stateDir), /beforeSubmitPrompt/);
  assert.doesNotMatch(spool(plan.stateDir), /secret prompt/);
  fs.unlinkSync(path.join(plan.shareDir, "hook.cjs"));
  runHook(hooks.beforeReadFile[0].command, {}, '{"permission":"allow"}', true);
  assert.ok((await uninstallCursor(plan.configPath, { host, purge: true })).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(plan.hooksFile, "utf8")), original);
});

for (const client of [ANTIGRAVITY_CLIENT, DEVIN_CLIENT]) {
  test("native " + client.label + " installs into its user config, spools metadata and cleans up", native, async t => {
    const host = fixture(t);
    const plan = activityPreflight(client, { host });
    const devin = client === DEVIN_CLIENT;
    assert.equal(plan.hooksFile, devin ? path.join(host.home, "AppData", "Roaming", "devin", "config.json")
      : path.join(host.home, ".gemini", "config", "hooks.json"));
    const original = devin ? { version: 1, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo other" }] }] } } : { other: {} };
    fs.mkdirSync(path.dirname(plan.hooksFile), { recursive: true });
    fs.writeFileSync(plan.hooksFile, JSON.stringify(original));
    for (let i = 0; i < 2; i++) await installActivityClient(client, activityPreflight(client, { host }), options);
    assert.equal((await activityStatus(client, plan.configPath, host))?.hooks, "installed");
    const config = JSON.parse(fs.readFileSync(plan.hooksFile, "utf8"));
    if (devin) {
      assert.equal(config.hooks.UserPromptSubmit.length, 1);
      runHook(config.hooks.UserPromptSubmit[0].hooks[0].command, { hook_event_name: "UserPromptSubmit", prompt_id: "id",
        session_id: "test", prompt: "secret prompt" }, "", true);
      assert.match(spool(plan.stateDir), /UserPromptSubmit/);
    } else {
      const transcript = path.join(host.home, ".gemini", "antigravity-cli", "transcript_full.jsonl");
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, "\ufeff" + JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", step_index: 1,
        content: "<USER_REQUEST>\r\nsecret prompt\r\n</USER_REQUEST>" }) + "\r\n");
      runHook(config.codetelemetry.Stop[0].command, { hookEventName: "Stop", conversationId: "test", transcriptPath: transcript }, "{}");
      assert.match(spool(plan.stateDir), /"surface":"cli"/);
      assert.match(spool(plan.stateDir), /"prompt_length":13/);
    }
    assert.doesNotMatch(spool(plan.stateDir), /secret prompt/);
    assert.ok((await stopActivityClient(client, plan.configPath, { host, uninstall: true, purge: true })).ok);
    assert.deepEqual(JSON.parse(fs.readFileSync(plan.hooksFile, "utf8")), original);
  });
}

test("native hooks-only needs no scheduler and its launcher reads only configured proxy settings", native, async t => {
  const host = fixture(t);
  const env = { HTTPS_PROXY: "https://proxy.invalid:8080", NO_PROXY: "localhost" };
  const disabled = { ...host, env, execute() { throw Error("unavailable"); } };
  assert.throws(() => cursorPreflight({ host: disabled }), /Task Scheduler did not answer/);
  const plan = activityPreflight(DEVIN_CLIENT, { host: disabled, hooksOnly: true, hooksManual: true });
  fs.writeFileSync(path.join(host.runtimeSource, "bin.ts"), `
    console.log(JSON.stringify([process.argv.slice(2), process.env.HTTPS_PROXY, process.env.NO_PROXY, process.env.HTTP_PROXY]));
  `);
  const result = await installActivityClient(DEVIN_CLIENT, plan, options);
  assert.equal(result.service, "not_installed");
  assert.equal(fs.existsSync(plan.hooksFile), false);
  assert.equal(fs.existsSync(plan.unitPath), false);
  const launcher = path.join(plan.shareDir, "collector.cjs");
  assert.match(result.advice.join(" "), /node ".*collector\.cjs"/);
  assert.doesNotMatch(fs.readFileSync(launcher, "utf8"), /proxy\.invalid|cot_synthetic/);
  const run = spawnSync(process.execPath, [launcher], { encoding: "utf8", timeout: 8000,
    env: { ...process.env, HTTP_PROXY: "http://ignored.invalid", NO_PROXY: "ignored" } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [["devin", "collect", "--settings", plan.configPath], env.HTTPS_PROXY, "localhost", null]);
});

test("native Kiro recovers from a refused task without losing its configuration", native, async t => {
  const host = fixture(t), configPath = path.join(host.home, "kiro.json");
  writeKiroConfig({ ...options, configPath });
  const refused = await enableKiroService(configPath, { ...host, execute() { throw Error("refused"); } });
  assert.equal(refused.ok, false);
  assert.equal(readKiroConfig(configPath).enabled, false);
  assert.ok((await enableKiroService(configPath, host)).ok);
  assert.ok(readKiroConfig(configPath).enabled);
  assert.ok(uninstallKiroService(configPath, host).ok);
  assert.equal(readKiroConfig(configPath).key, options.key);
});

test("a temporary Windows runtime rename lock is retried", native, t => {
  const { home, runtimeSource } = fixture(t);
  const rename = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, "renameSync", (a: string, b: string) => {
    if (++calls === 1) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return rename(a, b);
  });
  const runtime = installCollectorRuntime(CURSOR_SERVICE, { runtimeSource, runtimeDir: path.join(home, "runtime") });
  assert.ok(fs.existsSync(runtime.entry));
  assert.equal(calls, 2);
});
