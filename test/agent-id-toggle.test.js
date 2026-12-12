"use strict";
const test = require("node:test"), assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");

function buttonsIn(startMarker, endMarker) {
  const a = html.indexOf(startMarker), b = html.indexOf(endMarker, a);
  assert.ok(a >= 0 && b > a, "markers present: " + startMarker);
  const seg = html.slice(a, b);
  return [...seg.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map(m => ({
    attrs: m[1],
    label: m[2].replace(/<[^>]*>/g, "").trim(),
  }));
}

test("top toggle: exactly YAGENT | NFTs | Agent ID | Mining, wired to home/nfts/agentid/mining", () => {
  const btns = buttonsIn('<div class="toggle', "</div>");
  assert.equal(btns.length, 4);
  assert.deepEqual(btns.map(b => b.label), ["YAGENT", "NFTs", "Agent ID", "Mining"]);
  assert.match(btns[0].attrs, /id="yagentbtn"/);
  assert.match(btns[0].attrs, /onclick="go\('home'\)"/);
  assert.match(btns[1].attrs, /id="nftbtn"/);
  assert.match(btns[1].attrs, /onclick="go\('nfts'\)"/);
  assert.match(btns[2].attrs, /id="agentbtn"/);
  assert.match(btns[2].attrs, /onclick="go\('agentid'\)"/);
  assert.match(btns[3].attrs, /id="miningbtn"/);
  assert.match(btns[3].attrs, /onclick="go\('mining'\)"/);
  /* Labels fit on one line: widened pill, no wrapping */
  assert.match(html, /\.toggle\{[^}]*max-width:480px/);
  assert.match(html, /\.toggle button\{[^}]*white-space:nowrap/);
  assert.match(html, /\.toggle\{max-width:640px/);
});

test("bottom nav: exactly the 5 menus, Agent ID and Mining moved out", () => {
  const btns = buttonsIn('<nav class="nav">', "</nav>");
  assert.equal(btns.length, 5);
  assert.deepEqual(btns.map(b => b.label),
    ["Home", "Assets", "Staking", "Age", "Profile"]);
  assert.deepEqual(
    btns.map(b => (b.attrs.match(/data-v="([^"]+)"/) || [])[1]),
    ["home", "assets", "staking", "age", "profile"]);
  assert.ok(!btns.some(b => /agentid|mining/.test(b.attrs)), "no Agent ID/Mining in bottom nav");
  assert.match(html, /\.nav\{grid-template-columns:repeat\(5,1fr\)/);
  assert.ok(!/repeat\([67],1fr\)/.test(html), "no stale 6/7-column nav CSS");
  /* Profile shortcut into Agent ID still exists */
  assert.match(html, /class="agent-shortcut" onclick="go\('agentid'\)"/);
});

/* Load the real go() with a fake DOM and check active-state mapping. */
function loadGo() {
  const mk = (dataset) => {
    const classes = new Set();
    return {
      dataset: dataset || {},
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); },
        contains: c => classes.has(c),
      },
    };
  };
  const views = ["home", "assets", "mining", "staking", "profile", "age", "nfts", "agentid"];
  const viewEls = Object.fromEntries(views.map(v => ["v-" + v, mk()]));
  const navBtns = ["home", "assets", "staking", "age", "profile"]
    .map(v => mk({ v }));
  const toggleBtns = { yagentbtn: mk(), nftbtn: mk(), agentbtn: mk(), miningbtn: mk() };
  const ctx = {
    document: {
      querySelectorAll: (sel) =>
        sel === ".view" ? Object.values(viewEls)
        : sel === ".nav button" ? navBtns : [],
      getElementById: (id) => viewEls[id] || toggleBtns[id] || null,
    },
    window: { scrollTo() {} },
  };
  vm.createContext(ctx);
  const a = html.indexOf("function go(v)");
  const b = html.indexOf('document.getElementById("bal")', a);
  assert.ok(a >= 0 && b > a, "go() found");
  vm.runInContext(html.slice(a, b), ctx);
  const state = () => ({
    view: views.find(v => viewEls["v-" + v].classList.contains("on")),
    nav: navBtns.filter(x => x.classList.contains("act")).map(x => x.dataset.v),
    toggle: Object.keys(toggleBtns)
      .filter(k => toggleBtns[k].classList.contains("act")),
  });
  return { go: ctx.go, state };
}

test("go() active states: home/nfts/agentid/mining/assets", () => {
  const { go, state } = loadGo();
  go("home");
  assert.deepEqual(state(), { view: "home", nav: ["home"], toggle: ["yagentbtn"] });
  go("nfts");
  assert.deepEqual(state(), { view: "nfts", nav: [], toggle: ["nftbtn"] });
  go("agentid");
  assert.deepEqual(state(), { view: "agentid", nav: [], toggle: ["agentbtn"] });
  go("mining");
  assert.deepEqual(state(), { view: "mining", nav: [], toggle: ["miningbtn"] });
  go("assets");
  assert.deepEqual(state(), { view: "assets", nav: ["assets"], toggle: ["yagentbtn"] });
  go("profile");
  assert.deepEqual(state(), { view: "profile", nav: ["profile"], toggle: ["yagentbtn"] });
  /* Profile shortcut lands on Agent ID with only its segment lit */
  go("agentid");
  assert.deepEqual(state(), { view: "agentid", nav: [], toggle: ["agentbtn"] });
});

test("leaving Agent ID via nav or top toggle dismisses the celebration", () => {
  assert.match(html,
    /querySelectorAll\("\.nav button,#yagentbtn,#nftbtn,#miningbtn"\)\.forEach/);
  assert.match(html, /agent-celebration"\);\s*\n\s*if\(box\) box\.classList\.remove\("on"\)/);
});
