// What the activity-hook clients (Antigravity, Devin) share on the collector
// side: the capture policy, the spool line check, the limits and the record
// size an envelope accounts for. Their delivery bounds are Cursor's.

import type { ImportLog } from "../import/model.ts";
import { toOtlpLogs } from "../import/otlpImport.ts";
import { CURSOR_LIMITS } from "../cursor/records.ts";
import type { HookLimits } from "./collector.ts";
import { ACTIVITY_HOOK_LIMITS, type ActivitySpoolLine } from "./program.ts";

/** Prompt text, tool details, and optional v2 assistant reply / private
 *  reasoning capture (both default false on migrated v1 installs). */
export type ActivityPolicy = { prompts: boolean; toolDetails: boolean; replies?: boolean; reasoning?: boolean };

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const EVENT_ID = /^[0-9a-f]{32}$/;
const CAPTURE_TIME = /^\d{1,19}$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
export const CONNECT_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;

export function isActivityPolicy(value: unknown): value is ActivityPolicy {
  return isRecord(value) && typeof value.prompts === "boolean" && typeof value.toolDetails === "boolean" &&
    (value.replies === undefined || typeof value.replies === "boolean") &&
    (value.reasoning === undefined || typeof value.reasoning === "boolean");
}
export function activityPolicyIsReduced(framed: ActivityPolicy, current: ActivityPolicy): boolean {
  return (framed.prompts && !current.prompts) || (framed.toolDetails && !current.toolDetails) ||
    (Boolean(framed.replies) && !current.replies) || (Boolean(framed.reasoning) && !current.reasoning);
}

/** Cursor's delivery and per-tick bounds, and the context an activity client keeps. */
export const ACTIVITY_LIMITS = Object.freeze({
  ...(CURSOR_LIMITS as unknown as HookLimits),
  /** Conversations whose context is kept. */
  conversations: 64,
  /** Prompt steps remembered per conversation (Antigravity). */
  promptSteps: 64,
  /** Calls started and not finished, per turn (Devin). */
  calls: 64,
  /** Turns whose calls are tracked, per session (Devin). */
  turns: 8,
});
export type ActivityLimits = typeof ACTIVITY_LIMITS;

/** One spool line, checked: its frame and the hooks the client writes. */
export function parseActivitySpoolLine(bytes: Uint8Array, hooks: readonly string[]): ActivitySpoolLine | null {
  if (bytes.byteLength === 0 || bytes.byteLength >= ACTIVITY_HOOK_LIMITS.lineBytes) return null;
  let value: unknown;
  try {
    value = JSON.parse(UTF8.decode(bytes));
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== 1 || typeof value.id !== "string" || !EVENT_ID.test(value.id) ||
    typeof value.t !== "string" || !CAPTURE_TIME.test(value.t) ||
    typeof value.hook !== "string" || !hooks.includes(value.hook) ||
    typeof value.session !== "string" || !IDENTITY.test(value.session) ||
    !isActivityPolicy(value.p) || !isRecord(value.payload)) return null;
  return { v: 1, id: value.id, t: value.t, hook: value.hook, session: value.session,
    p: {
      prompts: value.p.prompts,
      toolDetails: value.p.toolDetails,
      ...(typeof value.p.replies === "boolean" ? { replies: value.p.replies } : {}),
      ...(typeof value.p.reasoning === "boolean" ? { reasoning: value.p.reasoning } : {}),
    }, payload: value.payload };
}

/** Bytes one record adds to an envelope of `scope`, its separator included. */
export function activityRecordBytes(scope: { name: string; version: string }): (log: ImportLog) => number {
  const empty = Buffer.byteLength(JSON.stringify(toOtlpLogs([], {}, scope)));
  return (log: ImportLog) => Buffer.byteLength(JSON.stringify(toOtlpLogs([log], {}, scope))) - empty + 1;
}
