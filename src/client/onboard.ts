// The orchestrator both the CLI and the MCP server call: turn an ingest key (or a
// key-getter, e.g. the device flow) into a working local setup — write config,
// fire a probe, confirm it landed. The returned result is MODEL-SAFE: it carries
// only a masked key + hash, never the plaintext.

import { resolveEndpoints, type SettingsScope } from "./config.ts";
import { type WriteResult } from "./settings.ts";
import { PI_EXTENSION_HINT, resolveClient } from "./clients.ts";
import { sendTestEvent, type SendTestResult, type FetchLike } from "./otlp.ts";
import {
  confirmLanded,
  verifyScope,
  type ConfirmResult,
  type ExpectedKeyScope,
  type KeyScope,
} from "./connectivity.ts";
import { keyHash, mask, assertKey } from "./keys.ts";
import { enableKiroService, type KiroServiceOptions } from "./kiro/service.ts";
import { cursorPreflight, type CursorHost } from "./cursor/preflight.ts";
import { installCursor, type CursorInstallResult } from "./cursor/command.ts";
import { activityPreflight, installActivityClient, type ActivityClient, type ActivityHost, type ActivityInstallResult } from "./hooks/client.ts";
import { ANTIGRAVITY_CLIENT } from "./antigravity/client.ts";
import { DEVIN_CLIENT } from "./devin/client.ts";
import type { OnboardClient } from "./assistants.ts";

export type OnboardStep = { name: string; ok: boolean; detail: string };

export type OnboardResult = {
  ok: boolean;
  key: { masked: string; keyHash: string };
  settings: WriteResult;
  test: SendTestResult | null;
  verify: ConfirmResult | null;
  steps: OnboardStep[];
  /** Cursor only: what was installed where, the hook and service state, and the capture mode. */
  cursor?: Pick<CursorInstallResult, "installed" | "hooks" | "service" | "capture" | "advice">;
  /** Antigravity and Devin: the hook and service state, and the capture mode. */
  activity?: Pick<ActivityInstallResult, "hooks" | "service" | "capture" | "advice">;
};

export type { OnboardClient };

export type OnboardOptions = {
  /** A pasted key (fast path). */
  key?: string;
  /** Or a getter that yields a key (e.g. the device flow). */
  getKey?: () => Promise<{ apiKey: string; ingestEndpoint?: string; scope?: KeyScope }>;
  /** Which client's local config to write (default "claude"). */
  client?: OnboardClient;
  endpoints?: Partial<{ apiBase: string; ingestEndpoint: string }>;
  settings?: { scope?: SettingsScope; path?: string; enrich?: boolean; repositoryObservation?: boolean; backup?: boolean };
  sendTest?: boolean;
  verify?: boolean;
  verifyTimeoutMs?: number;
  verifyIntervalMs?: number;
  expectedScope?: ExpectedKeyScope;
  fetchImpl?: FetchLike;
  /** Kiro service activation; false configures a deliberate foreground-only source. */
  activateCollector?: boolean;
  kiroService?: KiroServiceOptions;
  /** Cursor only. `identity` sends the Cursor account email; like
   *  `settings.enrich` it is true, false, or undefined to keep the stored
   *  choice (on for a first install). `hooksOnly` installs no service, `hooksManual` leaves hooks.json
   *  unedited, `clearNetwork` forgets recorded proxy settings. */
  cursor?: { identity?: boolean; hooksOnly?: boolean; hooksManual?: boolean; clearNetwork?: boolean; host?: CursorHost };
  /** Antigravity and Devin: no service (`hooksOnly`), no hook-file edit (`hooksManual`), and the machine to install on. */
  activity?: { hooksOnly?: boolean; hooksManual?: boolean; host?: ActivityHost };
  /** Receives human-facing, already-masked progress lines. */
  logger?: (msg: string) => void;
};

export async function onboard(opts: OnboardOptions): Promise<OnboardResult> {
  const log = opts.logger ?? (() => {});
  const steps: OnboardStep[] = [];
  const client = resolveClient(opts.client);
  if (client.id === "kiro" && opts.settings?.scope === "project") throw new Error("Kiro V3 capture is per-user; project scope is unsupported. Use a separate CodeTelemetry collector config.");
  // Cursor: everything this machine can refuse is refused here, before a key
  // is requested and before anything is written.
  const cursorPlan = client.id === "cursor" ? cursorPreflight({
    scope: opts.settings?.scope, configPath: opts.settings?.path,
    hooksOnly: opts.cursor?.hooksOnly, hooksManual: opts.cursor?.hooksManual, clearNetwork: opts.cursor?.clearNetwork,
    ingestEndpoint: resolveEndpoints({ ingestEndpoint: opts.endpoints?.ingestEndpoint }).ingestEndpoint,
    host: opts.cursor?.host,
  }) : null;
  const activityClient: ActivityClient | null = client.id === "antigravity" ? ANTIGRAVITY_CLIENT : client.id === "devin" ? DEVIN_CLIENT : null;
  if (activityClient && opts.settings?.scope === "project") throw new Error(`${activityClient.label} hooks are installed per user; project scope is not supported.`);
  const activityPlan = activityClient ? activityPreflight(activityClient, { configPath: opts.settings?.path, hooksOnly: opts.activity?.hooksOnly,
    hooksManual: opts.activity?.hooksManual, host: opts.activity?.host }) : null;

  // 1. Acquire the key (paste or device flow). Plaintext stays in this function.
  let apiKey: string;
  let deviceIngest: string | undefined;
  let approvedScope: KeyScope | undefined;
  if (opts.key) {
    apiKey = assertKey(opts.key);
    steps.push({ name: "authenticate", ok: true, detail: "used provided ingest key" });
  } else if (opts.getKey) {
    const got = await opts.getKey();
    apiKey = assertKey(got.apiKey);
    deviceIngest = got.ingestEndpoint;
    approvedScope = got.scope;
    steps.push({ name: "authenticate", ok: true, detail: "obtained ingest key via device flow" });
  } else {
    throw new Error("onboard requires either `key` or `getKey`");
  }
  const endpoints = resolveEndpoints({
    apiBase: opts.endpoints?.apiBase,
    ingestEndpoint: deviceIngest ?? opts.endpoints?.ingestEndpoint,
  });
  log(`Using ingest key ${mask(apiKey)} → ${endpoints.ingestEndpoint}`);

  // An explicit destination is a safety boundary. Pasted keys need a live
  // preflight before changing files. Device-flow keys carry the scope from the
  // server's strong persisted-key read immediately before one-time redemption,
  // avoiding a fallible post-redemption check that could orphan the secret.
  if (opts.expectedScope && Object.keys(opts.expectedScope).length > 0) {
    const scopeAttested = approvedScope
      && (opts.expectedScope.tenantId === undefined || opts.expectedScope.tenantId === approvedScope.tenantId)
      && (opts.expectedScope.teamId === undefined || opts.expectedScope.teamId === approvedScope.teamId)
      && (opts.expectedScope.billingAccountId === undefined || opts.expectedScope.billingAccountId === approvedScope.billingAccountId);
    if (scopeAttested) {
      steps.push({ name: "verify_scope", ok: true, detail: "device authorization attested key destination and billing scope" });
    } else {
      const preflight = await verifyScope({
        key: apiKey,
        connectivityUrl: endpoints.connectivityUrl,
        fetchImpl: opts.fetchImpl,
        expected: opts.expectedScope,
      });
      if (preflight.state !== "scope_verified") {
        const mismatches = preflight.mismatches?.join(", ");
        throw new Error(`refusing to configure key: ${preflight.state}${mismatches ? ` (${mismatches})` : ""}`);
      }
      steps.push({ name: "verify_scope", ok: true, detail: "key destination and billing scope verified" });
    }
  }

  // 2. Write the local client config: Claude Code's settings.json env block,
  // Codex's ~/.codex/config.toml [otel] section, or pi's settings.json otel
  // block. The client descriptors (clients.ts) own paths and writers.
  // Cursor instead installs its settings, hook program, collector and hook
  // entries as one step that either completes or leaves nothing behind. It asks
  // the ingest endpoint whether it serves Cursor records before it stores the key.
  let settings: WriteResult;
  let cursor: CursorInstallResult | null = null;
  let activity: ActivityInstallResult | null = null;
  if (activityClient && activityPlan) {
    activity = await installActivityClient(activityClient, activityPlan, { key: apiKey, ingestEndpoint: endpoints.ingestEndpoint, enrich: opts.settings?.enrich, log });
    settings = { path: activityPlan.configPath, wrote: ["ingestEndpoint", "content", "hooksFile"], backupPath: null, created: activityPlan.prior === null };
    steps.push(...activity.steps);
  } else if (cursorPlan) {
    cursor = await installCursor(cursorPlan, {
      key: apiKey,
      ingestEndpoint: endpoints.ingestEndpoint,
      enrich: opts.settings?.enrich,
      identity: opts.cursor?.identity,
      backup: opts.settings?.backup,
      fetchImpl: opts.fetchImpl,
      log,
    });
    settings = cursor.settings;
    steps.push(...cursor.steps);
  } else {
    settings = client.write({
      key: apiKey,
      ingestEndpoint: endpoints.ingestEndpoint,
      configPath: client.resolveConfigPath({ scope: opts.settings?.scope, path: opts.settings?.path }),
      enrich: opts.settings?.enrich,
      repositoryObservation: opts.settings?.repositoryObservation,
      backup: opts.settings?.backup,
    });
    steps.push({
      name: "write_config",
      ok: true,
      detail: `${settings.created ? "created" : "updated"} ${settings.path} (${settings.wrote.length} ${client.noun})`,
    });
    if (settings.notice) {
      steps.push({ name: "capture_changed", ok: true, detail: settings.notice });
      log(settings.notice);
    }
    log(`Wrote ${settings.wrote.length} ${client.noun} to ${settings.path}${settings.backupPath ? ` (backup: ${settings.backupPath})` : ""}`);
  }

  // 2b. pi exports through its pi-otel extension, not a built-in exporter.
  // Check for it but never fail over it: config first is a valid order, and the
  // test event and verify steps prove the pipe without pi.
  if (client.id === "pi") {
    const installed = client.readSummary(settings.path).extensionInstalled === true;
    const detail = installed ? "pi-otel extension detected" : `pi-otel extension not detected: ${PI_EXTENSION_HINT}`;
    steps.push({ name: "check_extension", ok: true, detail });
    log(detail);
  }

  if (client.id === "kiro" && opts.activateCollector !== false) {
    const service = await enableKiroService(settings.path, opts.kiroService);
    steps.push({name:"activate_collector",ok:service.ok,detail:service.detail}); log(service.detail);
  }

  // 3. Fire a test event.
  let test: SendTestResult | null = null;
  if (opts.sendTest !== false) {
    test = await sendTestEvent({ key: apiKey, ingestEndpoint: endpoints.ingestEndpoint, fetchImpl: opts.fetchImpl });
    steps.push({
      name: "send_test_event",
      ok: test.ok,
      detail: test.ok ? `probe accepted (HTTP ${test.httpStatus})` : `ingest returned HTTP ${test.httpStatus}`,
    });
    log(test.ok ? `Test event accepted (probe ${test.probeId})` : `Test event rejected (HTTP ${test.httpStatus})`);
  }

  // 4. Confirm it landed.
  let verify: ConfirmResult | null = null;
  if (opts.verify !== false && test?.ok) {
    log("Waiting for the probe to land…");
    verify = await confirmLanded({
      key: apiKey,
      connectivityUrl: endpoints.connectivityUrl,
      probeId: test.probeId,
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.verifyTimeoutMs,
      intervalMs: opts.verifyIntervalMs,
      expected: opts.expectedScope,
    });
    steps.push({
      name: "verify_telemetry",
      ok: verify.landed,
      detail: verify.landed
        ? `landed in ${verify.elapsedMs}ms for ${verify.scope?.teamId ? `organization ${verify.scope.teamId}` : "personal scope"}`
        : `${verify.state} (${verify.elapsedMs}ms)`,
    });
    log(verify.landed ? `✓ Telemetry landed in ${verify.elapsedMs}ms` : "Telemetry not confirmed yet — it can take a moment to appear");
  }

  // What was installed, where, the capture mode and how to remove it.
  if (cursor) for (const line of cursor.summary) log(line);
  if (activity) for (const line of activity.summary) log(line);

  const ok = steps.every((s) => s.ok);
  return {
    ok, key: { masked: mask(apiKey), keyHash: keyHash(apiKey) }, settings, test, verify, steps,
    ...(cursor ? { cursor: { installed: cursor.installed, hooks: cursor.hooks, service: cursor.service, capture: cursor.capture, advice: cursor.advice } } : {}),
    ...(activity ? { activity: { hooks: activity.hooks, service: activity.service, capture: activity.capture, advice: activity.advice } } : {}),
  };
}
