// `codetelemetry-connect public-sessions …`: read public sessions with no
// sign-in, key or local configuration; the reads never read or send an ingest
// key. publish, unpublish and mine act on YOUR sessions, so they take the key
// from CODETELEMETRY_INGEST_KEY (never from a flag) and send it only to the
// publication routes.
import { sessionPublicationRequest } from "./agent.ts";
import { resolveEndpoints } from "./config.ts";
import { looksLikeKey } from "./keys.ts";
import type { FetchLike } from "./otlp.ts";
import { getPublicSession, listPublicSessions, readPublicSessionEvents, type PublicReadResult } from "./publicSessions.ts";

export const PUBLIC_SESSIONS_HELP = `public-sessions (no sign-in needed):
  codetelemetry-connect public-sessions list [--json]
                         CodeTelemetry's public sample sessions.
  codetelemetry-connect public-sessions show <id> [--json]
                         One sample id or a pub_… id an owner shared.
  codetelemetry-connect public-sessions events <id> [--position N] [--limit N]
                         [--kinds prompt,model,tool] [--cursor C] [--outcome failed|succeeded|not_recorded]
                         [--json]   A page of recorded events (max 50).
  --api-base <url>       Where public sessions are read (default: https://codetelemetry.com)

public-sessions for your own sessions (key in CODETELEMETRY_INGEST_KEY):
  codetelemetry-connect public-sessions publish <session id> --acknowledge-public
                         [--service claude-code|codex|…] [--json]
                         Anyone holding the printed link can then read the session.
                         Publishing it again refreshes its pull requests.
  codetelemetry-connect public-sessions unpublish <pub_… id> [--json]
  codetelemetry-connect public-sessions mine [--json]
                         The sessions you published.`;

type Flags = Record<string, string | boolean>;
const text = (value: unknown) => typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "") : "";
const oneLine = (value: unknown, max = 160) => { const flat = text(value).replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };
const ALLOWED = new Set(["json", "api-base", "position", "limit", "kinds", "cursor", "outcome"]);
const OWNER_ALLOWED: Record<string, Set<string>> = {
  publish: new Set(["json", "api-base", "service", "acknowledge-public"]),
  unpublish: new Set(["json", "api-base"]),
  mine: new Set(["json", "api-base"]),
};
const KEY_ENV = "CODETELEMETRY_INGEST_KEY";
const PUBLIC_ID = /^pub_[A-Za-z0-9_-]{43}$/;
type Env = Record<string, string | undefined>;
type PublicationResult = Awaited<ReturnType<typeof sessionPublicationRequest>>;

function publicationFailure(result: PublicationResult): string {
  if (result.httpStatus === 401) return `The key in ${KEY_ENV} is invalid or revoked.`;
  if (result.httpStatus === 429) return "Too many publication requests; retry in a minute.";
  return result.message ?? (result.httpStatus ? `The publication request returned HTTP ${result.httpStatus}.` : "The publication request failed.");
}

function pullRequestLines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 5).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const pr = entry as Record<string, unknown>;
    const checks = Array.isArray(pr.checks) ? pr.checks as Record<string, unknown>[] : [];
    const latest = checks[0] ? ` · gate ${oneLine(checks[0].result, 12)}` : "";
    return [`  pull request: ${oneLine(pr.ref ?? pr.url, 120)}${latest}`];
  });
}

async function runOwnerCommand(sub: "publish" | "unpublish" | "mine", id: string | undefined, flags: Flags, out: (line: string) => void, fetchImpl: FetchLike | undefined, env: Env): Promise<number> {
  const rogue = Object.keys(flags).find((key) => !OWNER_ALLOWED[sub].has(key));
  if (rogue) throw new Error(`Unknown public-sessions ${sub} option --${rogue}.`);
  if (flags["api-base"] !== undefined && typeof flags["api-base"] !== "string") throw new Error("--api-base takes a URL.");
  const endpoints = resolveEndpoints({ apiBase: flags["api-base"] as string | undefined });
  const json = flags.json === true;
  let url: string;
  let body: Record<string, unknown>;
  if (sub === "publish") {
    if (!id || id.length > 128) throw new Error("Use public-sessions publish <session id> --acknowledge-public.");
    if (flags.service !== undefined && (typeof flags.service !== "string" || !flags.service || flags.service.length > 128)) throw new Error("--service takes a source service, such as claude-code or codex.");
    if (flags["acknowledge-public"] !== true) {
      out("Nothing was published. Publishing lets anyone holding the link read this session's recorded events, after your privacy filter. Add --acknowledge-public to go ahead.");
      return 1;
    }
    url = endpoints.agentPublishSessionUrl;
    body = { sessionId: id, ...(flags.service !== undefined ? { service: flags.service } : {}), acknowledgePublic: true };
  } else if (sub === "unpublish") {
    if (!id || !PUBLIC_ID.test(id)) throw new Error("Use public-sessions unpublish <pub_… id>.");
    url = endpoints.agentUnpublishSessionUrl;
    body = { publicId: id };
  } else {
    url = endpoints.agentPublishedSessionsUrl;
    body = {};
  }
  const key = env[KEY_ENV]?.trim();
  if (!looksLikeKey(key)) { out(`Set ${KEY_ENV} to your ingest key to ${sub === "mine" ? "list your public sessions" : `${sub} a session`}.`); return 1; }
  const result = await sessionPublicationRequest({ key, url, body, fetchImpl });
  if (!result.ok || !result.value) { out(publicationFailure(result)); return 1; }
  const v = result.value;
  if (json) { out(JSON.stringify(v, null, 2)); return 0; }
  if (sub === "publish") {
    out(`Public: ${text(v.pageUrl ?? v.url)}`);
    out(`  id: ${text(v.publicId)}`);
    for (const line of pullRequestLines(v.pullRequests)) out(line);
    out(`  Take it back: codetelemetry-connect public-sessions unpublish ${text(v.publicId)}`);
    return 0;
  }
  if (sub === "unpublish") { out(v.unpublished === true ? "No longer public. Its link stops working on the next read." : "This id was not one of your public sessions."); return v.unpublished === true ? 0 : 1; }
  const publications = Array.isArray(v.publications) ? v.publications as Record<string, unknown>[] : [];
  for (const publication of publications) {
    out(`${text(publication.publicId)}  ${oneLine(publication.sessionId, 70)} · ${text(publication.sourceService ?? publication.service)} · ${text(publication.createdAt ?? publication.publishedAt)}`);
    if (publication.pageUrl ?? publication.url) out(`  ${text(publication.pageUrl ?? publication.url)}`);
  }
  out(`${publications.length} public session${publications.length === 1 ? "" : "s"}.`);
  return 0;
}

function integerFlag(flags: Flags, name: string): number | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d{1,6}$/.test(value)) throw new Error(`--${name} takes a non-negative integer.`);
  return Number(value);
}

function failure(result: PublicReadResult): string {
  if (result.httpStatus === 404) return "No public session has this id.";
  if (result.httpStatus === 429) return "Too many public session reads from this address; retry in a minute.";
  return result.message ?? (result.httpStatus ? `Public session read returned HTTP ${result.httpStatus}.` : "Public session read failed.");
}


export async function runPublicSessionsCommand(args: string[], flags: Flags, out: (line: string) => void, fetchImpl?: FetchLike, env: Env = process.env): Promise<number> {
  if (args[0] === "publish" || args[0] === "unpublish" || args[0] === "mine") return runOwnerCommand(args[0], args[1], flags, out, fetchImpl, env);
  const rogue = Object.keys(flags).find((key) => !ALLOWED.has(key));
  if (rogue) throw new Error(`Unknown public-sessions option --${rogue}.`);
  if (flags["api-base"] !== undefined && typeof flags["api-base"] !== "string") throw new Error("--api-base takes a URL.");
  const apiBase = resolveEndpoints({ apiBase: flags["api-base"] as string | undefined }).apiBase;
  const json = flags.json === true;
  const [sub, id] = args;

  if (sub === "list") {
    const result = await listPublicSessions({ apiBase, fetchImpl });
    if (!result.ok || !result.value) { out(failure(result)); return 1; }
    if (json) { out(JSON.stringify(result.value, null, 2)); return 0; }
    const sessions = Array.isArray(result.value.sessions) ? result.value.sessions as Record<string, unknown>[] : [];
    for (const session of sessions) {
      out(`${text(session.id)}  ${oneLine(session.title, 70)}  · ${text(session.repo)} · ${Number(session.eventCount) || 0} events`);
    }
    out(`${sessions.length} sample sessions. Read one: codetelemetry-connect public-sessions events <id>`);
    return 0;
  }

  if ((sub === "show" || sub === "events") && !id) throw new Error(`Use public-sessions ${sub} <id>.`);

  if (sub === "show") {
    const result = await getPublicSession({ apiBase, id, fetchImpl });
    if (!result.ok || !result.value) { out(failure(result)); return 1; }
    if (json) { out(JSON.stringify(result.value, null, 2)); return 0; }
    const v = result.value;
    out(`${text(v.id)} (${text(v.kind)})`);
    if (v.title) out(`  ${oneLine(v.title)}`);
    if (v.repo) out(`  repo: ${text(v.repo)}`);
    if (v.service) out(`  service: ${text(v.service)}`);
    if (v.publishedAt) out(`  published: ${text(v.publishedAt)}`);
    if (v.state) out(`  state: ${text(v.state)}`);
    if (v.eventCount !== undefined) out(`  events: ${Number(v.eventCount) || 0}`);
    out(`  ${oneLine(v.dataNotice, 400)}`);
    return 0;
  }

  if (sub === "events") {
    const input: Record<string, unknown> = {};
    const position = integerFlag(flags, "position");
    const limit = integerFlag(flags, "limit");
    if (position !== undefined) input.position = position;
    if (limit !== undefined) input.limit = limit;
    if (flags.kinds !== undefined) {
      if (typeof flags.kinds !== "string") throw new Error("--kinds takes a comma-separated list of prompt, model, tool.");
      input.kinds = flags.kinds.split(",").filter(Boolean);
    }
    for (const name of ["cursor", "outcome"]) {
      if (flags[name] === undefined) continue;
      if (typeof flags[name] !== "string") throw new Error(`--${name} takes a value.`);
      input[name] = flags[name];
    }
    const result = await readPublicSessionEvents({ apiBase, id, input, fetchImpl });
    if (!result.ok || !result.value) { out(failure(result)); return 1; }
    if (json) { out(JSON.stringify(result.value, null, 2)); return 0; }
    const v = result.value;
    if (typeof v.state === "string" && v.state !== "ready") { out(`${text(v.state)}: ${oneLine(v.message, 400)}`); return 0; }
    const events = Array.isArray(v.events) ? v.events as Record<string, unknown>[] : [];
    for (const event of events) {
      const outcome = event.ok === false || event.outcome === "failed" ? " ✗" : "";
      out(`#${Number(event.position)} ${text(event.ts ?? event.time)} ${text(event.kind)} ${oneLine(event.label ?? event.name, 40)}${outcome}  ${oneLine(event.detail ?? event.text ?? event.preview)}`);
    }
    if (typeof v.nextPosition === "number") out(`More: --position ${v.nextPosition}`);
    if (typeof v.nextCursor === "string") out(`More: --cursor ${v.nextCursor}`);
    out(oneLine(v.dataNotice, 400));
    return 0;
  }

  throw new Error("Use public-sessions list, show <id>, events <id>, publish <session id>, unpublish <pub_… id> or mine.");
}
