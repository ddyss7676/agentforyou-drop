"use strict";
const test = require("node:test"), assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");

function segment(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end);
  assert.ok(a >= 0 && b > a, "segment markers present: " + start);
  return html.slice(a + start.length, b);
}

/* Load the real splash script with a fake clock + fake timers. */
function load() {
  let now = 100000;
  const timers = [];
  const classes = new Set();
  const el = {
    attrs: {},
    removed: false,
    classList: { add: (c) => classes.add(c), contains: (c) => classes.has(c) },
    setAttribute(k, v) { this.attrs[k] = v; },
    parentNode: { removeChild(child) { child.removed = true; } },
  };
  const ctx = {
    console,
    window: {},
    document: { getElementById: (id) => (id === "yagent-splash" ? el : null) },
    Date: { now: () => now },
    setTimeout: (fn, ms) => { timers.push({ fn, ms, at: now + ms }); return timers.length; },
  };
  vm.createContext(ctx);
  vm.runInContext(segment("// splash-start", "// splash-end"), ctx);
  const advance = (ms) => {
    now += ms;
    // Fire due timers in schedule order, including ones they schedule.
    for (;;) {
      const due = timers.filter((t) => !t.fired && t.at <= now)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.fired = true;
      due.fn();
    }
  };
  return { ctx, el, classes, timers, advance, setNow: (v) => { now = v; } };
}

test("splash markup: Neon logo hero, wordmark, bar, before app content", () => {
  const splash = html.indexOf('id="yagent-splash"');
  const head = html.indexOf('class="head rise"');
  assert.ok(splash >= 0 && head > splash, "splash is first in body");
  assert.match(html, /class="splash-logo" src="yagent-logo\.png" alt="YAGENT"/);
  assert.match(html, /<div class="splash-word">YAGENT<\/div>/);
  assert.match(html, /Loading your rewards/);
  assert.match(html, /class="splash-bar"><i><\/i>/);
  assert.match(html, /class="splash-ring r1"/);
  assert.match(html, /class="splash-orbit"/);
  assert.match(html, /#yagent-splash\{position:fixed;inset:0;z-index:9999/);
  assert.match(html, /#yagent-splash\.splash-hide\{opacity:0;pointer-events:none\}/);
});

test("animations are transform/opacity only and reduced-motion calms them", () => {
  const css = segment("/* ===== YAGENT loading splash", "</style>");
  for (const name of ["splashFloat", "splashSpin", "splashPulse", "splashBar", "splashDot"])
    assert.match(css, new RegExp("@keyframes " + name), name + " keyframes exist");
  assert.doesNotMatch(css, /@keyframes[^{]*\{[^}]*\b(width|height|top|left|margin)\s*:/,
    "no layout-property keyframes");
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{[\s\S]*?\.splash-logo[^{]*\{animation:none!important\}/,
    "reduced motion disables splash animation");
});

test("hide on ready after the short minimum display, then removed", () => {
  const { ctx, el, classes, advance } = load();
  assert.equal(typeof ctx.window.yagentSplashReady, "function");
  advance(200); // app ready very fast
  ctx.window.yagentSplashReady();
  advance(600); // 800ms total: still inside the 900ms minimum
  assert.ok(!classes.has("splash-hide"), "minimum display respected");
  advance(150); // 950ms: hide fires
  assert.ok(classes.has("splash-hide"), "fades out once ready + minimum met");
  assert.equal(el.attrs["aria-hidden"], "true");
  assert.ok(!el.removed, "still fading, not yet removed");
  advance(500); // removal timer
  assert.ok(el.removed, "removed from DOM after fade");
  // Never reappears / errors on later calls.
  ctx.window.yagentSplashReady();
  advance(5000);
  assert.ok(el.removed);
});

test("ready after minimum hides immediately (no artificial delay)", () => {
  const { ctx, classes, advance } = load();
  advance(1500); // state load took 1.5s
  ctx.window.yagentSplashReady();
  advance(1);
  assert.ok(classes.has("splash-hide"), "hides right away when already past minimum");
});

test("hard fallback hides splash by 2.8s even if ready never fires", () => {
  const { el, classes, advance } = load();
  advance(2700);
  assert.ok(!classes.has("splash-hide"), "still showing before fallback");
  advance(150); // past 2800ms
  assert.ok(classes.has("splash-hide"), "fallback hides a stuck splash");
  advance(500);
  assert.ok(el.removed, "and removes it");
});

test("app signals readiness when initial state load settles", () => {
  assert.match(html, /finally\{ if\(window\.yagentSplashReady\) window\.yagentSplashReady\(\); \}/,
    "init finally-block calls yagentSplashReady (success and failure alike)");
});
