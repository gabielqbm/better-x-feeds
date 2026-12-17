// End-to-end test against a fake x.com: loads the unpacked extension in
// Chromium, serves stand-in pages and GraphQL responses with Playwright
// routing, and checks what the extension sends and reports.
//
// Run:  xvfb-run -a node test/e2e.cjs      (or plain `node` with a display)
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const os = require("os");
const assert = require("assert/strict");

const EXT = path.resolve(__dirname, "..");
const SHOTS = process.env.SHOTS || path.join(os.tmpdir(), "better-x-feeds-shots");

const MENU_RESPONSE = {
  data: {
    viewer_v2: {
      timeline_filters: {
        items: [
          { __typename: "TimelineFilter", topic_id: "111111111", name: "Política", icon: "politics" },
          { __typename: "TimelineFilter", topic_id: "222222222", display_name: { text: "Esportes" } },
          { __typename: "TimelineFilter", topic_id: "444444444", name: "Criptomoedas" },
        ],
      },
    },
  },
};

const PAGE = `<!doctype html><html><head><title>fake x</title></head><body>
<div role="dialog">
  <div class="row"><span>Vídeos</span><div role="switch" id="sw-videos" style="width:20px;height:20px;background:#ccc"></div></div>
  <div class="row"><span>Criptomoedas</span><div role="switch" id="sw-crypto" style="width:20px;height:20px;background:#ccc"></div></div>
</div>
<script>
  const home = (vars, op = "HomeTimeline") =>
    fetch("https://api.x.com/graphql/ypAW/" + op + "?variables=" + encodeURIComponent(JSON.stringify(vars)) +
      "&features=%7B%22f%22%3Atrue%7D", { headers: { "x-client-transaction-id": "tx" } });
  window.runFeed = async function (nativeIds, op) {
    const topicIds = nativeIds.map((id) => "-" + id);
    // 1. Relay-style GET through fetch (what the current web app uses)
    window.lastStatus = (await home({ count: 20, requestContext: "launch", topicIds }, op)).status;
    // 2. Older POST through XMLHttpRequest
    await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "https://x.com/i/api/graphql/legacy/HomeTimeline");
      xhr.setRequestHeader("content-type", "application/json");
      xhr.onloadend = resolve;
      xhr.send(JSON.stringify({ variables: { count: 20, topicIds }, features: {}, queryId: "legacy" }));
    });
    // 3. POST through fetch with a Request object
    await fetch(new Request("https://x.com/i/api/graphql/legacy2/HomeTimeline", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ variables: { count: 20, topicIds }, queryId: "legacy2" }) }));
    // 4. A pinned topic tab (has a tag), which is left alone by default
    await home({ count: 20, tag: "1925953013547450368" });
  };
  window.openMenu = () => fetch("https://api.x.com/graphql/RRO/snoozeTopicsMenuQuery?variables=%7B%7D").then((r) => r.json());
  window.otherQuery = () => fetch("https://api.x.com/graphql/abc/UserByScreenName?variables=%7B%7D");
</script></body></html>`;

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "bxf-profile-"));
  const context = await chromium.launchPersistentContext(userDir, {
    headless: false,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });

  // --- fake x.com
  const timeline = []; // captured feed requests
  let rejectRewritten = false; // make X refuse requests that carry our ids
  const cors = { "access-control-allow-origin": "https://x.com", "access-control-allow-credentials": "true",
    "access-control-allow-headers": "*", "content-type": "application/json" };
  await context.route(/^https:\/\/(api\.)?x\.com\//, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const op = url.pathname.split("/").pop();
    if (/^Home/.test(op)) {
      const vars = req.method() === "GET"
        ? JSON.parse(url.searchParams.get("variables"))
        : JSON.parse(req.postData()).variables;
      timeline.push({ op, method: req.method(), vars, features: url.searchParams.get("features"),
        tx: req.headers()["x-client-transaction-id"] });
      if (rejectRewritten && (vars.topicIds || []).includes("-111111111")) {
        return route.fulfill({ status: 400, headers: cors, body: '{"errors":[{"message":"bad variables"}]}' });
      }
      return route.fulfill({ status: 200, headers: cors, body: '{"data":{"home":{}}}' });
    }
    if (op === "snoozeTopicsMenuQuery") {
      return route.fulfill({ status: 200, headers: cors, body: JSON.stringify(MENU_RESPONSE) });
    }
    if (url.pathname.includes("/graphql/")) return route.fulfill({ status: 200, headers: cors, body: '{"data":{}}' });
    return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: PAGE });
  });

  // --- extension pages
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).host;
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 360, height: 600 });
  await popup.goto(`chrome-extension://${id}/popup/popup.html`);

  const ids = (r) => (r.vars.topicIds || []).slice().sort();
  const store = (area) => popup.evaluate((a) => chrome.storage[a].get(null), area);
  // Polls an async check in the popup page until it returns true.
  const waitStore = async (fn, what) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (await popup.evaluate(fn)) return;
      await popup.waitForTimeout(100);
    }
    throw new Error("timed out waiting for " + what);
  };
  const badge = () => popup.evaluate(() => chrome.action.getBadgeText({}));
  const waitBadge = async (text) => {
    for (let i = 0; i < 50 && (await badge()) !== text; i++) await popup.waitForTimeout(100);
    assert.equal(await badge(), text, "badge");
  };
  const popupText = () => popup.innerText("body");
  const ok = (msg) => console.log("ok   " + msg);

  // Wait for the first rules check (it fails here: rules.json is not online
  // in this sandbox's view, or is identical to the bundled copy).
  await waitStore(() => chrome.storage.local.get("rulesStatus").then((s) => Boolean(s.rulesStatus)), "rules check");

  // 1. Empty popup
  await popup.reload();
  await popup.waitForSelector("#empty:not([hidden])");
  assert.equal(await popup.isVisible("#reloadBar"), false);
  assert.match(await popupText(), /Ready/);
  await popup.waitForTimeout(300);
  await popup.screenshot({ path: path.join(SHOTS, "1-empty.png") });
  ok("popup shows the empty state; the extension has a background worker");

  // 2. Nothing snoozed: requests are untouched
  const x = await context.newPage();
  await x.goto("https://x.com/home");
  await x.evaluate(() => window.openMenu());
  await x.evaluate(() => window.runFeed([]));
  assert.equal(timeline.length, 4);
  for (const r of timeline) assert.equal(r.vars.topicIds && r.vars.topicIds.length ? "changed" : "unchanged", "unchanged");
  await waitStore(() => chrome.storage.local.get("catalog").then((s) => Object.keys(s.catalog || {}).length === 3), "catalog");
  ok("with nothing snoozed, requests are unchanged; topic list read from X's menu");

  // 3. Snoozing in X's own menu is kept for good, with its name
  await x.click("#sw-videos");
  await x.evaluate(() => window.runFeed(["333333333"]));
  await waitStore(() => chrome.storage.sync.get("snoozed").then((s) => s.snoozed && s.snoozed["333333333"] === "Vídeos"), "adopted snooze");
  timeline.length = 0;
  await x.evaluate(() => window.runFeed([])); // e.g. a day later: X forgot it
  assert.deepEqual(ids(timeline[0]), ["-333333333"], "kept after X forgot it");
  ok("a topic snoozed in X's menu is adopted, named and kept after X's own snooze lapses");

  // 4. Popup changes apply to the open tab without a reload
  const toggle = (name) => popup.locator("li", { hasText: name }).locator("input[type=checkbox]");
  await toggle("Política").check();
  await toggle("Esportes").check();
  await popup.waitForSelector("#reloadBar:not([hidden])");
  await x.waitForTimeout(300);
  timeline.length = 0;
  await x.evaluate(() => window.runFeed(["999999999"]));
  const want = ["-111111111", "-222222222", "-333333333", "-999999999"];
  assert.deepEqual(ids(timeline[0]), want, "fetch GET");
  assert.equal(timeline[0].features, '{"f":true}', "other query parameters untouched");
  assert.equal(timeline[0].tx, "tx", "transaction header kept");
  assert.deepEqual(ids(timeline[1]), want, "XHR POST");
  assert.deepEqual(ids(timeline[2]), want, "fetch POST with Request");
  assert.equal(timeline[3].vars.topicIds, undefined, "pinned topic tab untouched");
  ok("popup changes reach the open tab at once; GET, XHR POST and Request POST carry the ids");

  // 5. Switching a topic off in X's menu switches it off here; a lapse does not
  await waitStore(() => chrome.storage.sync.get("snoozed").then((s) => "999999999" in s.snoozed), "adopted 999");
  await x.click("#sw-videos");
  await x.evaluate(() => window.runFeed(["999999999", "333333333"])); // on in X's menu again
  await x.click("#sw-videos");
  await x.evaluate(() => window.runFeed(["999999999"])); // user switched it off in X's menu
  await waitStore(() => chrome.storage.sync.get("snoozed").then((s) => !("333333333" in s.snoozed)), "unsnooze");
  const s5 = (await store("sync")).snoozed;
  assert.ok("111111111" in s5 && "222222222" in s5 && "999999999" in s5, "others kept");
  ok("switching a topic off in X's menu removes it; lapsed snoozes stay");

  await popup.reload();
  await popup.waitForFunction(() => document.body.innerText.includes("Working"));
  await popup.screenshot({ path: path.join(SHOTS, "2-working.png") });
  ok("popup reports it is working");

  // 6. X refuses the filtered request: the feed still loads, the user is told
  rejectRewritten = true;
  timeline.length = 0;
  await x.reload();
  await x.evaluate(() => window.runFeed([]));
  assert.equal(await x.evaluate(() => window.lastStatus), 200, "page got a working feed");
  assert.ok(ids(timeline[0]).includes("-111111111") && !(timeline[1].vars.topicIds || []).length,
    "rewritten request refused, then X's own request sent");
  assert.ok(!(timeline[2].vars.topicIds || []).length, "rewriting paused for the rest of the page");
  await waitStore(() => chrome.storage.local.get("health").then((s) => s.health && s.health.code === "rejected"), "rejected");
  assert.equal(await x.locator("better-x-feeds-banner").count(), 1, "banner shown on x.com");
  await waitBadge("!");
  await popup.reload();
  await popup.waitForFunction(() => document.body.innerText.includes("X refused the filtered feed"));
  assert.equal(await popup.isVisible("#healthCopy"), true);
  await x.screenshot({ path: path.join(SHOTS, "3-banner.png") });
  await popup.screenshot({ path: path.join(SHOTS, "4-error.png") });
  ok("a refused request falls back to X's own; banner, badge and popup explain it");

  // 7. Recovers on its own once X accepts the requests again
  rejectRewritten = false;
  await x.reload();
  await x.evaluate(() => window.runFeed([]));
  await waitStore(() => chrome.storage.local.get("health").then((s) => s.health.code === "ok"), "recovery");
  await waitBadge("");
  ok("health and badge clear after the next good feed load");

  // 8. A renamed feed operation is still recognized
  timeline.length = 0;
  await x.evaluate(() => window.runFeed([], "HomeTimelineV2"));
  assert.deepEqual(ids(timeline[0]), ["-111111111", "-222222222", "-999999999"]);
  ok("a renamed operation (HomeTimelineV2) is caught by the fallback pattern");

  // 9. Rules updates change behaviour without a new extension version
  await popup.evaluate(() => chrome.storage.local.set({
    rules: { schema: 1, feedOperations: ["ForYouFeed"], feedOperationPattern: "", topicVariable: "mutedTopics",
      negatePrefix: "~", feedTimeoutMs: 2000, notice: { level: "warn", message: "X changed things; fix in progress." } },
  }));
  await x.waitForTimeout(300);
  timeline.length = 0;
  await x.evaluate(() => fetch("https://api.x.com/graphql/z/ForYouFeed?variables=" +
    encodeURIComponent(JSON.stringify({ count: 20 }))));
  await x.evaluate(() => fetch("https://api.x.com/graphql/z/HomeTimelineV2?variables=%7B%7D"));
  // The fake server only logs operations starting with "Home"; read the page's request instead.
  const sent = await x.evaluate(() => performance.getEntriesByType("resource").map((e) => e.name).filter((n) => n.includes("ForYouFeed")).pop());
  const sentVars = JSON.parse(new URL(sent).searchParams.get("variables"));
  assert.deepEqual(sentVars.mutedTopics.sort(), ["~111111111", "~222222222", "~999999999"]);
  assert.equal(timeline.length && timeline[0].vars.topicIds, undefined, "old name no longer rewritten");
  await popup.reload();
  await popup.waitForFunction(() => document.body.innerText.includes("X changed things"));
  ok("rules from storage switch the operation, variable and prefix; maintainer notice shown");

  // 10. Feed request never shows up: reported after the rules' timeout
  await x.reload();
  await x.bringToFront();
  await x.evaluate(() => window.otherQuery());
  await waitStore(() => chrome.storage.local.get("health").then((s) => s.health.code === "feed-not-found"), "feed-not-found");
  const h10 = (await store("local")).health;
  assert.ok(h10.details.graphqlOperationsSeen >= 1);
  ok("a missing feed request is reported with what was seen instead");

  // 11. Maintainer kill switch
  await popup.evaluate(() => chrome.storage.local.set({ rules: { schema: 1, disabled: true } }));
  await x.reload();
  timeline.length = 0;
  await x.evaluate(() => window.runFeed([]));
  assert.deepEqual(ids(timeline[0]), []);
  await popup.bringToFront();
  await popup.reload();
  await popup.waitForFunction(() => document.body.innerText.includes("Paused by the maintainer"));
  ok("the maintainer switch in the rules pauses rewriting and tells the user why");

  // 12. Master switch off
  await popup.evaluate(() => chrome.storage.local.remove("rules"));
  await popup.locator("header .switch input").uncheck();
  await x.reload();
  timeline.length = 0;
  await x.evaluate(() => window.runFeed([]));
  assert.deepEqual(ids(timeline[0]), []);
  await waitBadge("off");
  ok("switching the extension off stops the rewriting and shows 'off' on the icon");

  await context.close();
  console.log(`\nall checks passed; screenshots in ${SHOTS}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
