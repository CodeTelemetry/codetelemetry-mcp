// Antigravity as an activity-hook client: `login --client antigravity` and the
// `antigravity ...` subcommands. The App, the IDE and the CLI read one hooks
// file, so one install covers all three.

import path from "node:path";
import type { CollectorServiceSpec } from "../collector/service.ts";
import type { ActivityClient } from "../hooks/client.ts";
import {
  ANTIGRAVITY_FILE_MARKER, ANTIGRAVITY_HOOK_RESPONSE, ANTIGRAVITY_HOOK_SOURCE, antigravityHookEntry, antigravityHookProgram, antigravityHooksState,
  installAntigravityHooks, removeAntigravityHooks,
} from "./source.ts";

export const ANTIGRAVITY_SERVICE: CollectorServiceSpec = Object.freeze({
  marker: ANTIGRAVITY_FILE_MARKER,
  linuxName: "codetelemetry-antigravity-hooks.service",
  macName: "com.codetelemetry.antigravity-hooks",
  description: "CodeTelemetry Antigravity hooks telemetry",
  label: "Antigravity",
  restartSeconds: 60,
});

export const ANTIGRAVITY_CLIENT: ActivityClient = Object.freeze({
  id: "antigravity",
  label: "Antigravity",
  marker: ANTIGRAVITY_FILE_MARKER,
  configKind: "codetelemetry-antigravity-hooks-v1",
  dirName: "antigravity-hooks-v1",
  service: ANTIGRAVITY_SERVICE,
  source: ANTIGRAVITY_HOOK_SOURCE,
  program: antigravityHookProgram,
  response: ANTIGRAVITY_HOOK_RESPONSE,
  hooksFile: (home: string) => path.join(home, ".gemini", "config", "hooks.json"),
  agentDirectory: (home: string) => path.join(home, ".gemini"),
  installHooks: (hooksFile: string, command: string) => installAntigravityHooks({ hooksFile, command }),
  removeHooks: (hooksFile: string, createdByConnect: boolean) => removeAntigravityHooks({ hooksFile, createdByConnect }),
  hooksState: (hooksFile: string, command?: string) => antigravityHooksState({ hooksFile, command }),
  manualBlock: (command: string) => JSON.stringify({ codetelemetry: antigravityHookEntry(command) }, null, 2),
  notes: [
    "The Antigravity App, IDE and CLI read this hooks file; restart a running agy session to pick it up.",
    "Each session records its surface (App, IDE or CLI), prompts, tool calls and durations, and PLANNER_RESPONSE token usage (replies and reasoning remain opt-in).",
  ],
});
