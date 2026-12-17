// Runs in the extension's isolated world on x.com. It connects the page hook
// (which cannot use extension APIs) to extension storage:
//   storage -> page:  the current configuration
//   page -> storage:  topics seen in X's responses, and what happened to the
//                     last For You request (for the popup's status line)
(() => {
  "use strict";
  const FROM_PAGE = "permanent-snooze:page";
  const FROM_BRIDGE = "permanent-snooze:bridge";
  const CACHE_KEY = "permanent-snooze:config";
  const ID_RE = /^\d{5,25}$/;

  const SYNC_DEFAULTS = { enabled: true, snoozed: {}, applyToTopicTabs: false };

  let currentConfig = null;

  function toPageConfig(sync) {
    return {
      enabled: sync.enabled !== false,
      ids: Object.keys(sync.snoozed || {}).filter((id) => ID_RE.test(id)),
      applyToTopicTabs: sync.applyToTopicTabs === true,
    };
  }

  function pushConfig() {
    if (!currentConfig) return;
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(currentConfig));
    } catch (_) {}
    window.postMessage({ source: FROM_BRIDGE, type: "config", config: currentConfig }, location.origin);
  }

  function loadConfig() {
    chrome.storage.sync.get(SYNC_DEFAULTS, (sync) => {
      currentConfig = toPageConfig(sync);
      pushConfig();
    });
  }

  loadConfig();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync") loadConfig();
  });

  // ---------- learning names from clicks in X's own snooze menu ----------

  let lastToggle = null; // { label, at }

  function rowLabel(control) {
    const stop = control.closest('[role="dialog"], [role="menu"], [data-testid="sheetDialog"]') || document.body;
    let node = control.parentElement;
    while (node && node !== stop) {
      const text = (node.innerText || "").trim();
      if (text) {
        if (text.length <= 60 && !text.includes("\n")) return text;
        return null;
      }
      node = node.parentElement;
    }
    return null;
  }

  document.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const control = target.closest('[role="switch"], input[type="checkbox"], [role="checkbox"]');
      if (!control) return;
      const label = rowLabel(control) || (control.getAttribute("aria-label") || "").trim();
      if (label) lastToggle = { label, at: Date.now() };
    },
    true
  );

  // ---------- messages from the page hook ----------

  let knownNative = null; // every id X itself has sent as snoozed on this page
  let pendingStats = null;
  let statsTimer = null;

  // Catalog writes are read-modify-write, so run them one at a time.
  let catalogQueue = Promise.resolve();
  const RANK = { native: 0, topics: 1, learned: 2, menu: 3 };

  function mergeCatalog(entries, origin) {
    if (!entries.length) return;
    catalogQueue = catalogQueue.then(
      () =>
        new Promise((resolve) => {
          chrome.storage.local.get({ catalog: {} }, ({ catalog }) => {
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
            chrome.storage.local.set({ catalog }, resolve);
          });
        })
    );
  }

  function handleApplied(msg) {
    const native = (Array.isArray(msg.native) ? msg.native : []).map(String).filter((id) => ID_RE.test(id));

    // If X added exactly one new snooze right after the user clicked a toggle
    // in X's menu, that toggle's label is the topic's name.
    if (knownNative && lastToggle && Date.now() - lastToggle.at < 20000) {
      const added = native.filter((id) => !knownNative.has(id));
      if (added.length === 1) {
        mergeCatalog([{ id: added[0], name: lastToggle.label }], "learned");
        lastToggle = null;
      }
    }
    knownNative = new Set([...(knownNative || []), ...native]);
    if (native.length) mergeCatalog(native.map((id) => ({ id, name: "" })), "native");

    // The status line is about For You; ignore untouched pinned topic tabs.
    if (msg.topicTab === true && !(Array.isArray(msg.injected) && msg.injected.length)) return;

    pendingStats = {
      at: Number(msg.at) || Date.now(),
      status: Number(msg.status) || 0,
      injected: (Array.isArray(msg.injected) ? msg.injected : []).map(String),
      native,
      skipped: typeof msg.skipped === "string" ? msg.skipped : null,
      topicTab: msg.topicTab === true,
    };
    clearTimeout(statsTimer);
    statsTimer = setTimeout(() => {
      const stats = pendingStats;
      chrome.storage.local.get({ requestCount: 0 }, ({ requestCount }) => {
        chrome.storage.local.set({
          lastRequest: stats,
          requestCount: requestCount + 1,
          nativeSnoozes: { ids: stats.native, at: stats.at },
        });
      });
    }, 300);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== FROM_PAGE) return;

    if (msg.type === "hello") {
      pushConfig();
    } else if (msg.type === "catalog") {
      const origin = msg.origin === "menu" ? "menu" : "topics";
      const topics = (Array.isArray(msg.topics) ? msg.topics : [])
        .filter((t) => t && ID_RE.test(String(t.id)) && typeof t.name === "string")
        .slice(0, 200)
        .map((t) => ({ id: String(t.id), name: t.name.slice(0, 60) }));
      mergeCatalog(topics, origin);
      if (origin === "menu" && typeof msg.sample === "string") {
        chrome.storage.local.set({ menuSample: msg.sample.slice(0, 6000), menuSeenAt: Date.now() });
      }
    } else if (msg.type === "applied") {
      handleApplied(msg);
    }
  });
})();
