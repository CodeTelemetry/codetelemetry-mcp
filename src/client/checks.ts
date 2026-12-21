// Public v1 wire adapter only. Evaluation and authorization belong to the service.
import fs from "node:fs";
import { resolveEndpoints } from "./config.ts";
import { looksLikeKey, scrub } from "./keys.ts";
import type { FetchLike } from "./otlp.ts";

const string = { type: "string", minLength: 1, maxLength: 128 };
const idempotencyKey = { type: "string", pattern: "^[A-Za-z0-9_-]{8,128}$" };
const definition = { type: "object", description: "Unweighted check library definition with name and category, plus applicable matcherRule or evidence requirements. Do not supply id, weight, enabled or a Grader." };
const window = { idempotencyKey, repository: { ...string, maxLength: 512 }, from: { type: "string", format: "date-time" }, through: { type: "string", format: "date-time" }, cohort: { type: "string", enum: ["substantive", "pull_requests"] } };
const runId = { type: "string", pattern: "^[a-f0-9-]{36}$" };
const saved = { checkId: string, version: { type: "integer", minimum: 1 } };
export const CHECK_TOOLS = [
  { name: "create_check", operation: "create", properties: { definition, idempotencyKey }, required: ["definition", "idempotencyKey"], description: "Create an inactive standalone check with no Grader. Returns checkId, version and immutable digest. Never publishes a policy. Reuse the same idempotencyKey and definition after an uncertain response. Requires workspace:control." },
  { name: "preview_check", operation: "preview", properties: { ...window, definition }, required: ["definition", "idempotencyKey", "repository", "from", "through"], description: "Preview an unpublished check on retained personal history within the last 30 days. Poll get_check_run. Saves no check or policy. Reuse the same idempotencyKey after an uncertain submission." },
  { name: "backtest_check", operation: "backtest", properties: { ...window, ...saved }, required: ["checkId", "version", "idempotencyKey", "repository", "from", "through"], description: "Backtest a saved check version without a Grader on retained personal history within 30 days. Poll get_check_run. Results stay separate from ingestion history and scores. Reuse the same idempotencyKey after an uncertain submission." },
  { name: "get_check_run", operation: "run", properties: { runId, cursor: { type: "string", pattern: "^[0-9]{1,4}$" } }, required: ["runId"], description: "Read standalone preview/backtest progress and one bounded result page. Follow nextCursor. Runs expire after 24 hours. Report partial and unknown evidence explicitly." },
  { name: "cancel_check_run", operation: "cancel", properties: { runId }, required: ["runId"], description: "Cancel a standalone check run; an in-flight bounded step may finish. Changes no policy or score." },
  { name: "retry_check_run", operation: "retry", properties: { runId, idempotencyKey }, required: ["runId", "idempotencyKey"], description: "Retry a terminal standalone run with its pinned definition/window and fresh evidence. Use a new idempotencyKey for this retry, then reuse it if the response is uncertain." },
  { name: "get_check_results", operation: "results", properties: { checkId: string, version: { anyOf: [saved.version, { type: "string", pattern: "^[a-f0-9]{64}$" }] }, start: { type: "integer", minimum: 1 }, end: { type: "integer", minimum: 1 }, repository: { type: "string", maxLength: 256 }, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string", maxLength: 256 } }, required: ["checkId", "version"], description: "Read independent check measurements by check and saved version or digest, without a Grader. Returns summary, coverage, freshness and paged sessions. start/end are Unix seconds, end exclusive, at most 365 days. Reuse the returned range and filters with nextCursor. Evidence requires authorized session reads. Missing evidence is not failure." },
] as const;
export type CheckOperation = typeof CHECK_TOOLS[number]["operation"];
export const checkSchema = (tool: typeof CHECK_TOOLS[number]) => ({ type: "object", properties: tool.properties, required: [...tool.required], additionalProperties: false });
function valid(value: unknown, schema: any): boolean {
  if (schema.anyOf) return schema.anyOf.some((s: any) => valid(value, s));
  if (schema.type === "object") return !!value && typeof value === "object" && !Array.isArray(value);
  if (schema.type === "integer") return Number.isSafeInteger(value) && Number(value) >= (schema.minimum ?? 0) && Number(value) <= (schema.maximum ?? Number.MAX_SAFE_INTEGER);
  return typeof value === "string" && value.length >= (schema.minLength ?? 0) && value.length <= (schema.maxLength ?? 512) &&
    (!schema.pattern || new RegExp(schema.pattern).test(value)) && (!schema.enum || schema.enum.includes(value));
}
export async function requestCheck(options: { operation: CheckOperation; args: Record<string, unknown>; key: string; apiBase?: string; fetchImpl?: FetchLike; workspace?: { tenantId: string; teamId: string | null; billingAccountId: string } }): Promise<{ ok: boolean } & Record<string, unknown>> {
  const tool = CHECK_TOOLS.find(t => t.operation === options.operation);
  const args = options.args;
  if (!tool || !args || typeof args !== "object" || Array.isArray(args) || Buffer.byteLength(JSON.stringify(args)) > 48 * 1024 ||
    tool.required.some(k => !(k in args)) || Object.entries(args).some(([k,v]) => !(k in tool.properties) || !valid(v, (tool.properties as Record<string, unknown>)[k])))
    return { ok: false, error: "bad_input", message: "Pass only the fields in this check operation's schema." };
  if (!looksLikeKey(options.key)) return { ok: false, error: "unauthenticated", message: "A workspace ingest key is required." };
  const url = `${resolveEndpoints({ apiBase: options.apiBase }).apiBase}/api/agent/checks/v1/${options.operation}`;
  try {
    const response = await (options.fetchImpl ?? fetch)(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
      headers: { "content-type": "application/json", authorization: `Bearer ${options.key}`, ...(options.workspace ? { "x-codetelemetry-workspace": JSON.stringify(options.workspace) } : {}) }, body: JSON.stringify(args) });
    const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
    if (reader) try { while (true) { const part = await reader.read(); if (part.done) break; bytes += part.value.byteLength; if (bytes > 256 * 1024) throw new Error("response limit"); chunks.push(part.value); } }
    finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!response.ok || body?.ok !== true) return { ok: false, error: typeof body?.error === "string" && /^[a-z_]{1,64}$/.test(body.error) && !body.error.startsWith("cot_") ? body.error : "check_failed", httpStatus: response.status,
      message: "Check request failed. For uncertain submissions, retry with the same idempotency key and input." };
    if (body.config?.contractVersion !== 1) return { ok: false, error: "unsupported_contract", message: "Expected standalone check contract v1." };
    return JSON.parse(scrub(JSON.stringify({ ...body.config, ok: true })));
  } catch { return { ok: false, error: "check_request_uncertain", message: "The response could not be confirmed. Retry a submission with the same idempotency key and input." }; }
}
export const CHECKS_HELP = `checks create|preview|backtest|run|results|cancel|retry --input <json-file>
  Uses CODETELEMETRY_INGEST_KEY; performs no onboarding or telemetry setup.
  Input fields match the corresponding standalone MCP tool. Output is JSON.
  Creation and submissions require an explicit idempotencyKey. No implicit polling or retries.`;
export async function runChecksCommand(args: string[], flags: Record<string, string | boolean>, out: (line: string) => void, fetchImpl?: FetchLike, env: Record<string,string|undefined> = process.env): Promise<number> {
  const operation = args[0] as CheckOperation;
  if (args.length !== 1 || !CHECK_TOOLS.some(t => t.operation === operation) || Object.keys(flags).some(k => !["input", "api-base", "json"].includes(k)) || typeof flags.input !== "string") throw new Error(CHECKS_HELP);
  const fd = fs.openSync(flags.input, "r"); let input: string;
  try {
    const stat = fs.fstatSync(fd); if (!stat.isFile() || stat.size > 48 * 1024) throw new Error("Input must be a regular JSON file of at most 48 KiB.");
    const buffer = Buffer.alloc(48 * 1024 + 1), bytes = fs.readSync(fd, buffer); if (bytes > 48 * 1024) throw new Error("Input exceeds 48 KiB."); input = buffer.subarray(0,bytes).toString("utf8");
  } finally { fs.closeSync(fd); }
  if (flags["api-base"] !== undefined && typeof flags["api-base"] !== "string") throw new Error("--api-base takes a URL.");
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(input); } catch { throw new Error("Input must contain a valid JSON object."); }
  const result = await requestCheck({ operation, args: parsed, key: env.CODETELEMETRY_INGEST_KEY ?? "", apiBase: flags["api-base"] as string | undefined, fetchImpl });
  out(JSON.stringify(result)); return result.ok ? 0 : 1;
}
