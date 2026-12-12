"use strict";
const test = require("node:test"), assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");

function segment(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end);
  assert.ok(a >= 0 && b > a, "segment markers present: " + start);
  return html.slice(a + start.length, b);
}

function load(hist) {
  const el = { innerHTML: "" };
  const ctx = {
    console,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    CS: { hist: hist || [], withdrawals: [] },
    fmt: (n) => Math.round(n).toLocaleString("en-US"),
    window: {},
    q: { get: () => null },
    document: {
      getElementById: (id) => (id === "hist-list" ? el : null),
      querySelectorAll: () => [],
    },
  };
  ctx.save = () => {};
  vm.createContext(ctx);
  vm.runInContext(segment("// received-history-start", "// received-history-end"), ctx);
  vm.runInContext(segment("// hist-render-start", "// hist-render-end"), ctx);
  vm.runInContext(segment("// withdraw-history-start", "// withdraw-history-end"), ctx);
  vm.runInContext(segment("// withdraw-render-start", "// withdraw-render-end"), ctx);
  return { ctx, el };
}

const row = (type, amount, meta, created_at) =>
  ({ key: "k-" + type + "-" + created_at, type, amount, meta: meta || {}, created_at });

test("Rewards filter button exists; welcome/age/spin are stored as reward", () => {
  assert.match(html, /data-f="reward" onclick="setHistFilter\('reward'\)">🎁 Rewards<\/button>/);
  assert.doesNotMatch(html, /addHist\("🎁"[^)]*"staking"\)/);
  assert.doesNotMatch(html, /addHist\("🎂"[^)]*"staking"\)/);
  assert.doesNotMatch(html, /addHist\("🎡"[^)]*"staking"\)/);
  assert.match(html, /addHist\("🎁","Welcome bonus".*?"reward"\)/);
});

test("server mapping: staking filter holds ONLY stake/stake_collect/unstake", () => {
  const { ctx, el } = load([]);
  const rows = [
    row("welcome", 500000, {}, 1000),
    row("age", 2000000, {}, 1100),
    row("spin", 50000, {}, 1200),
    row("referral", 500000, {}, 1300),
    row("tap", 300, {}, 1400),
    row("stake", 500000, {}, 1500),
    row("stake_collect", 250, {}, 1600),
    row("unstake", 500000, {}, 1700),
    row("mining_collect", 50000, {}, 1800),
    row("nft_draw", 0, { name: "Common", prize: 2000000 }, 1900),
    row("nft_burn", 2000000, { name: "Common" }, 2000),
    row("hash_buy", 0, { hp: 150, price: 5 }, 2100),
    row("transfer", -10000000, { to_username: "Budi_X" }, 2200),
    row("transfer_in", 10000000, { from_display: "@Ani" }, 2300),
    row("withdraw_reserve", -10000000, {}, 2400),
    row("withdraw_refund", 10000000, {}, 2500),
  ].reverse(); // server sends newest first
  ctx.applyServerHistory(rows, []);
  const byCat = (c) => ctx.CS.hist.filter((x) => ctx.histCat(x) === c);
  assert.deepEqual(byCat("staking").map((x) => x.label),
    ["Unstaked", "Staking profit collected", "Staked"]);
  assert.deepEqual(byCat("reward").map((x) => x.label).sort(),
    ["Lucky Spin", "Referral bonus", "Tap & Earn", "Telegram age reward",
     "Welcome bonus", "Withdraw refunded"]);
  assert.equal(byCat("mining")[0].amount, "+50,000 YAGENT");
  assert.equal(byCat("nft").length, 2);
  assert.equal(byCat("purchase")[0].amount, "5 GRAM");
  assert.equal(byCat("transfer")[0].label, "Sent 10,000,000 YAGENT to @Budi_X");
  assert.equal(byCat("transfer")[0].amount, "-10,000,000 YAGENT");
  assert.equal(byCat("received")[0].label, "Received 10,000,000 YAGENT from @Ani");
  assert.equal(byCat("withdraw")[0].amount, "-10,000,000 YAGENT");

  ctx.window.setHistFilter("staking");
  assert.match(el.innerHTML, /Unstaked/);
  assert.doesNotMatch(el.innerHTML, /Welcome|Lucky Spin|Telegram age/);
  ctx.window.setHistFilter("reward");
  assert.match(el.innerHTML, /Withdraw refunded/);
  assert.doesNotMatch(el.innerHTML, /Staked/);
});

test("legacy local entries miscategorized as staking are reclassified", () => {
  const legacy = [
    { t: 6000, icon: "🎁", cat: "staking", label: "Welcome bonus", amount: "+2,000,000 YAGENT" },
    { t: 5000, icon: "🎂", cat: "staking", label: "Telegram age reward", amount: "+2,000,000 YAGENT" },
    { t: 4000, icon: "🎡", cat: "staking", label: "Lucky Spin", amount: "+50,000 YAGENT" },
    { t: 3000, icon: "🔒", cat: "staking", label: "Staked", amount: "500,000 YAGENT" },
    { t: 2000, icon: "💰", cat: "staking", label: "Staking profit collected", amount: "+250 YAGENT" },
    { t: 1000, icon: "❓", cat: "", label: "Mystery", amount: "+1 YAGENT" },
  ];
  const { ctx, el } = load(legacy);
  assert.deepEqual(legacy.map((x) => ctx.histCat(x)),
    ["reward", "reward", "reward", "staking", "staking", "other"],
    "unknown entries default to other, never staking");
  ctx.window.setHistFilter("staking");
  assert.match(el.innerHTML, /Staked/);
  assert.doesNotMatch(el.innerHTML, /Welcome|Lucky Spin|Telegram age|Mystery/);
  ctx.window.setHistFilter("reward");
  assert.match(el.innerHTML, /Welcome bonus/);
  assert.doesNotMatch(el.innerHTML, /Staked|Mystery/);
});

test("server history replaces local history identically (mini app = web)", () => {
  const localA = [{ t: 1, icon: "🎁", cat: "staking", label: "Welcome bonus", amount: "+2,000,000 YAGENT" }];
  const localB = [{ t: 2, icon: "⛏️", cat: "mining", label: "Mining collected", amount: "+50,000 YAGENT" }];
  const server = [row("stake", 500000, {}, 2000), row("welcome", 500000, {}, 1000)];
  const a = load(localA), b = load(localB);
  a.ctx.applyServerHistory(server, []);
  b.ctx.applyServerHistory(server, []);
  assert.deepEqual(JSON.parse(JSON.stringify(a.ctx.CS.hist)),
    JSON.parse(JSON.stringify(b.ctx.CS.hist)),
    "different local histories converge to the same server history");
  assert.equal(a.ctx.CS.serverHist, true);
  // Re-sync is idempotent, no duplicates.
  a.ctx.applyServerHistory(server, []);
  assert.equal(a.ctx.CS.hist.length, 2);
});

test("withdraw merge: server rows show on web, whist hash wins, no duplicates", () => {
  const { ctx, el } = load([]);
  const wallet = "UQ" + "A".repeat(46);
  const server = [
    { id: "r2", amount: 20000000, wallet, status: "consumed", created_at: 2000, expires_at: 5600 },
    { id: "r1", amount: 10000000, wallet, status: "reserved", created_at: 1000, expires_at: 4600 },
  ];
  // Web version: no whist param at all.
  ctx.applyServerHistory([], server);
  ctx.window.setHistFilter("withdraw");
  assert.match(el.innerHTML, /-20,000,000 YAGENT/);
  assert.match(el.innerHTML, /Processing/, "consumed is Processing, never Confirmed from server alone");
  assert.match(el.innerHTML, /Needs check|Pending/);
  assert.doesNotMatch(el.innerHTML, /Confirmed/);

  // Mini app: bot whist confirms r2 with a hash (EQ form of same wallet).
  const hash = "ab".repeat(32);
  const whist = [[20000000, "EQ" + "A".repeat(46), "c", 2100, 0, hash]];
  const merged = ctx.mergeWithdrawRows(server, whist);
  assert.equal(merged.length, 2, "matched whist row does not duplicate");
  assert.equal(merged[0].code, "c");
  assert.equal(merged[0].hash, hash);
  assert.equal(ctx.withdrawStatusLabel(merged[0].code), "Confirmed");

  // Unmatched whist row (pre-ledger withdraw) still shows.
  const extra = ctx.mergeWithdrawRows(server,
    [[5000000, wallet, "c", 500, 0, hash]]);
  assert.equal(extra.length, 3);
});
