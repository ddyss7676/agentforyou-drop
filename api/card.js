"use strict";
/* Serve a hosted Agent ID card PNG: GET /api/card?code=<18 hex chars>.
   The PNG is rendered client-side and uploaded via the ledger's
   card_upload action; this endpoint only ever serves bytes that were
   uploaded that way, by code — no user data is exposed (the code is
   unguessable and the image itself is meant to be shared). */
const crypto = require("crypto");

let pool = null, deps = {};
function config() {
  return { databaseUrl: process.env.DATABASE_URL || process.env.POSTGRES_URL || "" };
}
function getPool() {
  if (deps.pool) return deps.pool;
  if (pool) return pool;
  const { Pool } = require("pg");
  pool = new Pool({ connectionString: config().databaseUrl, max: 3,
    ssl: /sslmode=disable/.test(config().databaseUrl) ? false : { rejectUnauthorized: false } });
  return pool;
}
async function handle(req) {
  if (!config().databaseUrl && !deps.pool)
    return { status: 503, body: Buffer.from("ledger not configured") };
  const code = String((req.query && req.query.code) || "");
  if (!/^[0-9a-f]{18}$/.test(code))
    return { status: 404, body: Buffer.from("card not found") };
  const client = await getPool().connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS agent_cards(
      telegram_id BIGINT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      png BYTEA NOT NULL,
      updated_at BIGINT NOT NULL)`);
    const row = (await client.query(
      "SELECT png FROM agent_cards WHERE code=$1", [code])).rows[0];
    if (!row || !row.png)
      return { status: 404, body: Buffer.from("card not found") };
    return { status: 200, body: Buffer.isBuffer(row.png) ? row.png : Buffer.from(row.png) };
  } finally {
    client.release();
  }
}

module.exports = async (req, res) => {
  if (req.method !== "GET")
    return res.status(405).json({ ok: false, error: "method_not_allowed", message: "Use GET." });
  try {
    const out = await handle(req);
    if (out.status === 200) {
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Content-Length", String(out.body.length));
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.setHeader("Content-Disposition", 'inline; filename="yagent-agent-id-card.png"');
      return res.status(200).end(out.body);
    }
    res.setHeader("Cache-Control", "no-store");
    return res.status(out.status).end(out.body);
  } catch (e) {
    return res.status(500).json({ ok: false, error: "card_error", message: "Could not load the card." });
  }
};
module.exports._test = { handle, config, setDeps(d) { deps = d || {}; } };
