"use strict";
const test = require("node:test"), assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");

function segment(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end);
  assert.ok(a >= 0 && b > a, "segment markers present: " + start);
  return html.slice(a + start.length, b);
}

/* Load the real history code out of index.html into a stubbed DOM. */
function load(hist) {
  const el = { innerHTML: "" };
  const ctx = {
    console,
    CS: { hist: hist || [] },
    fmt: (n) => Math.round(n).toLocaleString("en-US"),
    saveCalls: 0,
    window: {},
    document: {
      getElementById: (id) => (id === "hist-list" ? el : null),
      querySelectorAll: () => [],
    },
    renderWithdrawHistory() { el.innerHTML = "withdraw"; },
  };
  ctx.save = () => { ctx.saveCalls++; };
  vm.createContext(ctx);
  vm.runInContext(segment("// received-history-start", "// received-history-end"), ctx);
  vm.runInContext(segment("// hist-render-start", "// hist-render-end"), ctx);
  return { ctx, el };
}

const tr = (key, amount, from, createdAt) =>
  ({ key, amount, from_display: from, from_agent_id: "YAGENT-000001", created_at: createdAt });

test("Received filter button exists next to Send in Transaction History", () => {
  const send = html.indexOf('data-f="transfer"');
  const received = html.indexOf('data-f="received"');
  const staking = html.indexOf('data-f="staking"');
  assert.ok(send >= 0 && received > send && staking > received,
    "Received sits between Send and Staking");
  assert.match(html, /data-f="received" onclick="setHistFilter\('received'\)">📥 Received<\/button>/);
});

test("incoming merge categorizes as received with sender, +amount and 📥 icon", () => {
  const { ctx } = load([]);
  ctx.mergeTransferHistory([tr("k2", 20000000, "@Budi_X", 2000), tr("k1", 10000000, "@Ani", 1000)]);
  assert.equal(ctx.CS.hist.length, 2);
  const [newest, older] = ctx.CS.hist;
  assert.equal(newest.cat, "received");
  assert.equal(newest.icon, "📥");
  assert.equal(newest.label, "Received 20,000,000 YAGENT from @Budi_X");
  assert.equal(newest.amount, "+20,000,000 YAGENT");
  assert.equal(newest.key, "transfer-in:k2");
  assert.equal(older.label, "Received 10,000,000 YAGENT from @Ani");
  assert.equal(ctx.histCat(newest), "received");
});

test("legacy transfer-in entries map to Received, outgoing stays Send", () => {
  const legacy = { t: 3000, icon: "✈️", cat: "transfer", key: "transfer-in:old1",
    label: "Received 10,000,000 YAGENT from @OldSender", amount: "+10,000,000 YAGENT" };
  const legacyNoKey = { t: 2000, icon: "✈️", cat: "transfer",
    label: "Received 12,000,000 YAGENT from @NoKey", amount: "+12,000,000 YAGENT" };
  const sent = { t: 4000, icon: "✈️", cat: "transfer",
    label: "Sent 10,000,000 YAGENT to @Budi_X", amount: "-10,000,000 YAGENT" };
  const { ctx, el } = load([sent, legacy, legacyNoKey]);
  assert.equal(ctx.histCat(legacy), "received");
  assert.equal(ctx.histCat(legacyNoKey), "received");
  assert.equal(ctx.histCat(sent), "transfer");

  ctx.window.setHistFilter("received");
  assert.match(el.innerHTML, /Received from @OldSender/);
  assert.match(el.innerHTML, /Received from @NoKey/);
  assert.match(el.innerHTML, /📥/);
  assert.doesNotMatch(el.innerHTML, /Sent 10,000,000/);

  ctx.window.setHistFilter("transfer");
  assert.match(el.innerHTML, /Sent 10,000,000 YAGENT to @Budi_X/);
  assert.doesNotMatch(el.innerHTML, /Received/);

  ctx.window.setHistFilter("all");
  assert.match(el.innerHTML, /Received from @OldSender/);
  assert.match(el.innerHTML, /Sent 10,000,000/);
});

test("re-merge dedupes by key, including duplicates inside one list", () => {
  const { ctx } = load([]);
  const list = [tr("k1", 10000000, "@Ani", 1000), tr("k1", 10000000, "@Ani", 1000)];
  ctx.mergeTransferHistory(list);
  assert.equal(ctx.CS.hist.length, 1);
  ctx.mergeTransferHistory(list);
  ctx.mergeTransferHistory([tr("k1", 10000000, "@Ani", 1000)]);
  assert.equal(ctx.CS.hist.length, 1, "repeated state loads add no duplicates");
});

test("merged history is newest-first even when several arrive at once", () => {
  const local = { t: 2500 * 1000, icon: "⛏️", cat: "mining",
    label: "Mining collected", amount: "+50,000 YAGENT" };
  const { ctx } = load([local]);
  // Server returns incoming transfers newest-first (DESC).
  ctx.mergeTransferHistory([
    tr("k3", 30000000, "@C", 3000),
    tr("k2", 20000000, "@B", 2000),
    tr("k1", 10000000, "@A", 1000),
  ]);
  assert.deepEqual(ctx.CS.hist.map((x) => x.t),
    [3000000, 2500000, 2000000, 1000000]);
  assert.deepEqual(ctx.CS.hist.filter((x) => x.cat === "received").map((x) => x.key),
    ["transfer-in:k3", "transfer-in:k2", "transfer-in:k1"]);
});

test("merge migrates legacy incoming entries in place", () => {
  const legacy = { t: 1000, icon: "✈️", cat: "transfer", key: "transfer-in:old1",
    label: "Received 10,000,000 YAGENT from @Old", amount: "+10,000,000 YAGENT" };
  const { ctx } = load([legacy]);
  ctx.mergeTransferHistory([tr("new1", 10000000, "@New", 2000)]);
  assert.equal(legacy.cat, "received");
  assert.equal(legacy.icon, "📥");
  assert.equal(ctx.CS.hist.length, 2);

  // Migration also persists when the server returns no transfers.
  const legacy2 = { t: 1000, icon: "✈️", cat: "transfer", key: "transfer-in:old2",
    label: "Received 10,000,000 YAGENT from @Old2", amount: "+10,000,000 YAGENT" };
  const second = load([legacy2]);
  second.ctx.mergeTransferHistory([]);
  assert.equal(legacy2.cat, "received");
  assert.equal(legacy2.icon, "📥");
});

test("Received empty state and sender names cannot inject HTML", () => {
  const empty = load([]);
  empty.ctx.window.setHistFilter("received");
  assert.match(empty.el.innerHTML, /No YAGENT received from members yet\./);

  const evil = { t: 1000, icon: "📥", cat: "received", key: "transfer-in:evil",
    label: 'Received 10,000,000 YAGENT from @<img src=x onerror="alert(1)">',
    amount: "+10,000,000 YAGENT" };
  const { ctx, el } = load([evil]);
  ctx.window.setHistFilter("received");
  assert.doesNotMatch(el.innerHTML, /<img/);
  assert.match(el.innerHTML, /&lt;img/);
  assert.match(el.innerHTML, /📥/, "emoji icon still renders");
});
