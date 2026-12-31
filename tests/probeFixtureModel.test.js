const test = require("node:test");
const assert = require("node:assert/strict");
const { createFixtureModel } = require("../scripts/probe-fixture-model.cjs");
test("loopback fixture rejects credentials and serves at most two synthetic Responses requests", async t => {
  const model = await createFixtureModel();
  t.after(() => model.close());
  assert.match(model.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/fixture-/);
  const post = headers => fetch(model.baseUrl + "/responses", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ model: "fixture-model", stream: true }),
  });
  const bad = await post({ Authorization: "Bearer fixture-only" });
  assert.equal(bad.status, 403); await bad.text();
  for (let i = 0; i < 2; i++) {
    const response = await post({});
    assert.equal(response.status, 200);
    assert.match(await response.text(), /event: response\.completed/);
  }
  const excess = await post({});
  assert.equal(excess.status, 400); await excess.text();
  assert.deepEqual(model.state, { accepted: 2, rejected: 2 });
});
