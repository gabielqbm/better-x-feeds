"use strict";

const ID_RE = /^\d{5,25}$/;
const { DEFAULT_RULES, validateRules } = globalThis.BXF_RULES;
const { describe, STALE_MS, ISSUES_URL } = globalThis.BXF_MESSAGES;

const SYNC_DEFAULTS = { enabled: true, snoozed: {}, applyToTopicTabs: false, adoptNative: true };
const LOCAL_DEFAULTS = {
  catalog: {},
  lastRequest: null,
  requestCount: 0,
  nativeSnoozes: null,
  menuSample: "",
  menuSeenAt: 0,
  health: null,
  rules: null,
  rulesStatus: null,
};
const NATIVE_FRESH_MS = 24 * 60 * 60 * 1000;

const $ = (id) => document.getElementById(id);
let sync = { ...SYNC_DEFAULTS };
let local = { ...LOCAL_DEFAULTS };
let rules = DEFAULT_RULES;

function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const child of children) if (child != null) node.append(child);
  return node;
}

function nativeIds() {
  const n = local.nativeSnoozes;
  if (!n || !Array.isArray(n.ids) || Date.now() - n.at > NATIVE_FRESH_MS) return new Set();
  return new Set(n.ids);
}

function topicName(id) {
  const fromDefaults = rules.defaultTopics.find((t) => t.id === id);
  return (
    sync.snoozed[id] ||
    (local.catalog[id] && local.catalog[id].name) ||
    (fromDefaults && fromDefaults.name) ||
    ""
  ).trim();
}

// ---------- health card ----------

// Decide what the card says, most important first.
function currentState() {
  const count = Object.keys(sync.snoozed).length;
  const plural = count === 1 ? "topic" : "topics";
  if (!sync.enabled) {
    return { level: "off", title: "Off", body: "X's own 24-hour snoozes still work as usual." };
  }
  if (rules.disabled) return describe({ code: "remote-disabled" });

  const h = local.health;
  if (h && Date.now() - h.at < STALE_MS) {
    const d = describe(h);
    if (d.level === "error" || d.level === "warn") return { ...d, body: `${d.body} Last seen ${ago(h.at)}.` };
  }

  const last = local.lastRequest;
  if (!count) {
    return { level: "ok", title: "Ready", body: "Snooze a topic in X's menu, or pick one below, to keep it out of For You." };
  }
  if (!last) {
    return {
      level: "warn",
      title: `${count} ${plural} set, not applied yet`,
      body: "Open x.com/home. The snoozes apply as soon as the For You feed loads.",
    };
  }
  const missing = Object.keys(sync.snoozed).some(
    (id) => !(last.injected || []).includes(id) && !(last.native || []).includes(id)
  );
  if (last.skipped === "paused") {
    return { ...describe({ code: "rejected" }), body: describe({ code: "rejected" }).body + ` Last seen ${ago(last.at)}.` };
  }
  if (missing || (last.skipped && last.skipped !== "topic-tab")) {
    return {
      level: "ok",
      title: `${count} ${plural} snoozed for good`,
      body: `Your latest changes apply to posts loaded from now on (feed last loaded ${ago(last.at)}).`,
    };
  }
  return {
    level: "ok",
    title: "Working",
    body: `${count} ${plural} snoozed for good. Last applied to For You ${ago(last.at)}.`,
  };
}

function renderHealth() {
  const state = currentState();
  $("health").className = `card ${state.level}`;
  $("healthDot").className = `dot ${state.level}`;
  $("healthTitle").textContent = state.title;
  $("healthBody").textContent = state.body;

  const fix = $("healthFix");
  fix.textContent = "";
  for (const line of state.fix || []) fix.append(el("li", { textContent: line }));
  fix.hidden = !(state.fix && state.fix.length) || state.level === "ok";
  $("healthActions").hidden = state.level !== "error" && state.level !== "warn";

  const notice = rules.notice;
  $("notice").hidden = !notice;
  if (notice) {
    $("notice").className = `card notice ${notice.level === "info" ? "" : notice.level}`;
    $("noticeText").textContent = notice.message;
  }

  const rs = local.rulesStatus;
  const fetched = local.rules && local.rules.fetchedAt;
  $("rulesInfo").textContent = fetched
    ? `Rules updated ${ago(fetched)}` + (rs && !rs.ok ? ` (last check failed ${ago(rs.at)}: ${rs.error})` : ".")
    : "Using the rules built into this version" + (rs && rs.error ? ` (update failed: ${rs.error}).` : ".");
}

// ---------- topic lists ----------

function topicRow(id, { name, meta, native }) {
  const input = el("input", { type: "checkbox", checked: sync.snoozed[id] !== undefined });
  input.setAttribute("aria-label", `Always snooze ${name || id}`);
  input.addEventListener("change", () => setSnoozed(id, name, input.checked));
  const label = el("span", {},
    el("span", { className: "name", textContent: name || `Topic ${id}` }),
    native ? el("span", { className: "badge", textContent: "snoozed in X today" }) : null,
    el("span", { className: "meta", textContent: meta })
  );
  return el("li", {}, label, el("label", { className: "switch" }, input, el("span", { className: "track" })));
}

function renderTopics() {
  const native = nativeIds();
  const main = [];
  const more = [];
  const seen = new Set();
  const add = (id, origin) => {
    if (seen.has(id) || !ID_RE.test(id)) return;
    seen.add(id);
    const item = { id, name: topicName(id), origin, native: native.has(id) };
    // Pinned-timeline topics go under "More" unless the user picked them.
    if (origin === "topics" && sync.snoozed[id] === undefined) more.push(item);
    else main.push(item);
  };

  for (const id of Object.keys(sync.snoozed)) add(id, (local.catalog[id] && local.catalog[id].origin) || "manual");
  for (const [id, entry] of Object.entries(local.catalog)) add(id, entry.origin);
  for (const t of rules.defaultTopics) add(t.id, "default");

  const order = { menu: 0, default: 1, learned: 2, native: 3, topics: 4, manual: 5 };
  main.sort(
    (a, b) =>
      (sync.snoozed[b.id] !== undefined) - (sync.snoozed[a.id] !== undefined) ||
      (order[a.origin] ?? 9) - (order[b.origin] ?? 9) ||
      (a.name || "~").localeCompare(b.name || "~")
  );
  more.sort((a, b) => a.name.localeCompare(b.name));

  const metaFor = (t) => {
    if (!t.name && (t.origin === "native" || sync.snoozed[t.id] !== undefined)) {
      return `From X's snooze menu · name unknown · id ${t.id}`;
    }
    if (t.origin === "manual") return `Added by id · ${t.id}`;
    return `id ${t.id}`;
  };

  const list = $("topics");
  list.textContent = "";
  for (const t of main) list.append(topicRow(t.id, { name: t.name, meta: metaFor(t), native: t.native }));
  $("empty").hidden = main.length > 0;

  const moreList = $("moreTopics");
  moreList.textContent = "";
  for (const t of more) moreList.append(topicRow(t.id, { name: t.name, meta: metaFor(t), native: t.native }));
  $("more").hidden = more.length === 0;
  $("moreCount").textContent = more.length ? `(${more.length})` : "";
}

function render() {
  $("enabled").checked = sync.enabled;
  $("applyToTopicTabs").checked = sync.applyToTopicTabs;
  $("adoptNative").checked = sync.adoptNative !== false;
  document.body.classList.toggle("off", !sync.enabled);
  renderHealth();
  renderTopics();
}

// ---------- changes ----------

function changed() {
  $("reloadBar").hidden = false;
}

function setSnoozed(id, name, on) {
  const snoozed = { ...sync.snoozed };
  if (on) snoozed[id] = name || "";
  else delete snoozed[id];
  chrome.storage.sync.set({ snoozed });
  changed();
}

$("enabled").addEventListener("change", (e) => {
  chrome.storage.sync.set({ enabled: e.target.checked });
  changed();
});
$("applyToTopicTabs").addEventListener("change", (e) => {
  chrome.storage.sync.set({ applyToTopicTabs: e.target.checked });
  changed();
});
$("adoptNative").addEventListener("change", (e) => chrome.storage.sync.set({ adoptNative: e.target.checked }));

$("addForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const id = $("addId").value.trim().replace(/^-/, "");
  if (!ID_RE.test(id)) {
    $("addId").setCustomValidity("A topic id is a long number.");
    $("addId").reportValidity();
    return;
  }
  setSnoozed(id, $("addName").value.trim().slice(0, 60), true);
  $("addId").value = "";
  $("addName").value = "";
});
$("addId").addEventListener("input", () => $("addId").setCustomValidity(""));

async function reloadXTabs() {
  const tabs = await chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] });
  for (const tab of tabs) chrome.tabs.reload(tab.id);
  $("reloadBar").hidden = true;
}
$("reload").addEventListener("click", reloadXTabs);
$("healthReload").addEventListener("click", reloadXTabs);

$("forget").addEventListener("click", () => {
  chrome.storage.local.set({ catalog: {}, menuSample: "", menuSeenAt: 0 });
});

async function copyDiagnostics(button, label) {
  const diag = {
    extension: chrome.runtime.getManifest().version,
    userAgent: navigator.userAgent,
    settings: sync,
    health: local.health,
    lastRequest: local.lastRequest,
    requestCount: local.requestCount,
    nativeSnoozes: local.nativeSnoozes,
    rules,
    rulesStatus: local.rulesStatus,
    catalog: local.catalog,
    menuSeenAt: local.menuSeenAt,
    menuSample: local.menuSample,
  };
  try {
    await navigator.clipboard.writeText(JSON.stringify(diag, null, 2));
    button.textContent = "Copied";
  } catch (_) {
    button.textContent = "Copy failed";
  }
  setTimeout(() => (button.textContent = label), 1500);
}
$("copyDiag").addEventListener("click", (e) => copyDiagnostics(e.target, "Copy diagnostics"));
$("healthCopy").addEventListener("click", async (e) => {
  await copyDiagnostics(e.target, "Copy details & report");
  const state = currentState();
  const params = new URLSearchParams({
    title: `${state.title} (v${chrome.runtime.getManifest().version})`,
    body: "What happened:\n\n\nDiagnostics (copied to your clipboard; paste below and remove anything you'd rather not share):\n\n",
  });
  chrome.tabs.create({ url: `${ISSUES_URL}?${params}` });
});

// ---------- load and live updates ----------

async function load() {
  sync = { ...SYNC_DEFAULTS, ...(await chrome.storage.sync.get(SYNC_DEFAULTS)) };
  local = { ...LOCAL_DEFAULTS, ...(await chrome.storage.local.get(LOCAL_DEFAULTS)) };
  rules = validateRules(local.rules) || DEFAULT_RULES;
  render();
}

chrome.storage.onChanged.addListener(load);
load();
setInterval(renderHealth, 30000); // keep "x min ago" fresh
