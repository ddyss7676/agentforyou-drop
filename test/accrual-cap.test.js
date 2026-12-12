"use strict";
/* 24-hour claim cap, client side: ticking displays mirror the server
   (capped at 24h, frozen transition amounts shown as-is), claim-window
   countdown/paused text, staking collect minimum 1,000 vs mining 10,000. */
const test = require("node:test"), assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
const NOW = 1800000000;

function segment(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end, a);
  assert.ok(a >= 0 && b > a, "segment markers present: " + start);
  return html.slice(a + start.length, b);
}

test("claim-window UI exists; staking hint 1,000, mining hint 10,000", () => {
  assert.match(html, /id="mine-claim-window"/);
  assert.match(html, /id="stake-claim-window"/);
  assert.match(html, /Claim within 24:00:00 before earning pauses/);
  assert.match(html, /id="stake-collect-hint"[^>]*>Collect available at 1,000 YAGENT</);
  assert.match(html, /id="mine-collect-hint"[^>]*>Collect available at 10,000 YAGENT</);
  assert.match(html, /Collect at least every 24 hours — mining pauses after 24 hours uncollected/);
  /* Server cap fields are wired through applyServerState. */
  assert.match(html, /mine_frozen_accrued:\(st\.mine_frozen_accrued===undefined\?null:st\.mine_frozen_accrued\)/);
  assert.match(html, /stake_frozen_accrued:\(st\.stake_frozen_accrued===undefined\?null:st\.stake_frozen_accrued\)/);
  assert.match(html, /mine_cap_at:st\.mine_cap_at\|\|0/);
  assert.match(html, /stake_cap_at:st\.stake_cap_at\|\|0/);
  /* Collect gates use the split minimums. */
  assert.match(html, /const MIN_STAKE_COLLECT=1000/);
  assert.match(html, /sa>=MIN_STAKE_COLLECT/);
  assert.match(html, /accrued\(\)\)<MIN_STAKE_COLLECT\)\{ toastErr\("Collect available at 1,000 YAGENT/);
  assert.match(html, /mineAccrued\(\)\)<MIN_COLLECT\)\{ toastErr\("Collect available at 10,000 YAGENT/);
  assert.doesNotMatch(html, /Collect available at 10,000 YAGENT\. You have earned/);
});

/* Load the real accrual-cap client logic with stubbed state/clock. */
function load() {
  const code = segment("// accrual-cap-start", "// accrual-cap-end");
  let nowSec = NOW;
  const ctx = {
    CS: null,
    nowS: () => nowSec,
    lvlOf: (st) => st >= 250000000 ? ["Platinum", 0.002]
      : st >= 50000000 ? ["Gold", 0.0015]
      : st >= 5000000 ? ["Silver", 0.001] : ["Bronze", 0.0005],
    earnRate: () => ctx.__earnRate || 50000,
    __earnRate: 50000,
  };
  vm.createContext(ctx);
  vm.runInContext(code + `
    ;this.__api = {accrued, mineAccrued, claimWindow, miningClaimWindow,
      stakingClaimWindow, ACCRUAL_CAP_SECONDS, MIN_COLLECT, MIN_STAKE_COLLECT};`, ctx);
  return { api: ctx.__api, ctx, setNow: (v) => { nowSec = v; } };
}
const baseCS = (over = {}) => Object.assign({
  st: 5000000, mine_last: NOW - 43200, last_collect: NOW - 43200, stake_ts: NOW - 86400,
  mine_frozen_accrued: null, stake_frozen_accrued: null,
}, over);

test("client accrual caps at 24h and stops growing", () => {
  const { api, ctx, setNow } = load();
  assert.equal(api.ACCRUAL_CAP_SECONDS, 86400);
  assert.equal(api.MIN_COLLECT, 10000);
  assert.equal(api.MIN_STAKE_COLLECT, 1000);
  ctx.CS = baseCS(); // 12h unclaimed
  assert.equal(api.mineAccrued(), 25000);
  assert.equal(api.accrued(), 2500);
  setNow(NOW + 43200); // exactly 24h
  assert.equal(api.mineAccrued(), 50000);
  assert.equal(api.accrued(), 5000);
  setNow(NOW + 3 * 86400); // long past: frozen at the 24h value
  assert.equal(api.mineAccrued(), 50000, "mining display never exceeds server cap");
  assert.equal(api.accrued(), 5000, "staking display never exceeds server cap");
});

test("client frozen transition amounts shown as-is, rate-proof", () => {
  const { api, ctx, setNow } = load();
  ctx.CS = baseCS({ mine_frozen_accrued: 150000, stake_frozen_accrued: 15000,
    st: 250000000 });
  ctx.__earnRate = 75000000; // huge pack bought while paused
  setNow(NOW + 5 * 86400);
  assert.equal(api.mineAccrued(), 150000);
  assert.equal(api.accrued(), 15000);
  assert.equal(api.miningClaimWindow().paused, true);
  assert.equal(api.stakingClaimWindow().paused, true);
  assert.match(api.miningClaimWindow().text, /Paused — claim to resume earning/);
  assert.match(api.stakingClaimWindow().text, /Paused — claim to resume earning/);
});

test("claim-window countdown ticks down, then paused text", () => {
  const { api, ctx, setNow } = load();
  ctx.CS = baseCS({ mine_last: NOW, last_collect: NOW });
  let w = api.miningClaimWindow();
  assert.equal(w.paused, false);
  assert.equal(w.remaining, 86400);
  assert.equal(w.text, "⏳ Claim within 24:00:00 before earning pauses");
  setNow(NOW + 3600 + 61); // 22:58:59 left
  w = api.stakingClaimWindow();
  assert.equal(w.text, "⏳ Claim within 22:58:59 before earning pauses");
  setNow(NOW + 86400); // window closes
  w = api.miningClaimWindow();
  assert.equal(w.paused, true);
  assert.equal(w.remaining, 0);
  assert.match(w.text, /Paused — claim to resume earning/);
  /* No stake: no countdown, plain guidance. */
  ctx.CS = baseCS({ st: 0 });
  assert.equal(api.stakingClaimWindow().text, "Stake YAGENT to start earning profit.");
  assert.equal(api.accrued(), 0);
});
