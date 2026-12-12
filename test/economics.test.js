"use strict";
/* Tone's economics change: minimum stake 500,000, welcome bonus 500,000,
   Genesis Airdrop allocation 44B, staking collect minimum 100.
   Stale bot query params (alloc/rem/welcome at old 100B/2M values) must
   not override the new numbers in the client. */
const test = require("node:test"), assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
const ledger = fs.readFileSync(path.join(__dirname, "../api/ledger.js"), "utf8");

test("server constants: welcome 500k, min stake 500k, stake collect 100", () => {
  assert.match(ledger, /const WELCOME = 500000;/);
  assert.match(ledger, /const MIN_STAKE = 500000;/);
  assert.match(ledger, /const MIN_STAKE_COLLECT = 100;/);
  assert.match(ledger, /const MIN_COLLECT = 10000;/, "mining collect minimum unchanged");
  /* Welcome action returns its amount so the client never hardcodes it. */
  assert.match(ledger, /amount=WELCOME; result=\{amount\};/);
});

test("client minimum stake 500,000 everywhere, no stale 4,000,000", () => {
  assert.match(html, /const MIN_STAKE=500000;/);
  assert.doesNotMatch(html, /4,000,000|(?<!\d)4000000(?!\d)/);
  const strings = html.match(/Minimum stake is 500,000 YAGENT/g) || [];
  assert.ok(strings.length >= 5, "hint/toast strings updated: " + strings.length);
  assert.match(html, /id="stake-min-hint"[^>]*>Minimum stake is 500,000 YAGENT</);
});

test("Genesis card 44B, welcome 500,000, stale params cannot override", () => {
  assert.match(html, /id="alloc">44B YAGENT</);
  assert.match(html, /id="rem">44B YAGENT</);
  assert.match(html, /id="wel">500,000 YAGENT</);
  assert.match(html, /const GENESIS_ALLOC=44000000000, WELCOME_BONUS=500000;/);
  /* Remaining derived from claimed count, clamped to [0, 44B]; the bot's
     rem/alloc/welcome params are not read for these values. */
  assert.match(html, /rem:Math\.max\(0,GENESIS_ALLOC-Math\.max\(0,num\("uc"\)\)\*WELCOME_BONUS\)/);
  assert.match(html, /welcome:WELCOME_BONUS/);
  assert.doesNotMatch(html, /num\("welcome"/);
  assert.doesNotMatch(html, /num\("rem"/);
  assert.doesNotMatch(html, /alloc:100000000000/);
  /* Server state welcome repaints the card. */
  assert.match(html, /if\(st\.welcome\)\{ S\.welcome=st\.welcome;/);
  /* Welcome claim history/pop use the actual server amount. */
  assert.match(html, /const wamt=\(d\.result&&d\.result\.amount\)\|\|S\.welcome/);
  assert.doesNotMatch(html, /Welcome bonus","\+2,000,000/);
});

test("unrelated 2M/100B values untouched", () => {
  assert.match(html, /Rate: 2,000,000 YAGENT = 5 USDT/, "swap rate unchanged");
  assert.match(html, /id="burn-confirm-prize">\+2,000,000 YAGENT</, "NFT Common prize unchanged");
  assert.match(html, /\["2M",2000000\]/, "Lucky Spin prize unchanged");
  assert.match(html, /Global mining across all users · max 100B YAGENT/, "mining cap note unchanged");
  assert.match(html, /const MINE_CAP=100000000000;/, "global mining cap unchanged");
  assert.match(ledger, /\{key:"common",name:"Common",prize:2000000/, "server NFT prize unchanged");
});
