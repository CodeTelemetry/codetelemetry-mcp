// Devin as an activity-hook client: `login --client devin` and the `devin ...`
// subcommands for the CLI and Desktop on this machine. Devin Cloud runs the
// same hook program from the CodeTelemetry Devin plugin (./plugin.ts).

import os from "node:os";
import path from "node:path";
import type { CollectorServiceSpec } from "../collector/service.ts";
import type { ActivityClient } from "../hooks/client.ts";
import { DEVIN_FILE_MARKER, DEVIN_HOOK_EVENTS, DEVIN_HOOK_SOURCE, devinHookGroup, devinHookProgram, devinHooksState, installDevinHooks,
  removeDevinHooks } from "./source.ts";

export const DEVIN_SERVICE: CollectorServiceSpec = Object.freeze({
  marker: DEVIN_FILE_MARKER,
  linuxName: "codetelemetry-devin-hooks.service",
  macName: "com.codetelemetry.devin-hooks",
  description: "CodeTelemetry Devin hooks telemetry",
  label: "Devin",
  restartSeconds: 60,
});

// Windows Devin resolves the roaming config directory, including profiles
// redirected by Windows. An injected home must never edit the real profile.
function devinDirectory(home: string): string {
  if (process.platform !== "win32") return path.join(home, ".config", "devin");
  const roaming = home === os.homedir() && process.env.APPDATA && path.isAbsolute(process.env.APPDATA)
    ? process.env.APPDATA : path.join(home, "AppData", "Roaming");
  return path.join(roaming, "devin");
}

export const DEVIN_CLIENT: ActivityClient = Object.freeze({
  id: "devin",
  label: "Devin",
  marker: DEVIN_FILE_MARKER,
  configKind: "codetelemetry-devin-hooks-v1",
  dirName: "devin-hooks-v1",
  service: DEVIN_SERVICE,
  source: DEVIN_HOOK_SOURCE,
  program: (opts: { stateDir: string; policy: { prompts: boolean; toolDetails: boolean } }) => devinHookProgram({ stateDir: opts.stateDir, policy: opts.policy }),
  hooksFile: (home: string) => path.join(devinDirectory(home), "config.json"),
  agentDirectory: devinDirectory,
  installHooks: (hooksFile: string, command: string) => installDevinHooks({ configFile: hooksFile, command }),
  removeHooks: (hooksFile: string) => removeDevinHooks({ configFile: hooksFile }),
  hooksState: (hooksFile: string, command?: string) => devinHooksState({ configFile: hooksFile, command }),
  manualBlock: (command: string) => JSON.stringify({ hooks: Object.fromEntries(DEVIN_HOOK_EVENTS.map(event => [event, [devinHookGroup(event, command)]])) }, null, 2),
  notes: [
    "Devin CLI and Devin Desktop read this config file; start a new devin session to pick the hooks up.",
    "Devin Cloud sessions use the CodeTelemetry Devin plugin instead: see https://codetelemetry.com/docs/onboarding/devin-cloud.",
    "Token counts and cost are not part of Devin's hooks.",
  ],
});
