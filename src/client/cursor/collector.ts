// The Cursor hooks collector: the shared hook collector (../hooks/collector.ts)
// with Cursor's spool line, context and envelope. Its state directory, files
// and checkpoint are the ones Connect 0.5.0 wrote, unchanged.

import type { FetchLike } from "../otlp.ts";
import type { CollectorPost } from "../collector/transport.ts";
import {
  HookCollector, claimHookState, hookDestinationHash, hookTransport, readHookHealth, requestHookRetryRejected, runHookCollector, writeHookHealth,
  type HookAdvance, type HookCheckpoint, type HookCollectorOptions, type HookHealth, type HookHealthFile, type HookLimits, type HookPending,
  type HookRunOptions, type HookSource, type HookTotals,
} from "../hooks/collector.ts";
import { collectorBootId } from "../collector/state.ts";
import type { CursorPolicy } from "./config.ts";
import { CURSOR_HOOK_LIMITS, type CursorSpoolLine } from "./hookProgram.ts";
import { CURSOR_LIMITS, CURSOR_SOURCE_FORMAT, CURSOR_UPLOADED_HOOKS, CursorContext, cursorEnvelope, cursorRecordBytes, cursorReplyIsEmpty, cursorTimeMs,
  frameCursorRecord, parseCursorSpoolLine, type CursorLimits } from "./records.ts";

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Cursor's spool line, context and wire names for the shared collector. */
export const CURSOR_HOOK_SOURCE: HookSource<CursorSpoolLine, CursorPolicy> = Object.freeze({
  label: "Cursor",
  format: CURSOR_SOURCE_FORMAT,
  limits: CURSOR_LIMITS as HookLimits,
  spool: { segmentMs: CURSOR_HOOK_LIMITS.segmentMs, segmentBytes: CURSOR_HOOK_LIMITS.segmentBytes, lineBytes: CURSOR_HOOK_LIMITS.lineBytes },
  uploaded: new Set<string>(CURSOR_UPLOADED_HOOKS),
  parseLine: parseCursorSpoolLine,
  timeMs: cursorTimeMs,
  isPolicy: (value: unknown): value is CursorPolicy => isRecord(value) && typeof value.prompts === "boolean" &&
    typeof value.toolDetails === "boolean" && typeof value.email === "boolean",
  copyPolicy: (value: CursorPolicy): CursorPolicy => ({ prompts: value.prompts, toolDetails: value.toolDetails, email: value.email }),
  reduced: (framed: CursorPolicy, current: CursorPolicy): boolean =>
    (framed.prompts && !current.prompts) || (framed.toolDetails && !current.toolDetails) || (framed.email && !current.email),
  context: (saved: unknown, limits: HookLimits, policy: CursorPolicy) => new CursorContext(saved, limits as unknown as CursorLimits, policy),
  empty: cursorReplyIsEmpty,
  frame: frameCursorRecord,
  envelope: cursorEnvelope,
  recordBytes: cursorRecordBytes,
});

export type CursorTotals = HookTotals;
export type CursorCheckpoint = HookCheckpoint;
export type CursorAdvance = HookAdvance;
export type CursorPending = HookPending<CursorPolicy>;
export type CursorHealth = HookHealth;
export type CursorHealthFile = HookHealthFile;
export type CursorRunOptions = HookRunOptions;
export type CursorCollectorOptions = Omit<HookCollectorOptions<CursorPolicy>, "limits"> & { limits?: Partial<CursorLimits> };

export class CursorCollector extends HookCollector<CursorSpoolLine, CursorPolicy> {
  constructor(options: CursorCollectorOptions) {
    super(CURSOR_HOOK_SOURCE, options as HookCollectorOptions<CursorPolicy>);
  }
}

/** What binds an envelope to where it was meant to go. */
export const cursorDestinationHash = hookDestinationHash;

/** The shared transport with the Cursor format: every body carries the source
 *  header, the onboarding probe `{"resourceLogs":[]}` included. */
export function cursorTransport(opts: {
  endpoint: string; key: string; fetchImpl?: FetchLike; allowHttp?: boolean; env?: NodeJS.ProcessEnv; now?: () => number;
}): CollectorPost {
  return hookTransport(CURSOR_HOOK_SOURCE as HookSource<CursorSpoolLine, unknown>, opts);
}

export function claimCursorState(directory: string, bootId: string | undefined = collectorBootId()): Promise<() => Promise<void>> {
  return claimHookState(directory, CURSOR_HOOK_SOURCE.label, bootId);
}

export function runCursorCollector(collector: CursorCollector, opts: CursorRunOptions = {}): Promise<CursorHealth> {
  return runHookCollector(collector, opts);
}

export function requestCursorRetryRejected(stateDir: string, now: number = Date.now()): Promise<{ envelopes: number }> {
  return requestHookRetryRejected(CURSOR_HOOK_SOURCE as HookSource<CursorSpoolLine, unknown>, stateDir, now);
}

export function writeCursorHealth(stateDir: string, health: CursorHealth, service: { running: boolean; pid: number }): Promise<void> {
  return writeHookHealth(CURSOR_HOOK_SOURCE as HookSource<CursorSpoolLine, unknown>, stateDir, health, service);
}

export function readCursorHealth(stateDir: string): Promise<CursorHealthFile | null> {
  return readHookHealth(CURSOR_HOOK_SOURCE as HookSource<CursorSpoolLine, unknown>, stateDir);
}
