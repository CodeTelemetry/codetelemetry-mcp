import test from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, verify, type JsonWebKey } from "node:crypto";
import { deviceCommand, deviceSession, type DeviceHost } from "../../src/client/deviceSession.ts";
import { nativeDeviceStore } from "../../src/client/deviceStore.ts";

const personal = "synthetic-personal";
const origin = "https://codetelemetry.com";
const gate = "https://ingest.codetelemetry.com";
const issue = gate + "/auth/token";
const poll = origin + "/api/device/token/grant-v1";
const code = "CAFE-0123-BEEF";
const challenge = "x".repeat(32);
const deviceCode = code + "." + "h".repeat(32);
const grant = "grt_" + "a".repeat(24);
const delivery = "grt_" + "b".repeat(24);
const scope = { tenantId: personal, teamId: null, billingAccountId: personal };

function environment() {
  const os = new Map<string, string>(), display: string[] = [], calls: string[] = [];
  let time = 2_000_000_000_000;
  const proofs = new Set<string>(), tokens = new Map<string, string>();
  let pending = true, fault = "", counter = 0, events = 0;
  let keys: Record<string, JsonWebKey> = {};
  const host: DeviceHost = {
    now: () => time, sleep: async ms => { time += ms; }, jitter: () => 0,
    store: {
      write: (k, v) => { os.set(k, v); },
      read(k) { if (!os.has(k)) throw Error("secret-diagnostic"); return os.get(k)!; },
      remove(k) { os.delete(k); },
    },
    async fetch(input, init) {
      const url = String(input);
      calls.push(url);
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal);
      const response = (data: unknown, status = 200) => Response.json(data, { status });
      const token = new Headers(init?.headers).get("authorization")?.slice(7);
      if (fault === "offline") throw Error("secret-diagnostic");
      if (fault === "oversize") return new Response("x".repeat(17000));
      if (fault === "rate") return response({ message: "secret-diagnostic" }, 429);
      function signed(jwt: string, id: string) {
        const [head, body, signature] = jwt.split(".");
        const decode = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString());
        const claims = decode(body);
        assert.equal(decode(head).alg, "ES256");
        assert.equal(claims.iss, id);
        assert.equal(claims.sub, id);
        assert.equal(claims.aud, url);
        assert.equal(claims.iat, Math.floor(time / 1000));
        assert.equal(claims.exp, claims.iat + 60);
        assert.ok(!proofs.has(claims.jti));
        proofs.add(claims.jti);
        const publicKey = createPublicKey({ format: "jwk", key: keys[id] });
        assert.ok(verify("sha256", Buffer.from(head + "." + body), { key: publicKey, dsaEncoding: "ieee-p1363" },
          Buffer.from(signature, "base64url")));
      }
      if (url === issue) {
        if (fault === "revoked") return response({ error: "invalid_grant" }, 400);
        if (fault === "clock") return response({ error: "invalid_grant", error_description: "clock_skew" }, 400);
        assert.ok(init?.body instanceof URLSearchParams);
        const params = Object.fromEntries(init.body);
        assert.equal(params.workspace, personal);
        const write = params.scope === "telemetry:write";
        assert.equal(params.resource, write ? gate : origin + "/api");
        signed(params.assertion, write ? grant : delivery);
        const value = "signed." + counter++ + ".secret-diagnostic";
        tokens.set(params.scope, value);
        return response({ access_token: value, token_type: "Bearer", scope: fault === "scope" ? "other" : params.scope,
          workspace: { id: personal, kind: "personal" }, expires_in: fault === "long" ? 99999 : write ? 3600 : 900 });
      }
      const data = JSON.parse(String(init?.body));
      if (url === origin + "/api/device/code/grant-v1") {
        assert.deepEqual(data.capabilities, ["telemetry:write", "telemetry:status"]);
        assert.notDeepEqual(data.publicKey, data.statusPublicKey);
        assert.equal(data.publicKey.d, undefined);
        assert.equal(data.statusPublicKey.d, undefined);
        keys = { [challenge]: data.publicKey, [grant]: data.publicKey, [delivery]: data.statusPublicKey };
        return response({ user_code: code, device_code: deviceCode, challenge, interval: 5, expires_in: 600,
          verification_uri: fault === "origin" ? "https://example.org" : origin + "/activate/grant-v1", proof_audience: poll });
      }
      if (url === poll) {
        assert.equal(data.device_code, deviceCode);
        signed(data.assertion, challenge);
        if (pending || fault === "pending") {
          pending = false;
          return response({ error: "authorization_pending" }, 400);
        }
        return response({ grant_id: grant, workspace: fault === "workspace" ? "another" : personal, audience: "ingest",
          token_endpoint: fault === "issuer" ? "https://example.org" : issue, ingest_endpoint: gate,
          capabilities: ["telemetry:write"], status_grant: { grant_id: delivery, audience: "api", capabilities: ["telemetry:status"] },
          ...(fault === "legacy" ? { api_key: "secret-diagnostic" } : {}) });
      }
      if (url === origin + "/api/connectivity/check") {
        assert.equal(token, tokens.get("telemetry:status"));
        assert.deepEqual(data.expected, scope);
        return response({ scope: fault === "destination" ? { ...scope, teamId: "wrong" } : scope, budget: null,
          state: data.probeId ? "connected" : "scope_verified", seen: !!data.probeId });
      }
      assert.equal(url, gate + "/v1/logs");
      assert.equal(token, tokens.get("telemetry:write"));
      assert.ok(data.resourceLogs);
      events++;
      return response({});
    },
  };
  return { host, calls, os, proofs, display, tokens,
    get events() { return events; },
    get id() { return display.find(s => s.startsWith("Installation "))!.split(" ")[1]; },
    advance(ms: number) { time += ms; },
    simulate(f: string) { fault = f; },
    run: (...args: string[]) => deviceCommand(args, line => display.push(line), host),
  };
}

test("two proofs, a cold restart, early renewal, local removal and no bearer persistence", async () => {
  const e = environment();
  assert.equal(await e.run("enroll", personal), 0, e.display.join("\n"));
  assert.equal(e.proofs.size, 4);
  assert.equal(e.events, 1);
  assert.equal(e.os.size, 1);
  const persisted = Buffer.from([...e.os.values()][0], "base64url").toString();
  assert.doesNotMatch(persisted, /secret-diagnostic|device_code|access_token|refresh_token/);
  assert.ok(!e.display.join(" ").includes(deviceCode));
  assert.equal(await e.run("check", "different", e.id), 1);
  assert.equal(await e.run("check", personal, e.id), 0);
  assert.equal(e.proofs.size, 6);
  const session = deviceSession({ tenant: personal, installation: e.id }, e.host);
  await session.probe();
  const writer = e.tokens.get("telemetry:write");
  await session.probe();
  assert.equal(e.proofs.size, 8);
  e.advance(800_000);
  await session.probe();
  assert.equal(e.proofs.size, 9);
  assert.equal(e.tokens.get("telemetry:write"), writer);
  e.advance(3600_000);
  await session.probe();
  assert.equal(e.proofs.size, 11);
  assert.notEqual(e.tokens.get("telemetry:write"), writer);
  for (const failure of ["revoked", "clock", "offline", "rate", "scope", "long", "destination"]) {
    e.simulate(failure);
    const before: number = e.events;
    assert.equal(await e.run("check", personal, e.id), 1);
    assert.equal(e.events, before);
    assert.equal(e.os.size, 1);
  }
  e.simulate("");
  assert.equal(await e.run("check", personal, e.id), 0);
  assert.equal(await e.run("forget", personal, e.id), 0);
  assert.equal(e.os.size, 0);
  assert.equal(await e.run("check", personal, e.id), 1);
  assert.doesNotMatch(e.display.join(" "), /secret-diagnostic|grt_|privateKey/);
});

test("no enrollment or plaintext fallback when the store is unavailable", async () => {
  const e = environment();
  e.host.store.write = () => { throw Error("secret-diagnostic"); };
  assert.equal(await e.run("enroll", personal), 1);
  assert.equal(await e.run("enroll", personal, "--api-base"), 1);
  assert.deepEqual(e.calls, []);
  assert.equal(e.os.size, 0);
  assert.doesNotMatch(e.display.join(), /secret-diagnostic/);
});

for (const problem of ["workspace", "issuer", "origin", "pending", "oversize", "legacy"]) {
  test("reject " + problem + " before saving a credential or sending telemetry", async () => {
    const e = environment();
    e.simulate(problem);
    assert.equal(await e.run("enroll", personal), 1);
    assert.equal(e.events, 0);
    assert.equal(e.os.size, 0);
    assert.ok(e.calls.length <= 121);
    assert.ok(e.calls.every(url => url.startsWith(origin + "/api/device/")));
    assert.doesNotMatch(e.display.join(), /secret-diagnostic|example\.org/);
  });
}

test("native stores limit names, keep credentials out of argv, and redact runner errors", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    const slot = "a".repeat(64), secret = "synthetic-secret";
    const seen: string[][] = [];
    const store = nativeDeviceStore(platform, (file, args, input) => {
      seen.push([file, ...args]);
      if (input) assert.ok(input.includes(secret));
      return input ? "" : secret + "\n";
    });
    store.write(slot, secret);
    assert.equal(store.read(slot), secret);
    store.remove(slot);
    assert.equal(seen.length, 4);
    assert.ok(seen.every(row => !row.join().includes(secret)));
    assert.throws(() => store.write(slot, "bad\n" + secret));
    assert.throws(() => store.read("bad"));
    const locked = nativeDeviceStore(platform, () => { throw Error(secret); });
    assert.throws(() => locked.read(slot), err => !String(err).includes(secret));
  }
});
