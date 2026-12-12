"use strict";
const test = require("node:test"), assert = require("node:assert");
const card = require("../api/card.js");
const T = card._test;

const PNG = Buffer.from([
  0x89,0x50,0x4E,0x47,0x0D,0x0A,0x1A,0x0A, // PNG signature
  0,0,0,13,0x49,0x48,0x44,0x52,0,0,0,1,0,0,0,1,8,2,0,0,0,0x90,0x77,0x53,0xDE,
]);
const CODE = "abcdef0123456789ab";
function fakePool(store) {
  return { connect: async () => ({
    release() {},
    async query(sql, params = []) {
      if (/CREATE TABLE/.test(sql)) return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT png FROM agent_cards")) {
        const b = store.get(params[0]);
        return { rows: b ? [{ png: b }] : [] };
      }
      throw new Error("unhandled SQL: " + sql);
    },
  }) };
}
function mockRes() {
  const r = { statusCode: 0, headers: {}, body: null, jsonBody: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.end = (b) => { r.body = b; return r; };
  r.json = (o) => { r.jsonBody = o; return r; };
  return r;
}
function setup(store) { T.setDeps({ pool: fakePool(store) }); }

test("GET /api/card serves the stored PNG with cache headers", async () => {
  const store = new Map([[CODE, PNG]]);
  setup(store);
  const res = mockRes();
  await card({ method: "GET", query: { code: CODE } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "image/png");
  assert.equal(res.headers["content-length"], String(PNG.length));
  assert.match(res.headers["cache-control"] || "", /max-age=31536000/);
  assert.ok(Buffer.isBuffer(res.body) && res.body.equals(PNG), "body is the stored PNG bytes");
});

test("GET /api/card rejects unknown, malformed codes and non-GET", async () => {
  setup(new Map([[CODE, PNG]]));
  const notFound = mockRes();
  await card({ method: "GET", query: { code: "000000000000000000" } }, notFound);
  assert.equal(notFound.statusCode, 404);
  const bad = mockRes();
  await card({ method: "GET", query: { code: "not-a-code" } }, bad);
  assert.equal(bad.statusCode, 404);
  const missing = mockRes();
  await card({ method: "GET", query: {} }, missing);
  assert.equal(missing.statusCode, 404);
  const post = mockRes();
  await card({ method: "POST", query: { code: CODE } }, post);
  assert.equal(post.statusCode, 405);
});
