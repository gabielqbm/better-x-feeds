// End-to-end test against a fake x.com: loads the unpacked extension in
// Chromium, serves stand-in pages and GraphQL responses with Playwright
// routing, and checks what the extension sends.
//
// Run:  xvfb-run -a node test/e2e.cjs      (or plain `node` with a display)
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const assert = require("assert/strict");

const EXT = path.resolve(__dirname, "..");
const SHOTS = process.env.SHOTS || path.join(os.tmpdir(), "permanent-snooze-shots");

// Chromium derives an unpacked extension's id from its absolute path.
function extensionId(dir) {
  const hash = crypto.createHash("sha256").update(dir).digest("hex").slice(0, 32);
  return [...hash].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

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
  <div class="row"><span>Vídeos</span><div role="switch" id="sw-videos" aria-checked="false" style="width:20px;height:20px;background:#ccc"></div></div>
</div>
<script>
  window.runFeed = async function (nativeIds) {
    const topicIds = nativeIds.map((id) => "-" + id);
    // 1. Relay-style GET through fetch (what the current web app uses)
    const vars = { count: 20, requestContext: "launch", topicIds };
    await fetch("https://api.x.com/graphql/ypAW/HomeTimeline?variables=" +
      encodeURIComponent(JSON.stringify(vars)) + "&features=%7B%22f%22%3Atrue%7D",
      { headers: { "x-client-transaction-id": "tx" } });
    // 2. Older POST through XMLHttpRequest
    await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "https://x.com/i/api/graphql/legacy/HomeTimeline");
      xhr.setRequestHeader("content-type", "application/json");
      xhr.onloadend = resolve;
      xhr.send(JSON.stringify({ variables: { count: 20 }, features: {}, queryId: "legacy" }));
    });
    // 3. POST through fetch with a Request object
    await fetch(new Request("https://x.com/i/api/graphql/legacy2/HomeTimeline", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ variables: { count: 20, topicIds }, queryId: "legacy2" }) }));
    // 4. A pinned topic tab (has a tag), which is left alone by default
    await fetch("https://api.x.com/graphql/ypAW/HomeTimeline?variables=" +
      encodeURIComponent(JSON.stringify({ count: 20, tag: "1925953013547450368" })));
  };
  window.openMenu = () => fetch("https://api.x.com/graphql/RRO/snoozeTopicsMenuQuery?variables=%7B%7D").then((r) => r.json());
</script></body></html>`;

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-profile-"));
  const context = await chromium.launchPersistentContext(userDir, {
    headless: false,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });

  const timeline = []; // captured HomeTimeline requests
  const cors = { "access-control-allow-origin": "https://x.com", "access-control-allow-credentials": "true",
    "access-control-allow-headers": "*", "content-type": "application/json" };
  await context.route(/^https:\/\/(api\.)?x\.com\//, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (url.pathname.endsWith("/HomeTimeline")) {
      const vars = req.method() === "GET"
        ? JSON.parse(url.searchParams.get("variables"))
        : JSON.parse(req.postData()).variables;
      timeline.push({ method: req.method(), path: url.pathname, vars, features: url.searchParams.get("features"),
        tx: req.headers()["x-client-transaction-id"] });
      return route.fulfill({ status: 200, headers: cors, body: '{"data":{}}' });
    }
    if (url.pathname.endsWith("/snoozeTopicsMenuQuery")) {
      return route.fulfill({ status: 200, headers: cors, body: JSON.stringify(MENU_RESPONSE) });
    }
    return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: PAGE });
  });

  const id = extensionId(EXT);
  const popupUrl = `chrome-extension://${id}/popup/popup.html`;
  const ids = (r) => (r.vars.topicIds || []).slice().sort();

  // --- 1. Empty popup
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 360, height: 560 });
  await popup.goto(popupUrl);
  await popup.waitForSelector("#empty:not([hidden])");
  assert.equal(await popup.isVisible("#reloadBar"), false);
  await popup.waitForTimeout(300);
  await popup.screenshot({ path: path.join(SHOTS, "1-empty.png") });
  console.log("ok   popup shows the empty state");

  // --- 2. Nothing chosen yet: requests pass through untouched
  const x = await context.newPage();
  await x.goto("https://x.com/home");
  await x.evaluate(() => window.openMenu());
  await x.evaluate(() => window.runFeed(["999999999"]));
  assert.equal(timeline.length, 4);
  assert.deepEqual(ids(timeline[0]), ["-999999999"]);
  assert.deepEqual(ids(timeline[1]), []);
  console.log("ok   with no topics chosen, requests are unchanged");

  // --- 3. Learn a name from a click in X's menu + the next request
  await x.click("#sw-videos");
  timeline.length = 0;
  await x.evaluate(() => window.runFeed(["999999999", "333333333"]));
  await popup.waitForFunction(() => document.body.innerText.includes("Vídeos"));
  await popup.waitForFunction(() => document.body.innerText.includes("Política") && document.body.innerText.includes("Esportes"));
  console.log("ok   topic names read from the snooze menu response and learned from a click");

  // --- 4. Choose topics in the popup
  const toggle = (name) => popup.locator("li", { hasText: name }).locator("input[type=checkbox]");
  await toggle("Política").check();
  await toggle("Esportes").check();
  await toggle("Vídeos").check();
  await popup.waitForSelector("#reloadBar:not([hidden])");
  const stored = await popup.evaluate(() => new Promise((r) => chrome.storage.sync.get(null, r)));
  assert.deepEqual(Object.keys(stored.snoozed).sort(), ["111111111", "222222222", "333333333"]);
  console.log("ok   choices saved to synced storage");

  // --- 5. Reload x.com: every For You request carries the snoozes
  timeline.length = 0;
  await x.reload();
  await x.evaluate(() => window.runFeed(["999999999"]));
  assert.equal(timeline.length, 4);
  const want = ["-111111111", "-222222222", "-333333333", "-999999999"];
  assert.deepEqual(ids(timeline[0]), want, "fetch GET");
  assert.equal(timeline[0].features, '{"f":true}', "other query parameters untouched");
  assert.equal(timeline[0].tx, "tx", "transaction header kept");
  assert.equal(timeline[0].vars.count, 20);
  assert.deepEqual(ids(timeline[1]), want.filter((v) => v !== "-999999999"), "XHR POST");
  assert.deepEqual(ids(timeline[2]), want, "fetch POST with Request");
  assert.equal(timeline[3].vars.topicIds, undefined, "pinned topic tab untouched");
  console.log("ok   fetch GET, XHR POST and fetch Request POST all carry the snoozed ids; topic tab untouched");

  await popup.reload();
  await popup.waitForFunction(() => document.body.innerText.includes("Working."));
  await popup.screenshot({ path: path.join(SHOTS, "2-working.png") });
  console.log("ok   popup reports it is working");

  // --- 6. Master switch off: back to X's own behaviour
  await popup.locator("header .switch input").uncheck();
  timeline.length = 0;
  await x.reload();
  await x.evaluate(() => window.runFeed([]));
  assert.deepEqual(ids(timeline[0]), []);
  console.log("ok   switching the extension off stops the rewriting");

  await context.close();
  console.log(`\nall checks passed; screenshots in ${SHOTS}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
