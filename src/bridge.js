// Runs in the extension's isolated world on x.com, after src/rules.js and
// src/messages.js. It connects the page hook (which cannot use extension
// APIs) to extension storage:
//   storage -> page:  settings and rules
//   page -> storage:  topics seen, what happened to each For You request,
//                     problems (shown as a banner here, a badge and in the popup)
// It also keeps whatever the user snoozes in X's own menu, so X's menu works
// as the extension's menu too.
(() => {
  "use strict";
  const FROM_PAGE = "better-x-feeds:page";
  const FROM_BRIDGE = "better-x-feeds:bridge";
  const CACHE_KEY = "better-x-feeds:config";
  const ID_RE = /^\d{5,25}$/;
  const TOGGLE_WINDOW_MS = 2 * 60 * 1000;

  const { DEFAULT_RULES, validateRules } = globalThis.BXF_RULES;
  const { describe } = globalThis.BXF_MESSAGES;

  const SYNC_DEFAULTS = { enabled: true, snoozed: {}, applyToTopicTabs: false, adoptNative: true };

  // ---------- extension connection ----------

  // After the extension is updated or reloaded, this script keeps running in
  // open tabs but can no longer reach extension storage.
  function alive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  async function storage(area, method, arg) {
    if (!alive()) {
      showBanner({ code: "context-lost" });
      return null;
    }
    try {
      return await chrome.storage[area][method](arg);
    } catch (err) {
      if (!alive()) showBanner({ code: "context-lost" });
      else console.warn("[Better X Feeds] storage error", err);
      return null;
    }
  }

  // ---------- settings -> page ----------

  let settings = { ...SYNC_DEFAULTS };
  let rules = DEFAULT_RULES;
  let pageConfig = null;

  function pushConfig() {
    if (!pageConfig) return;
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(pageConfig));
    } catch (_) {}
    window.postMessage({ source: FROM_BRIDGE, type: "config", config: pageConfig }, location.origin);
  }

  async function loadConfig() {
    const sync = await storage("sync", "get", SYNC_DEFAULTS);
    const local = await storage("local", "get", { rules: null });
    if (!sync) return;
    settings = { ...SYNC_DEFAULTS, ...sync };
    rules = (local && validateRules(local.rules)) || DEFAULT_RULES;
    pageConfig = {
      enabled: settings.enabled !== false,
      ids: Object.keys(settings.snoozed || {}).filter((id) => ID_RE.test(id)),
      applyToTopicTabs: settings.applyToTopicTabs === true,
      rules,
    };
    pushConfig();
  }

  loadConfig();
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "sync" || (area === "local" && changes.rules)) loadConfig();
    });
  } catch (_) {}

  // ---------- is the page hook running? ----------

  let connected = false;
  function ping() {
    window.postMessage({ source: FROM_BRIDGE, type: "ping" }, location.origin);
  }
  ping();
  setTimeout(() => {
    if (connected) return;
    ping();
    setTimeout(() => {
      if (!connected) reportHealth({ code: "hook-missing" });
    }, 5000);
  }, 5000);

  // ---------- health ----------

  let lastHealthCode = null;

  async function reportHealth(health) {
    const code = health.code;
    if (code === "ok" && lastHealthCode === "ok") return;
    lastHealthCode = code;
    await storage("local", "set", {
      health: {
        code,
        at: Date.now(),
        status: Number(health.status) || null,
        details: health.details && typeof health.details === "object" ? health.details : null,
        page: location.pathname,
      },
    });
    if (describe({ code }).level === "error") showBanner({ code, status: health.status });
  }

  // ---------- banner on x.com ----------

  const bannersShown = new Set();
  let bannerHost = null;

  function showBanner(health) {
    const text = describe(health);
    if (bannersShown.has(text.code)) return;
    bannersShown.add(text.code);
    const mount = () => {
      if (bannerHost) bannerHost.remove();
      bannerHost = document.createElement("better-x-feeds-banner");
      const root = bannerHost.attachShadow({ mode: "closed" });
      const color = text.level === "error" ? "#f4212e" : "#c77700";
      root.innerHTML = `
        <style>
          .box { position: fixed; left: 16px; bottom: 16px; z-index: 2147483647; max-width: 360px;
            background: #0f1419; color: #e7e9ea; border-left: 4px solid ${color}; border-radius: 10px;
            padding: 12px 14px; font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            box-shadow: 0 6px 24px rgba(0,0,0,.35); }
          b { display: block; font-size: 14px; margin-bottom: 2px; }
          p { margin: 0; color: #c4cbd1; }
          .row { display: flex; justify-content: space-between; align-items: center; margin-top: 8px; gap: 8px; }
          small { color: #8b98a5; }
          button { background: #eff3f4; color: #0f1419; border: 0; border-radius: 999px; padding: 4px 12px;
            font: inherit; font-weight: 600; cursor: pointer; }
        </style>
        <div class="box" role="status">
          <b></b><p></p>
          <div class="row"><small>Better X Feeds · details in the extension's menu</small><button type="button">OK</button></div>
        </div>`;
      root.querySelector("b").textContent = text.title;
      root.querySelector("p").textContent = text.body;
      root.querySelector("button").addEventListener("click", () => bannerHost.remove());
      document.documentElement.append(bannerHost);
      setTimeout(() => bannerHost && bannerHost.remove(), 20000);
    };
    if (document.body) mount();
    else document.addEventListener("DOMContentLoaded", mount, { once: true });
  }

  // ---------- clicks in X's own snooze menu ----------

  let lastToggle = null; // { label, at }

  function rowLabel(control) {
    const stop = control.closest('[role="dialog"], [role="menu"], [data-testid="sheetDialog"]') || document.body;
    let node = control.parentElement;
    while (node && node !== stop) {
      const text = (node.innerText || "").trim();
      if (text) return text.length <= 60 && !text.includes("\n") ? text : null;
      node = node.parentElement;
    }
    return null;
  }

  document.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const control = target && target.closest('[role="switch"], input[type="checkbox"], [role="checkbox"]');
      if (!control) return;
      const label = rowLabel(control) || (control.getAttribute("aria-label") || "").trim();
      lastToggle = { label: label || "", at: Date.now() };
    },
    true
  );

  // ---------- storage writes, one at a time ----------

  let writeQueue = Promise.resolve();
  function queued(task) {
    writeQueue = writeQueue.then(task).catch((err) => console.warn("[Better X Feeds]", err));
    return writeQueue;
  }

  const RANK = { native: 0, topics: 1, learned: 2, menu: 3 };

  function mergeCatalog(entries, origin) {
    if (!entries.length) return;
    queued(async () => {
      const got = await storage("local", "get", { catalog: {} });
      if (!got) return;
      const catalog = got.catalog;
      const now = Date.now();
      for (const { id, name } of entries) {
        const prev = catalog[id];
        if (!prev) {
          catalog[id] = { name: name || "", origin, seenAt: now };
          continue;
        }
        // A better source (X's snooze menu above all) keeps its name.
        const better = !prev.name || (name && RANK[origin] >= RANK[prev.origin]);
        catalog[id] = {
          name: better && name ? name : prev.name,
          origin: better && name ? origin : prev.origin,
          seenAt: now,
        };
      }
      await storage("local", "set", { catalog });
    });
  }

  function updateSnoozed(add, remove) {
    if (!add.length && !remove.length) return;
    queued(async () => {
      const got = await storage("sync", "get", { snoozed: {} });
      const cat = await storage("local", "get", { catalog: {} });
      if (!got) return;
      const snoozed = { ...got.snoozed };
      let changed = false;
      for (const { id, name } of add) {
        if (snoozed[id] === undefined) {
          snoozed[id] = name || (cat && cat.catalog[id] && cat.catalog[id].name) || "";
          changed = true;
        }
      }
      for (const id of remove) {
        if (snoozed[id] !== undefined) {
          delete snoozed[id];
          changed = true;
        }
      }
      if (changed) await storage("sync", "set", { snoozed });
    });
  }

  // ---------- what happened to a feed request ----------

  let lastNative = null; // ids X itself sent on the previous For You request
  let statsTimer = null;

  function handleApplied(msg) {
    const native = (Array.isArray(msg.native) ? msg.native : []).map(String).filter((id) => ID_RE.test(id));
    const injected = (Array.isArray(msg.injected) ? msg.injected : []).map(String);
    const skipped = typeof msg.skipped === "string" ? msg.skipped : null;
    const topicTab = msg.topicTab === true;

    if (!topicTab) {
      const toggledRecently = lastToggle && Date.now() - lastToggle.at < TOGGLE_WINDOW_MS;
      const added = lastNative ? native.filter((id) => !lastNative.includes(id)) : [];
      const removed = lastNative ? lastNative.filter((id) => !native.includes(id)) : [];

      // Name a newly snoozed topic after the toggle the user just clicked.
      let learnedName = "";
      if (toggledRecently && added.length === 1 && lastToggle.label) {
        learnedName = lastToggle.label;
        mergeCatalog([{ id: added[0], name: learnedName }], "learned");
      }
      // One click explains one change.
      const toggleUsedForAdd = toggledRecently && added.length > 0;
      if (native.length) mergeCatalog(native.map((id) => ({ id, name: "" })), "native");

      if (settings.adoptNative !== false) {
        // Anything snoozed in X's menu is kept for good...
        const adopt = native.map((id) => ({ id, name: added.length === 1 && id === added[0] ? learnedName : "" }));
        // ...and switching it off there (a click, then X stops sending it)
        // switches it off here. A 24-hour snooze that simply expires does not.
        const unsnooze = toggledRecently && !toggleUsedForAdd ? removed : [];
        updateSnoozed(adopt, unsnooze);
      }
      if (toggleUsedForAdd || (toggledRecently && removed.length)) lastToggle = null;
      lastNative = native;
    }

    // Health: a For You request went through as configured.
    if (skipped === "remote-disabled") reportHealth({ code: "remote-disabled" });
    else if (!topicTab && skipped !== "paused" && skipped !== "no-config" && msg.status >= 200 && msg.status < 300) {
      reportHealth({ code: "ok" });
    }

    // The status line in the popup is about For You.
    if (topicTab && !injected.length) return;
    const stats = { at: Number(msg.at) || Date.now(), status: Number(msg.status) || 0, injected, native, skipped, topicTab };
    clearTimeout(statsTimer);
    statsTimer = setTimeout(async () => {
      const got = await storage("local", "get", { requestCount: 0 });
      if (!got) return;
      await storage("local", "set", {
        lastRequest: stats,
        requestCount: got.requestCount + 1,
        nativeSnoozes: { ids: stats.native, at: stats.at },
      });
    }, 300);
  }

  // ---------- messages from the page hook ----------

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== FROM_PAGE) return;
    connected = true;

    if (msg.type === "hello") {
      pushConfig();
    } else if (msg.type === "catalog") {
      const origin = msg.origin === "menu" ? "menu" : "topics";
      const topics = (Array.isArray(msg.topics) ? msg.topics : [])
        .filter((t) => t && ID_RE.test(String(t.id)) && typeof t.name === "string")
        .slice(0, 200)
        .map((t) => ({ id: String(t.id), name: t.name.slice(0, 60) }));
      mergeCatalog(topics, origin);
      if (origin === "menu" && typeof msg.sample === "string" && msg.sample) {
        storage("local", "set", { menuSample: msg.sample.slice(0, 6000), menuSeenAt: Date.now() });
      }
    } else if (msg.type === "applied") {
      handleApplied(msg);
    } else if (msg.type === "health") {
      if (msg.code === "feed-not-found" || msg.code === "rejected") {
        reportHealth({ code: msg.code, status: msg.status, details: msg.details });
      }
    }
  });
})();
