import assert from "node:assert/strict";
import test from "node:test";

import worker from "../src/index.js";

// Pins the /_meta response this Worker must keep producing from the shared
// worker-meta-kit module. It held before the Worker moved onto the kit.

test("/v1/_meta response is unchanged", async () => {
  const res = await worker.fetch(new Request("https://api.atlas-systems.uk/v1/_meta"), {}, { waitUntil() {} });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "public, max-age=60");
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const body = await res.json();
  assert.equal(body.name, "atlas-api-public");
  assert.equal(body.status, "live");
});
