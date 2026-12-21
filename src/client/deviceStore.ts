// One opaque credential per installation. Private data travels over a pipe,
// never in argv, the environment, a temporary file or a diagnostic.
import { spawnSync } from "node:child_process";
import path from "node:path";

export type DeviceStore = {
  read(slot: string): string;
  write(slot: string, value: string): void;
  remove(slot: string): void;
};
type Operation = "read" | "write" | "remove";
type Runner = (file: string, args: string[], input: string) => string;
const service = "com.codetelemetry.connect.device.v1";
const slotPattern = /^[0-9a-f]{64}$/;
const encoded = /^[a-zA-Z0-9_-]{1,2048}$/;
const unavailable = () => new Error("Device credentials are missing, locked or unavailable. Check your OS credential store.");

const invoke: Runner = (file, args, input) => {
  const result = spawnSync(file, args, {
    input, encoding: "utf8", timeout: 12000, killSignal: "SIGKILL", maxBuffer: 8192,
    windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0) throw unavailable();
  return result.stdout;
};

// Generic credentials, persisted for this Windows user on this machine.
// The compiled declarations are constant. The blob is read from stdin
// only after compilation. No shell interpolation of any credential.
function windowsCommand(operation: Operation, slot: string): string {
  return `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DeviceCredential {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct Item {
    public uint Flags, Type;
    public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint Size;
    public IntPtr Blob;
    public uint Persist, Count;
    public IntPtr Attributes;
    public string Alias, User;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  public static extern bool CredWriteW(ref Item value, uint flags);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  public static extern bool CredReadW(string name, uint type, uint flags, out IntPtr result);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  public static extern bool CredDeleteW(string name, uint type, uint flags);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr item);
}
'@
$target = '${service}/${slot}'
$op = '${operation}'
$marshal = [Runtime.InteropServices.Marshal]
if ($op -eq 'write') {
  $text = [Console]::In.ReadToEnd()
  $row = New-Object DeviceCredential+Item
  $row.Type = 1
  $row.TargetName = $target
  $row.Persist = 2
  $row.User = 'CodeTelemetry'
  $row.Size = $text.Length
  $row.Blob = $marshal::StringToCoTaskMemAnsi($text)
  try { if (![DeviceCredential]::CredWriteW([ref]$row, 0)) { exit 1 } }
  finally { $marshal::ZeroFreeCoTaskMemAnsi($row.Blob) }
} elseif ($op -eq 'read') {
  $ptr = [IntPtr]::Zero
  if (![DeviceCredential]::CredReadW($target, 1, 0, [ref]$ptr)) { exit 1 }
  try {
    $row = $marshal::PtrToStructure($ptr, [type][DeviceCredential+Item])
    if ($row.Size -lt 1 -or $row.Size -gt 2048) { exit 1 }
    [Console]::Out.Write($marshal::PtrToStringAnsi($row.Blob, [int]$row.Size))
  } finally { [DeviceCredential]::CredFree($ptr) }
} else {
  if (![DeviceCredential]::CredDeleteW($target, 1, 0)) { exit 1 }
}`;
}

export function nativeDeviceStore(platform = process.platform, run: Runner = invoke): DeviceStore {
  function call(op: Operation, slot: string, value = ""): string {
    if (!slotPattern.test(slot) || (op === "write" && !encoded.test(value))) throw unavailable();
    try {
      if (platform === "linux") {
        const args = op === "write" ? ["store", "--label=CodeTelemetry device"] : [op === "read" ? "lookup" : "clear"];
        return run("/usr/bin/secret-tool", [...args, "service", service, "installation", slot], value);
      }
      if (platform === "darwin") {
        // The interactive command consists only of fixed words, hex and
        // unpadded base64url. Check the write by reading it back below.
        if (op === "write") return run("/usr/bin/security", ["-i"],
          "add-generic-password -a " + slot + " -s " + service + " -w " + value + "\n");
        const args = op === "read" ? ["find-generic-password", "-w"] : ["delete-generic-password"];
        return run("/usr/bin/security", [...args, "-a", slot, "-s", service], "");
      }
      if (platform === "win32") {
        const exe = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        return run(exe, ["-NoProfile", "-NonInteractive", "-Command", windowsCommand(op, slot)], value);
      }
    } catch { /* discard OS errors and captured output */ }
    throw unavailable();
  }
  const read = (slot: string) => {
    const result = call("read", slot).replace(/\r?\n$/, "");
    if (!encoded.test(result)) throw unavailable();
    return result;
  };
  return {
    read,
    write(slot, value) {
      call("write", slot, value);
      if (read(slot) !== value) throw unavailable();
    },
    remove(slot) { call("remove", slot); },
  };
}
