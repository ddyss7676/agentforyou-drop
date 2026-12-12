"use strict";
const test = require("node:test"), assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");

function segment(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end);
  assert.ok(a >= 0 && b > a, "segment markers present: " + start);
  return html.slice(a + start.length, b);
}

/* Load the real history code out of index.html into a stubbed DOM,
   including the real Withdraw renderer. */
function load(hist, whist) {
  const el = { innerHTML: "" };
  const ctx = {
    console,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    CS: { hist: hist || [] },
    fmt: (n) => Math.round(n).toLocaleString("en-US"),
    window: {},
    q: { get: (k) => (k === "whist" ? (whist || "") : null) },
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

const rows = (el) => (el.innerHTML.match(/class="hist-row"/g) || []).length;
const labels = (el) =>
  [...el.innerHTML.matchAll(/class="hist-label"[^>]*>([^<]*)</g)].map((m) => m[1]);
const entry = (t, cat, label) =>
  ({ t, cat, icon: "•", label, amount: "+1 YAGENT" });

test("display limit is 5 and stored history is not trimmed", () => {
  assert.match(html, /const HIST_DISPLAY_LIMIT=5;/);
  const hist = [];
  for (let i = 1; i <= 8; i++) hist.push(entry(i * 1000, "mining", "Mining " + i));
  const storedOrder = hist.map((x) => x.label);
  const { ctx, el } = load(hist);
  ctx.window.setHistFilter("mining");
  assert.equal(rows(el), 5, "only 5 mining rows render");
  assert.deepEqual(labels(el),
    ["Mining 8", "Mining 7", "Mining 6", "Mining 5", "Mining 4"],
    "the 5 newest, newest first, even from shuffled/oldest-first storage");
  assert.equal(ctx.CS.hist.length, 8, "stored entries beyond 5 remain");
  assert.deepEqual(ctx.CS.hist.map((x) => x.label), storedOrder,
    "rendering does not reorder or trim stored history");
});

test("All shows the 5 most recent overall across categories", () => {
  const hist = [
    entry(1000, "mining", "Old mining"),
    entry(9000, "staking", "Newest staking"),
    entry(2000, "nft", "Old nft"),
    entry(8000, "mining", "Mining 8"),
    entry(7000, "purchase", "Purchase 7"),
    entry(3000, "transfer", "Sent old"),
    entry(6000, "staking", "Staking 6"),
    entry(5000, "mining", "Mining 5"),
    entry(4000, "nft", "Nft 4"),
  ];
  const { ctx, el } = load(hist);
  ctx.window.setHistFilter("all");
  assert.equal(rows(el), 5);
  assert.deepEqual(labels(el),
    ["Newest staking", "Mining 8", "Purchase 7", "Staking 6", "Mining 5"]);
  assert.equal(ctx.CS.hist.length, 9);
});

test("every category filter caps at its own 5 newest", () => {
  for (const cat of ["mining", "transfer", "received", "staking", "nft", "purchase"]) {
    const hist = [];
    for (let i = 1; i <= 7; i++) {
      const label = cat === "received"
        ? "Received 10,000,000 YAGENT from @Sender" + i
        : cat + " " + i;
      const e = entry(i * 1000, cat, label);
      if (cat === "received") { e.icon = "📥"; e.key = "transfer-in:k" + i; e.amount = "+10,000,000 YAGENT"; }
      hist.push(e);
    }
    // Noise from another category must not eat this filter's slots.
    hist.push(entry(99000, cat === "mining" ? "staking" : "mining", "noise"));
    const { ctx, el } = load(hist);
    ctx.window.setHistFilter(cat);
    assert.equal(rows(el), 5, cat + " renders exactly 5");
    const shown = labels(el);
    assert.ok(!shown.includes("noise"), cat + " excludes other categories");
    const newest = cat === "received" ? "Received from @Sender7" : cat + " 7";
    const fifth = cat === "received" ? "Received from @Sender3" : cat + " 3";
    assert.equal(shown[0], newest, cat + " newest first");
    assert.equal(shown[4], fifth, cat + " fifth is the 5th newest");
  }
});

test("equal timestamps keep existing relative order", () => {
  const hist = [];
  for (let i = 1; i <= 7; i++) hist.push(entry(5000, "mining", "Same " + i));
  const { ctx, el } = load(hist);
  ctx.window.setHistFilter("mining");
  assert.deepEqual(labels(el), ["Same 1", "Same 2", "Same 3", "Same 4", "Same 5"]);
});

test("Withdraw view shows only the 5 newest withdrawals", () => {
  const wallet = "UQ" + "A".repeat(46);
  const data = [];
  // [amount, wallet, status, createdSec, ?, hash] — shuffled times.
  for (const i of [3, 8, 1, 6, 2, 7, 4, 5])
    data.push([i * 1000000, wallet, "c", 1700000000 + i * 100, 0, ""]);
  const whist = Buffer.from(JSON.stringify(data)).toString("base64url");
  const { ctx, el } = load([], whist);
  ctx.window.setHistFilter("withdraw");
  assert.equal((el.innerHTML.match(/class="wdhist-row"/g) || []).length, 5);
  const amounts = [...el.innerHTML.matchAll(/wdhist-amt">-([\d,]+) YAGENT</g)]
    .map((m) => m[1]);
  assert.deepEqual(amounts,
    ["8,000,000", "7,000,000", "6,000,000", "5,000,000", "4,000,000"],
    "newest 5 withdrawals, newest first");

  const empty = load([], "");
  empty.ctx.window.setHistFilter("withdraw");
  assert.match(empty.el.innerHTML, /No withdrawals yet\./);
});

test("Received dedupe still works with entries beyond the display limit", () => {
  const { ctx, el } = load([]);
  const list = [];
  for (let i = 1; i <= 8; i++)
    list.push({ key: "k" + i, amount: 10000000, from_display: "@Sender" + i,
      from_agent_id: "YAGENT-000001", created_at: i * 1000 });
  ctx.mergeTransferHistory(list);
  assert.equal(ctx.CS.hist.length, 8, "all 8 incoming transfers are stored");

  ctx.window.setHistFilter("received");
  assert.equal(rows(el), 5, "only 5 render");
  assert.deepEqual(labels(el), [
    "Received from @Sender8", "Received from @Sender7", "Received from @Sender6",
    "Received from @Sender5", "Received from @Sender4",
  ]);

  // The 3 hidden entries keep their dedupe keys: re-merging the same
  // server list must not resurrect them as duplicates.
  ctx.mergeTransferHistory(list);
  assert.equal(ctx.CS.hist.length, 8, "re-merge adds no duplicates");
  ctx.window.setHistFilter("received");
  assert.equal(rows(el), 5);
  assert.equal(new Set(labels(el)).size, 5, "no duplicated rows shown");
});
