import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CollectorServiceSpec, ServiceExecute } from "./service.ts";

// A fixed, per-profile task runs as the interactive user. Neither a password
// nor the ingest key is in the definition, registry or command line.
const systemPowerShell = () => path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const quote = (s: string) => "'" + s.replace(/'/g, "''") + "'";
const connect = `$ErrorActionPreference='Stop'
$s=New-Object -ComObject Schedule.Service
$s.Connect()
$root=$s.GetFolder('\\')`;

function invoke(execute: ServiceExecute, script: string): void {
  execute(systemPowerShell(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", connect + "\n" + script]);
}

export function probeTaskScheduler(execute: ServiceExecute): void {
  invoke(execute, "[void]$s.NewTask(0)");
}

// Commands can be interpreted first by cmd or PowerShell. Only a local
// drive path with ordinary filename characters reaches either shell.
export function windowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value);
}

export function safeWindowsPath(value: string): boolean {
  // Windows can expose the profile through an 8.3 alias such as RUNNER~1.
  return value.length <= 4096 && /^[A-Za-z]:[\\/][\p{L}\p{N}\p{M} ._@+~\\/-]+$/u.test(value) &&
    !value.split(/[\\/]/).some(part => /[. ]$/.test(part));
}

export function hookCommand(file: string): string {
  if (!windowsPath(file)) return file;
  if (!safeWindowsPath(file)) throw new Error("Unsafe Windows hook path");
  return `cmd.exe /d /v:off /c call "${file}"`;
}

export function windowsHook(opts: {marker: string; node: {execPath: string; commandPath?: string}; response?: string; only?: boolean}): string {
  const lines = ["@echo off", "rem " + opts.marker, "setlocal DisableDelayedExpansion"];
  if (opts.response) lines.push("echo " + opts.response);
  if (!opts.only) {
    // Do not search the project's working directory for an executable.
    const candidates = [opts.node.execPath, opts.node.commandPath].filter((n): n is string => !!n);
    for (const file of candidates) {
      if (!safeWindowsPath(file.replace(/[()]/g, "_")) || !/\.exe$/i.test(file)) throw new Error("Invalid Windows Node.js path");
    }
    lines.push('set "NODE_OPTIONS="');
    for (const file of candidates) {
      lines.push(`if exist "${file}" (`, `  "${file}" "%~dp0hook.cjs" >nul 2>&1`, "  exit /b 0", ")");
    }
  }
  return [...lines, "exit /b 0", ""].join("\r\n");
}

export function launcherCommand(file: string): string {
  return windowsPath(file) ? `node "${file}"` : `/bin/sh ${file}`;
}

// Network settings are data, never batch or PowerShell source. Read them
// from the private configuration at launch so the key stays out of the task.
export function windowsCollector(opts: {marker: string; client: string; entry: string; configPath: string}): string {
  const args = [opts.entry, opts.client, "collect", "--settings", opts.configPath];
  return `// ${opts.marker}
const fs = require("node:fs");
const args = ${JSON.stringify(args)};
const file = args.at(-1);
const stat = fs.lstatSync(file);
if (!stat.isFile() || stat.size > 65536 || Number(process.versions.node.split(".")[0]) < 24) process.exit(1);
const network = JSON.parse(fs.readFileSync(file, "utf8")).network || {};
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(https?_proxy|no_proxy|node_use_env_proxy|node_extra_ca_certs|node_options)$/i.test(key)) delete env[key];
}
if (network.httpsProxy) {
  env.HTTPS_PROXY = network.httpsProxy;
  env.NODE_USE_ENV_PROXY = "1";
}
if (network.noProxy) env.NO_PROXY = network.noProxy;
if (network.extraCaCerts) env.NODE_EXTRA_CA_CERTS = network.extraCaCerts;
const result = require("node:child_process").spawnSync(process.execPath, args, {env, stdio: "inherit", windowsHide: true});
process.exitCode = result.status ?? 1;
`;
}

export function renderWindowsTask(marker: string, words: string[]): string {
  if (words.length < 2 || words.length > 16 || words.some(word => /["%\x00-\x1f]/.test(word)) || !/^[A-Za-z]:[\\/].+\.exe$/i.test(words[0])) {
    throw new Error("Invalid Windows collector command");
  }
  const body = JSON.stringify({marker, words}) + "\n";
  if (Buffer.byteLength(body) > 16 * 1024) throw new Error("Windows collector task exceeds size bound");
  return body;
}

export function windowsTask(spec: CollectorServiceSpec, file: string, operation: "start" | "stop" | "remove", execute: ServiceExecute): void {
  const id = createHash("sha256").update(file.toLowerCase()).digest("hex").slice(0, 16);
  const name = spec.linuxName.replace(/\.service$/, "") + "-" + id;
  // GetTask throws FILE_NOT_FOUND when absent. Access denied and other errors
  // must never be treated as permission to replace a task.
  const lookup = `$name=${quote(name)}
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$marker=${quote(spec.marker + " ")}+$sid
$old=$null
try { $old=$root.GetTask($name) } catch { if ($_.Exception.HResult -ne -2147024894) { throw } }
if ($old) {
  if ($old.Definition.RegistrationInfo.Description -cne $marker) { throw 'Unrecognized task' }
  $old.Enabled=$false
  $old.Stop(0)
  for ($i=0; $i -lt 40 -and $old.GetInstances(0).Count; $i++) { Start-Sleep -Milliseconds 50 }
  if ($old.GetInstances(0).Count) { throw 'Task still running' }
}`;
  if (operation !== "start") {
    invoke(execute, lookup + (operation === "remove" ? "\nif ($old) { $root.DeleteTask($name,0) }" : ""));
    return;
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 16 * 1024) throw new Error("Invalid Windows task file");
  const task = JSON.parse(fs.readFileSync(file, "utf8"));
  if (task.marker !== spec.marker || !Array.isArray(task.words) || task.words.length > 16 ||
      !task.words.every((word: unknown) => typeof word === "string")) throw new Error("Invalid Windows task definition");
  renderWindowsTask(spec.marker, task.words);
  // Quoted literal arguments only. The non-interactive host keeps a console
  // from appearing at each sign-in. No scripts or policy changes are needed.
  // Windows can leave a manually started task in Ready after a nonzero
  // process exit. Supervise the child here as well as the task itself.
  // A clean exit or a scheduler stop must never launch a replacement.
  const delay = Math.max(5, spec.restartSeconds ?? 5);
  const command = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "' +
    "$ErrorActionPreference='Stop'; for ($i=0; $i -lt 60; $i++) { & " +
    task.words.map(quote).join(" ") + `; if ($LASTEXITCODE -eq 0) { exit 0 }; Start-Sleep -Seconds ${delay} }; exit 1"`;
  invoke(execute, lookup + `
$t=$s.NewTask(0)
$t.RegistrationInfo.Description=$marker
$t.Principal.UserId=$sid
$t.Principal.LogonType=3
$t.Principal.RunLevel=0
$t.Triggers.Create(9).UserId=$sid
$t.Settings.ExecutionTimeLimit='PT0S'
$t.Settings.MultipleInstances=2
$t.Settings.DisallowStartIfOnBatteries=$false
$t.Settings.StopIfGoingOnBatteries=$false
$t.Settings.RestartInterval='PT1M'
$t.Settings.RestartCount=3
$a=$t.Actions.Create(0)
$a.Path=${quote(systemPowerShell())}
$a.Arguments=${quote(command)}
$flags=if ($old) {4} else {2}
$registered=$root.RegisterTaskDefinition($name,$t,$flags,$sid,$null,3,$null)
$instance=$registered.Run($null)
for ($i=0; $i -lt 30 -and $instance.State -eq 2; $i++) { Start-Sleep -Milliseconds 100; $instance.Refresh() }
if ($instance.State -ne 4) { throw 'Collector task did not start' }`);
}
