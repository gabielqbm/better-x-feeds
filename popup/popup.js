"use strict";

const ID_RE = /^\d{5,25}$/;
const SYNC_DEFAULTS = { enabled: true, snoozed: {}, applyToTopicTabs: false };
const LOCAL_DEFAULTS = {
  catalog: {},
  lastRequest: null,
  requestCount: 0,
  nativeSnoozes: null,
  menuSample: "",
  menuSeenAt: 0,
};
const NATIVE_FRESH_MS = 24 * 60 * 60 * 1000;

const $ = (id) => document.getElementById(id);
let sync = { ...SYNC_DEFAULTS };
let local = { ...LOCAL_DEFAULTS };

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
  return (sync.snoozed[id] || (local.catalog[id] && local.catalog[id].name) || "").trim();
}

// ---------- status line ----------

function renderStatus() {
  const box = $("status");
  box.textContent = "";
  const count = Object.keys(sync.snoozed).length;
  const last = local.lastRequest;
  let dot = "";
  let text;

  if (!sync.enabled) {
    text = el("span", {}, el("b", { textContent: "Off." }), " X's own 24-hour snoozes still work as usual.");
  } else if (!count) {
    text = el("span", {}, "Choose topics below to keep them out of For You.");
  } else if (!last) {
    dot = "warn";
    text = el("span", {}, el("b", { textContent: `${count} topic${count > 1 ? "s" : ""} set.` }),
      " Not applied yet: open or reload x.com/home.");
  } else if (last.status && (last.status < 200 || last.status >= 300)) {
    dot = "bad";
    text = el("span", {}, el("b", { textContent: `X answered HTTP ${last.status}` }),
      ` to the last For You request (${ago(last.at)}). If this keeps happening, turn the extension off and report it.`);
  } else if (last.skipped === "topic-tab") {
    dot = "warn";
    text = el("span", {}, `Last feed load (${ago(last.at)}) was a pinned topic tab, which is left alone.`);
  } else if (
    last.skipped ||
    Object.keys(sync.snoozed).some((id) => !(last.injected || []).includes(id) && !(last.native || []).includes(id))
  ) {
    dot = "warn";
    text = el("span", {}, el("b", { textContent: "Reload x.com to apply." }),
      ` Your settings changed after the last For You load (${ago(last.at)}).`);
  } else {
    dot = "ok";
    const applied = (last.injected || []).length;
    text = el("span", {}, el("b", { textContent: `Working.` }),
      ` ${count} topic${count > 1 ? "s" : ""} snoozed for good; last applied to For You ${ago(last.at)}` +
      (applied ? "." : " (X already had them snoozed)."));
  }
  if (dot) box.append(el("span", { className: `dot ${dot}` }));
  box.append(text);
}

// ---------- topic lists ----------

function topicRow(id, { name, meta, native }) {
  const input = el("input", { type: "checkbox", checked: Boolean(sync.snoozed[id]) });
  input.setAttribute("aria-label", `Always snooze ${name || id}`);
  input.addEventListener("change", () => setSnoozed(id, name, input.checked));
  const label = el("span", {},
    el("span", { className: "name", textContent: name || `Topic ${id}` }),
    native ? el("span", { className: "badge", textContent: "snoozed by X today" }) : null,
    el("span", { className: "meta", textContent: meta })
  );
  return el("li", {}, label, el("label", { className: "switch" }, input, el("span", { className: "track" })));
}

function renderTopics() {
  const native = nativeIds();
  const main = [];
  const more = [];
  const seen = new Set();

  for (const [id, entry] of Object.entries(local.catalog)) {
    if (!ID_RE.test(id)) continue;
    seen.add(id);
    const item = { id, name: topicName(id), origin: entry.origin, native: native.has(id) };
    // Pinned-timeline topics go under "More" unless the user picked them.
    if (entry.origin === "topics" && !sync.snoozed[id]) more.push(item);
    else main.push(item);
  }
  for (const id of Object.keys(sync.snoozed)) {
    if (!seen.has(id)) main.push({ id, name: topicName(id), origin: "manual", native: native.has(id) });
  }

  const order = { menu: 0, learned: 1, native: 2, topics: 3, manual: 4 };
  const byName = (a, b) =>
    (order[a.origin] ?? 9) - (order[b.origin] ?? 9) || (a.name || "~").localeCompare(b.name || "~");
  main.sort(byName);
  more.sort((a, b) => a.name.localeCompare(b.name));

  const metaFor = (t) => {
    if (t.origin === "native" && !t.name) return "Seen in X's snooze list; name unknown";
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
  document.body.classList.toggle("off", !sync.enabled);
  renderStatus();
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

$("reload").addEventListener("click", async () => {
  const tabs = await chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] });
  for (const tab of tabs) chrome.tabs.reload(tab.id);
  $("reloadBar").hidden = true;
});

$("forget").addEventListener("click", () => {
  chrome.storage.local.set({ catalog: {}, menuSample: "", menuSeenAt: 0 });
});

$("copyDiag").addEventListener("click", async () => {
  const diag = {
    extension: chrome.runtime.getManifest().version,
    userAgent: navigator.userAgent,
    settings: sync,
    lastRequest: local.lastRequest,
    requestCount: local.requestCount,
    nativeSnoozes: local.nativeSnoozes,
    catalog: local.catalog,
    menuSeenAt: local.menuSeenAt,
    menuSample: local.menuSample,
  };
  await navigator.clipboard.writeText(JSON.stringify(diag, null, 2));
  $("copyDiag").textContent = "Copied";
  setTimeout(() => ($("copyDiag").textContent = "Copy diagnostics"), 1500);
});

// ---------- load and live updates ----------

function load() {
  chrome.storage.sync.get(SYNC_DEFAULTS, (s) => {
    sync = { ...SYNC_DEFAULTS, ...s };
    chrome.storage.local.get(LOCAL_DEFAULTS, (l) => {
      local = { ...LOCAL_DEFAULTS, ...l };
      render();
    });
  });
}

chrome.storage.onChanged.addListener(load);
load();
