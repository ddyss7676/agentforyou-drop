"use strict";
const test = require("node:test"), assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
const WALLET = "UQDJOCHOsRM8120NFxy-Ff3-XPZwimBkXLj6aZuGVthX7xOj";
const WALLET_EQ = "EQDJOCHOsRM8120NFxy-Ff3-XPZwimBkXLj6aZuGVthX705m";
const WALLET2 = "UQC3w7H74maV3aDvxIhD3DVLuPM1FTtqNUb2zyeAUiZ5gsRp";
const NOW = 1800000000;

function segment(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end, a);
  assert.ok(a >= 0 && b > a, "segment markers present: " + start);
  return html.slice(a + start.length, b);
}

test("Profile has a Saved GRAM Address card; withdraw address is read-only", () => {
  const profile = html.indexOf('id="v-profile"');
  const card = html.indexOf('id="saved-wallet-card"');
  const age = html.indexOf('id="v-age"');
  assert.ok(profile >= 0 && card > profile && age > card, "card inside Profile view");
  assert.match(html, /💸 Saved GRAM Address/);
  assert.match(html, /Withdrawals can only go to this address\. Changing it locks withdrawals for 24 hours\./);
  assert.match(html, /id="saved-wallet-current"/);
  assert.match(html, /id="saved-wallet-input"[^>]*oninput="savedWalletInputCheck\(\)"/);
  assert.match(html, /id="saved-wallet-save"[^>]*onclick="askSaveWithdrawWallet\(\)"/);
  assert.match(html, /id="saved-wallet-connected"[^>]*onclick="useConnectedWallet\(\)"/);
  assert.match(html, /id="wallet-confirm-modal"[^>]*role="dialog"/);
  assert.match(html, /id="wallet-confirm-addr"/);
  assert.match(html, /id="send-addr"[^>]*readonly/);
  assert.doesNotMatch(html, /id="send-addr"[^>]*oninput=/, "withdraw address not editable");
  assert.match(html, /Saved GRAM address \(withdrawals only go here\)/);
  assert.match(html, /id="send-save-wallet-btn"[^>]*onclick="goSaveWalletFromWithdraw\(\)"/);
  assert.match(html, /id="send-withdraw-btn"[^>]*disabled[^>]*onclick="withdrawYagent\(\)"/);
  /* Server action + state fields are wired through the client. */
  assert.match(html, /ledger\("set_withdraw_wallet",\{wallet:wallet\}\)/);
  assert.match(html, /withdraw_wallet:st\.withdraw_wallet\|\|""/);
  assert.match(html, /withdraw_locked_until:st\.withdraw_locked_until\|\|0/);
  /* CRC-aware validation, not a bare regex, gates the Save button. */
  assert.match(html, /const raw=val\?friendlyToRawClaim\(val\):null/);
});

/* Load the real saved-wallet client logic with a fake DOM. */
function load() {
  const els = {};
  const mk = (id) => {
    const classes = new Set();
    return els[id] = {
      id, textContent: "", innerHTML: "", value: "", disabled: false,
      placeholder: "", style: {},
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); },
        contains: (c) => classes.has(c),
      },
      focus() { this.focused = true; },
    };
  };
  ["saved-wallet-current","saved-wallet-lock","saved-wallet-input",
   "saved-wallet-hint","saved-wallet-save","saved-wallet-copy",
   "saved-wallet-connected","saved-wallet-guest","saved-wallet-input-label",
   "send-addr","send-addr-hint","send-save-wallet-btn","send-withdraw-btn",
   "wallet-confirm-modal","wallet-confirm-title","wallet-confirm-addr",
   "wallet-confirm-warn","wallet-confirm-btn"].forEach(mk);
  const calls = { ledger: [], reward: [], toast: [], go: [] };
  const rawOf = (a) => a === WALLET || a === WALLET_EQ ? "0:abc"
    : a === WALLET2 ? "0:def" : null;
  const ctx = {
    console,
    window: {},
    document: {
      getElementById: (id) => els[id] || null,
      addEventListener() {},
    },
    navigator: {},
    setTimeout: (fn) => { fn(); return 1; },
    CS: { withdraw_wallet: "", withdraw_locked_until: 0 },
    LOGGED_IN: true,
    ledgerReady: true,
    nowS: () => NOW,
    friendlyToRawClaim: rawOf,
    rawToFriendly: () => WALLET,
    fmt: (n) => String(n),
    toast: (t) => calls.toast.push(t),
    toastErr: (t) => calls.toast.push("ERR:" + t),
    rewardPop: (o) => calls.reward.push(o),
    closeSend() { calls.closedSend = true; },
    go: (v) => calls.go.push(v),
    ledger: async (action, extra) => {
      calls.ledger.push([action, extra]);
      ctx.CS.withdraw_wallet = extra.wallet;
      ctx.CS.withdraw_locked_until = ctx.nextLockedUntil || 0;
      return { result: { wallet: extra.wallet,
        locked_until: ctx.nextLockedUntil || 0,
        changed: !!ctx.nextLockedUntil, refunded: ctx.nextRefunded || 0 } };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(segment("// saved-wallet-start", "// saved-wallet-end"), ctx);
  return { ctx, els, calls, paint: ctx.paintWithdrawWallet };
}

test("paint: no saved address blocks withdraw and offers Profile save", () => {
  const { els, paint } = load();
  paint();
  assert.equal(els["saved-wallet-current"].textContent, "No address saved yet");
  assert.equal(els["saved-wallet-save"].disabled, true, "empty input cannot save");
  assert.equal(els["send-withdraw-btn"].disabled, true);
  assert.equal(els["send-save-wallet-btn"].style.display, "block");
  assert.match(els["send-addr-hint"].textContent, /Save a GRAM address in Profile first/);
  els["saved-wallet-input"].value = "UQ" + "A".repeat(46);
  paint();
  assert.equal(els["saved-wallet-save"].disabled, true, "invalid address cannot save");
  assert.match(els["saved-wallet-hint"].textContent, /not a valid GRAM address/);
  els["saved-wallet-input"].value = WALLET;
  paint();
  assert.equal(els["saved-wallet-save"].disabled, false, "valid address can save");
  assert.equal(els["saved-wallet-save"].textContent, "Save address");
});

test("paint: saved address locks the withdraw field; EQ form counts as same", () => {
  const { ctx, els, paint } = load();
  ctx.CS.withdraw_wallet = WALLET;
  paint();
  assert.equal(els["saved-wallet-current"].textContent, WALLET);
  assert.equal(els["send-addr"].value, WALLET);
  assert.equal(els["send-withdraw-btn"].disabled, false);
  assert.equal(els["send-save-wallet-btn"].style.display, "none");
  assert.equal(els["saved-wallet-copy"].style.display, "block");
  els["saved-wallet-input"].value = WALLET_EQ;
  paint();
  assert.match(els["saved-wallet-hint"].textContent, /already your saved address/);
  assert.equal(els["saved-wallet-save"].disabled, true, "same account is not a change");
  els["saved-wallet-input"].value = WALLET2;
  paint();
  assert.equal(els["saved-wallet-save"].disabled, false);
  assert.equal(els["saved-wallet-save"].textContent, "Change address");
  assert.match(els["saved-wallet-hint"].textContent, /lock withdrawals for 24 hours/);
});

test("paint: 24h lock and guest state disable withdraw", () => {
  const { ctx, els, paint } = load();
  ctx.CS.withdraw_wallet = WALLET2;
  ctx.CS.withdraw_locked_until = NOW + 3600;
  paint();
  assert.equal(els["saved-wallet-lock"].style.display, "block");
  assert.match(els["saved-wallet-lock"].textContent, /locked until/);
  assert.equal(els["send-withdraw-btn"].disabled, true);
  assert.match(els["send-addr-hint"].textContent, /locked until/);
  ctx.CS.withdraw_locked_until = NOW - 1;
  paint();
  assert.equal(els["send-withdraw-btn"].disabled, false, "expired lock re-enables");
  ctx.LOGGED_IN = false;
  ctx.CS.withdraw_wallet = "";
  paint();
  assert.equal(els["saved-wallet-input"].disabled, true);
  assert.equal(els["saved-wallet-guest"].style.display, "block");
  assert.equal(els["send-withdraw-btn"].disabled, true);
});

test("confirm dialog: cancel changes nothing, confirm saves via ledger", async () => {
  const { ctx, els, calls, paint } = load();
  paint();
  els["saved-wallet-input"].value = WALLET;
  ctx.window.askSaveWithdrawWallet();
  assert.ok(els["wallet-confirm-modal"].classList.contains("open"));
  assert.equal(els["wallet-confirm-addr"].textContent, WALLET);
  assert.match(els["wallet-confirm-warn"].innerHTML, /only go to this address/);
  ctx.window.closeWalletConfirm();
  assert.equal(calls.ledger.length, 0, "cancel makes no server call");
  ctx.window.askSaveWithdrawWallet();
  await ctx.window.confirmSaveWithdrawWallet();
  assert.deepEqual(calls.ledger, [["set_withdraw_wallet", { wallet: WALLET }]]);
  assert.ok(!els["wallet-confirm-modal"].classList.contains("open"));
  assert.equal(els["saved-wallet-input"].value, "", "input cleared after save");
  assert.equal(calls.reward[0].title, "Address Saved!");
  /* Change flow warns about the 24h lock + pending refund. */
  ctx.nextLockedUntil = NOW + 86400;
  ctx.nextRefunded = 10000000;
  els["saved-wallet-input"].value = WALLET2;
  ctx.window.askSaveWithdrawWallet();
  assert.match(els["wallet-confirm-warn"].innerHTML, /locked for 24 hours/);
  assert.match(els["wallet-confirm-warn"].innerHTML, /cancelled and refunded/);
  await ctx.window.confirmSaveWithdrawWallet();
  assert.equal(calls.reward[1].title, "Address Updated!");
  assert.match(calls.reward[1].sub, /locked for 24 hours/);
  assert.match(calls.reward[1].sub, /refunded: 10000000 YAGENT/);
});
