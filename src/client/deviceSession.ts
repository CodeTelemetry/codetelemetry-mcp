// Opt-in personal device flow. Remote responses cannot choose a destination,
// a workspace, a credential store slot or an executable.
import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes,
  randomUUID, sign, type KeyObject,
} from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { buildProbeLog } from "./otlp.ts";
import { nativeDeviceStore, type DeviceStore } from "./deviceStore.ts";

const site = "https://codetelemetry.com";
const ingest = "https://ingest.codetelemetry.com";
const tokenURL = ingest + "/auth/token";
const approvalURL = site + "/activate/grant-v1";
const pollURL = site + "/api/device/token/grant-v1";
const checkURL = site + "/api/connectivity/check";
const workspacePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const installPattern = /^[a-f0-9]{32}$/;
const grantPattern = /^grt_[A-Za-z0-9_-]{24}$/;
const usage = "Usage: device enroll <personal-tenant-id> | device check|forget <personal-tenant-id> <installation>";
const manage = site + "/app/devices";
type Json = Record<string, unknown>;
type Channel = "write" | "status";
type Pair = { write: KeyObject; status: KeyObject };
type Binding = { tenant: string; installation: string };
type Device = Binding & { keys: Pair; grants: Record<Channel, string> };
export type DeviceHost = {
  store: DeviceStore;
  fetch: typeof fetch;
  now(): number;
  sleep(ms: number): Promise<unknown>;
  jitter(): number;
};
export const deviceHost = (): DeviceHost => ({
  store: nativeDeviceStore(), fetch, now: Date.now, sleep: delay, jitter: Math.random,
});

class DeviceError extends Error {}
function requireValid(test: unknown, message = "Unexpected device response. No legacy key was requested."): asserts test {
  if (!test) throw new DeviceError(message);
}
function object(value: unknown): Json {
  requireValid(value && typeof value === "object" && !Array.isArray(value));
  return value as Json;
}
const digest = (value: string) => createHash("sha256").update(value);
const pack = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function slot(binding: Binding) {
  requireValid(workspacePattern.test(binding.tenant) && installPattern.test(binding.installation), usage);
  return digest(JSON.stringify([site, "personal", binding.tenant, binding.installation])).digest("hex");
}
function jwk(key: KeyObject) {
  const { crv, kty, x, y } = createPublicKey(key).export({ format: "jwk" });
  requireValid(crv === "P-256" && kty === "EC" && x && y);
  return { crv, kty, x, y };
}
const fingerprint = (key: KeyObject) => digest(JSON.stringify(jwk(key))).digest("base64url");
function proof(key: KeyObject, subject: string, audience: string, now: number) {
  const iat = Math.floor(now / 1000);
  const message = pack({ typ: "JWT", alg: "ES256" }) + "." + pack({
    iss: subject, sub: subject, aud: audience, iat, exp: iat + 60, jti: randomBytes(20).toString("base64url"),
  });
  const signature = sign("sha256", Buffer.from(message), { key, dsaEncoding: "ieee-p1363" });
  return message + "." + signature.toString("base64url");
}
function encode(device: Device) {
  const der = (k: KeyObject) => k.export({ type: "pkcs8", format: "der" }).toString("base64url");
  return pack({ version: 1, site, tenant: device.tenant, installation: device.installation,
    write: der(device.keys.write), status: der(device.keys.status), grants: device.grants });
}
function open(binding: Binding, store: DeviceStore): Device {
  const data = store.read(slot(binding));
  requireValid(data.length <= 2048);
  const row = object(JSON.parse(Buffer.from(data, "base64url").toString()));
  requireValid(row.version === 1 && row.site === site && row.tenant === binding.tenant && row.installation === binding.installation);
  const key = (value: unknown) => {
    requireValid(typeof value === "string");
    return createPrivateKey({ key: Buffer.from(value, "base64url"), format: "der", type: "pkcs8" });
  };
  const keys = { write: key(row.write), status: key(row.status) };
  requireValid(fingerprint(keys.write) !== fingerprint(keys.status));
  const { write, status } = object(row.grants);
  requireValid(typeof write === "string" && grantPattern.test(write) &&
    typeof status === "string" && grantPattern.test(status) && write !== status);
  return { ...binding, keys, grants: { write, status } };
}

// Check the limit while reading, including for a chunked error response.
async function responseBody(response: Response): Promise<Json> {
  const reader = response.body?.getReader();
  requireValid(reader);
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      requireValid(bytes <= 16384 && chunks.length < 256);
      chunks.push(Buffer.from(part.value));
    }
    return object(JSON.parse(Buffer.concat(chunks).toString()));
  } finally { await reader.cancel().catch(() => {}); }
}

async function send(host: DeviceHost, url: string, payload: unknown, bearer?: string, timeout = 12000) {
  try {
    const form = payload instanceof URLSearchParams;
    const res = await host.fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(timeout),
      headers: { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json",
        ...(bearer ? { Authorization: "Bearer " + bearer } : {}) },
      body: form ? payload : JSON.stringify(payload),
    });
    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel();
      throw new DeviceError("Device service temporarily unavailable. Retry later.");
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new DeviceError("Access refused. Check the device on " + manage);
    }
    return { code: res.status, body: await responseBody(res) };
  } catch (error) {
    if (error instanceof DeviceError) throw error;
    throw new DeviceError("Could not complete the device request. Check connectivity and retry.");
  }
}
function accepted(reply: Awaited<ReturnType<typeof send>>) {
  const { code, body } = reply;
  if (body.error === "clock_skew" || body.error_description === "clock_skew")
    throw new DeviceError("Synchronize the system clock before retrying.");
  requireValid(code === 200 && !body.error, "Device authorization refused. Check your account and " + manage);
  return body;
}
function only(value: unknown, capability: string) {
  return Array.isArray(value) && value.length === 1 && value[0] === capability;
}

async function enroll(tenant: string, host: DeviceHost, show: (s: string) => void): Promise<Binding> {
  const binding = { tenant, installation: randomBytes(16).toString("hex") };
  const id = slot(binding);
  // Prove write, read and removal with random, non-credential data before
  // starting an enrollment. The slot is unique to this new installation.
  const marker = randomBytes(24).toString("hex");
  host.store.write(id, marker);
  requireValid(host.store.read(id) === marker);
  host.store.remove(id);
  const create = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
  const keys = { write: create(), status: create() };
  const label = "Connect " + binding.installation.slice(0, 12);
  const started = host.now();
  const ticket = accepted(await send(host, site + "/api/device/code/grant-v1", {
    client: "connect", label, workspace: "personal", capabilities: ["telemetry:write", "telemetry:status"],
    publicKey: jwk(keys.write), statusPublicKey: jwk(keys.status),
  }));
  const { device_code, user_code, challenge, interval, expires_in } = ticket;
  requireValid(ticket.verification_uri === approvalURL && ticket.proof_audience === pollURL &&
    typeof user_code === "string" && /^[A-F0-9]{4}(-[A-F0-9]{4}){2}$/.test(user_code) &&
    typeof device_code === "string" && device_code.startsWith(user_code + ".") &&
    /^[A-Za-z0-9_-]{32}$/.test(device_code.slice(15)) &&
    typeof challenge === "string" && /^[A-Za-z0-9_-]{32}$/.test(challenge) &&
    typeof interval === "number" && Number.isInteger(interval) && interval >= 5 && interval <= 30 &&
    typeof expires_in === "number" && Number.isInteger(expires_in) && expires_in > interval && expires_in <= 600);
  show("Open " + approvalURL + " and enter " + user_code + " for " + label + ".");
  show("Approve only if both fingerprints match your personal device.");
  show("Send telemetry  " + fingerprint(keys.write));
  show("Check delivery  " + fingerprint(keys.status));
  show("If interrupted after approval, revoke " + label + " at " + manage);
  const deadline = started + expires_in * 1000;
  let pause = interval * 1000;
  for (let attempt = 0; attempt < 120 && host.now() + pause < deadline; attempt++) {
    await host.sleep(pause);
    const remaining = deadline - host.now();
    if (remaining <= 0) break;
    const reply = await send(host, pollURL, {
      device_code, assertion: proof(keys.write, challenge, pollURL, host.now()),
    }, undefined, Math.min(12000, remaining));
    if (reply.code === 400 && reply.body.error === "authorization_pending") continue;
    if (reply.code === 400 && reply.body.error === "slow_down") {
      pause = Math.min(30000, pause + 5000);
      continue;
    }
    const replyBody = accepted(reply);
    const observer = object(replyBody.status_grant);
    const write = replyBody.grant_id, status = observer.grant_id;
    requireValid(host.now() < deadline && replyBody.workspace === tenant && replyBody.audience === "ingest" &&
      observer.audience === "api" && only(replyBody.capabilities, "telemetry:write") &&
      only(observer.capabilities, "telemetry:status") && replyBody.ingest_endpoint === ingest &&
      replyBody.token_endpoint === tokenURL && typeof write === "string" && grantPattern.test(write) &&
      typeof status === "string" && grantPattern.test(status) && status !== write &&
      !["apiKey", "api_key", "access_token", "refresh_token"].some(name => name in replyBody),
    "Device or destination mismatch. Revoke this request at " + manage);
    host.store.write(id, encode({ ...binding, keys, grants: { write, status } }));
    return binding;
  }
  throw new DeviceError("Device code expired. Start a new enrollment.");
}

// Keep both access tokens private to this session. On a new invocation,
// renew from the protected keys. Never cache a failed exchange or retry
// an OTLP send whose outcome is unknown.
export function deviceSession(binding: Binding, host: DeviceHost) {
  const d = open(binding, host.store);
  const expected = { tenantId: d.tenant, teamId: null, billingAccountId: d.tenant };
  const cache = new Map<Channel, { value: string; since: number; refresh: number }>();
  async function access(channel: Channel) {
    const since = host.now();
    const last = cache.get(channel);
    if (last && since >= last.since && since < last.refresh) return last.value;
    const writer = channel === "write";
    const scope = "telemetry:" + channel;
    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: proof(d.keys[channel], d.grants[channel], tokenURL, since),
      workspace: d.tenant, resource: writer ? ingest : site + "/api", scope,
    });
    const result = accepted(await send(host, tokenURL, form));
    const workspace = object(result.workspace);
    const ttl = result.expires_in, value = result.access_token;
    requireValid(workspace.kind === "personal" && workspace.id === d.tenant &&
      result.token_type === "Bearer" && result.scope === scope && !("refresh_token" in result) &&
      typeof ttl === "number" && Number.isInteger(ttl) && ttl > 30 && ttl <= (writer ? 3600 : 900) &&
      typeof value === "string" && value.length <= 4096 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value),
    "Refused a token outside the requested workspace, permission or lifetime.");
    const refresh = since + ttl * 1000 * (0.8 + host.jitter() * 0.1);
    requireValid(host.now() < refresh);
    cache.set(channel, { value, since, refresh });
    return value;
  }
  async function status(probeId?: string) {
    const data = accepted(await send(host, checkURL, { expected, ...(probeId ? { probeId } : { scopeOnly: true }) },
      await access("status")));
    const actual = object(data.scope);
    requireValid(actual.tenantId === d.tenant && actual.teamId === null && actual.billingAccountId === d.tenant &&
      data.budget === null, "Personal workspace verification failed.");
    return data;
  }
  return {
    async probe() {
      try {
        requireValid((await status()).state === "scope_verified");
        const id = randomUUID();
        const sent = await send(host, ingest + "/v1/logs", buildProbeLog(id, host.now()), await access("write"));
        const rejected = object(sent.body.partialSuccess ?? {}).rejectedLogRecords;
        requireValid(sent.code === 200 && !sent.body.error && (rejected === undefined || rejected === 0 || rejected === "0"));
        for (const ms of [15000, 30000, 45000]) {
          await host.sleep(ms);
          const delivery = await status(id);
          if (delivery.state === "connected" && delivery.seen === true) return;
          requireValid(delivery.state === "ingestion_delay");
        }
        throw new DeviceError("Delivery is delayed. Check this installation again later.");
      } catch (error) {
        cache.clear();
        throw error;
      }
    },
  };
}

export async function deviceCommand(args: string[], show: (s: string) => void, host = deviceHost()): Promise<number> {
  const [action, tenant, installation] = args;
  try {
    requireValid(tenant && workspacePattern.test(tenant) && !/^(cot_|cti_|grt_)/i.test(tenant), usage);
    let binding: Binding;
    if (action === "enroll" && args.length === 2) {
      binding = await enroll(tenant, host, show);
      show("Installation " + binding.installation);
      show("Keep the installation ID for device check and device forget.");
    } else {
      requireValid((action === "check" || action === "forget") && args.length === 3 && installPattern.test(installation), usage);
      binding = { tenant, installation };
      if (action === "forget") {
        open(binding, host.store);
        host.store.remove(slot(binding));
        show("Local credentials removed. Revoke the device separately at " + manage);
        return 0;
      }
    }
    await deviceSession(binding, host).probe();
    show("Delivery confirmed. Agent settings are unchanged.");
    return 0;
  } catch (error) {
    show(error instanceof DeviceError ? error.message :
      "Could not use this installation. Check your OS credential store and installation details.");
    return 1;
  }
}
