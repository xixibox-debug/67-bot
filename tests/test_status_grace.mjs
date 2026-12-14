// Status online/offline grace: bot heartbeats every 180s, so grace
// (8min) must tolerate jitter + one missed beat without flapping,
// while two missed beats still read offline.
import assert from "node:assert";
import { onRequestGet as statusGet } from "../site/functions/api/status.js";
import { onRequestGet as healthGet, onRequestPost as healthPost } from "../site/functions/api/health.js";
import { onRequestPost as heartbeatPost } from "../site/functions/api/heartbeat.js";

function kvStub(store) {
  return {
    async get(k) { return k in store ? store[k] : null; },
    async put(k, v) { store[k] = v; },
    async delete(k) { delete store[k]; },
  };
}
function envWithAge(ageSec) {
  const meta = { last_seen: Date.now() - ageSec * 1000, guilds: 25, latency_ms: 17 };
  return { STATUS_KV: kvStub({ meta: JSON.stringify(meta), events: "[]" }) };
}

for (const [age, want] of [[116, true], [181, true], [359, true], [479, true], [481, false], [540, false]]) {
  const s = await (await statusGet({ env: envWithAge(age) })).json();
  assert.equal(s.online, want, `status age=${age}s online=${s.online}, want ${want}`);
  const h = await (await healthGet({ env: envWithAge(age) })).json();
  assert.equal(h.online, want, `health age=${age}s online=${h.online}, want ${want}`);
}

// Heartbeat gap classification: 360s (one missed beat) records no
// event; 9min records update; 11min records outage.
async function beatAfterGap(gapSec) {
  const store = {
    meta: JSON.stringify({ last_seen: Date.now() - gapSec * 1000, guilds: 25 }),
    events: "[]",
  };
  const env = { STATUS_KV: kvStub(store), HEARTBEAT_SECRET: "test-secret" };
  const request = { json: async () => ({ secret: "test-secret", guilds: 25, latency_ms: 17 }) };
  const res = await heartbeatPost({ request, env });
  assert.equal(res.status, 200);
  return JSON.parse(store.events);
}
assert.deepEqual(await beatAfterGap(360), [], "360s gap must not record an event");
assert.equal((await beatAfterGap(9 * 60))[0].type, "update");
assert.equal((await beatAfterGap(11 * 60))[0].type, "outage");

console.log("test_status_grace: all passed");
