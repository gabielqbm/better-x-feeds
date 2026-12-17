// Runs in the page's own JavaScript world (MAIN) at document_start, before
// x.com's code. It wraps fetch and XMLHttpRequest so that every For You
// request (GraphQL "HomeTimeline") carries the user's permanently snoozed
// topics.
//
// How X's snooze works: the web app keeps snoozes on the client and sends
// them as negated ids in the `topicIds` variable of HomeTimeline, e.g.
// ["-1925952771733262336"]. The 24-hour limit only exists in the web app's
// memory, so adding the ids ourselves keeps them snoozed for as long as we
// want. X's anti-bot header (x-client-transaction-id) is derived from the
// method and URL path only, so changing the variables does not break it.
(() => {
  "use strict";
  if (window.__permanentSnoozeInstalled) return;
  window.__permanentSnoozeInstalled = true;

  const FROM_PAGE = "permanent-snooze:page";
  const FROM_BRIDGE = "permanent-snooze:bridge";
  const CACHE_KEY = "permanent-snooze:config";
  const ID_RE = /^\d{5,25}$/;

  // ---------- configuration ----------

  function sanitize(raw) {
    if (!raw || typeof raw !== "object") return null;
    const ids = Array.isArray(raw.ids)
      ? raw.ids.map(String).map((s) => s.replace(/^-/, "")).filter((s) => ID_RE.test(s))
      : [];
    return {
      enabled: raw.enabled !== false,
      ids: [...new Set(ids)],
      applyToTopicTabs: raw.applyToTopicTabs === true,
    };
  }

  // A copy kept in x.com's localStorage by the bridge, so the first request
  // of a page load can be rewritten without waiting for extension storage.
  let config = null;
  try {
    config = sanitize(JSON.parse(localStorage.getItem(CACHE_KEY) || "null"));
  } catch (_) {}

  let markReady;
  const ready = new Promise((resolve) => (markReady = resolve));
  if (config) markReady();
  setTimeout(() => markReady(), 1500); // never hold the feed for long

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== FROM_BRIDGE) return;
    if (data.type === "config") {
      const next = sanitize(data.config);
      if (next) {
        config = next;
        markReady();
      }
    }
  });

  function post(type, payload) {
    try {
      window.postMessage({ source: FROM_PAGE, type, ...payload }, location.origin);
    } catch (_) {}
  }
  post("hello", {});

  // ---------- request rewriting ----------

  function operationName(url) {
    const m = /\/graphql\/[^/]+\/([A-Za-z0-9_]+)$/.exec(url.pathname);
    return m ? m[1] : null;
  }

  // Mutates `vars` and returns what happened, for the popup's status line.
  function applySnoozes(vars) {
    const existing = Array.isArray(vars.topicIds) ? vars.topicIds.map(String) : [];
    const native = existing.filter((s) => s.startsWith("-")).map((s) => s.slice(1));
    const report = { native, injected: [], skipped: null, topicTab: Boolean(vars.tag) };

    if (!config) report.skipped = "no-config";
    else if (!config.enabled) report.skipped = "disabled";
    else if (!config.ids.length) report.skipped = "no-topics";
    else if (vars.tag && !config.applyToTopicTabs) report.skipped = "topic-tab";
    if (report.skipped) return report;

    const merged = new Set(existing);
    for (const id of config.ids) {
      if (!merged.has("-" + id)) report.injected.push(id);
      merged.add("-" + id);
    }
    vars.topicIds = [...merged];
    return report;
  }

  // GET: variables live in the query string. Only that parameter is
  // re-encoded; the others are left byte-for-byte as X wrote them.
  function rewriteUrl(urlString) {
    const url = new URL(urlString, location.href);
    const raw = url.searchParams.get("variables");
    if (raw == null) return { url: urlString, report: null };
    const vars = JSON.parse(raw);
    const report = applySnoozes(vars);
    if (!report.injected.length) return { url: urlString, report };
    const parts = url.search.replace(/^\?/, "").split("&").map((part) =>
      part.startsWith("variables=") ? "variables=" + encodeURIComponent(JSON.stringify(vars)) : part
    );
    url.search = "?" + parts.join("&");
    return { url: url.toString(), report };
  }

  // POST (older endpoint): variables live in the JSON body.
  function rewriteBody(bodyText) {
    const body = JSON.parse(bodyText);
    if (!body || typeof body !== "object") return { body: bodyText, report: null };
    if (!body.variables || typeof body.variables !== "object") body.variables = {};
    const report = applySnoozes(body.variables);
    if (!report.injected.length) return { body: bodyText, report };
    return { body: JSON.stringify(body), report };
  }

  function reportApplied(report, status) {
    if (!report) return;
    post("applied", {
      at: Date.now(),
      status,
      injected: report.injected,
      native: report.native,
      skipped: report.skipped,
      topicTab: report.topicTab,
    });
  }

  // ---------- learning topic names ----------

  const NAME_KEYS = ["name", "display_name", "title", "label", "topic_name", "text", "tab_label"];
  const ID_KEYS = ["topic_id", "tag", "rest_id", "id_str", "id", "filter_id", "value"];

  function textOf(value) {
    if (typeof value === "string") return value.trim();
    if (value && typeof value === "object" && typeof value.text === "string") return value.text.trim();
    return "";
  }

  // The exact response shape is not documented, so walk it and collect any
  // object that pairs a numeric id with a short human-readable name.
  function harvest(json) {
    const found = new Map();
    const stack = [json];
    let visited = 0;
    while (stack.length && visited < 20000) {
      const node = stack.pop();
      visited++;
      if (!node || typeof node !== "object") continue;
      if (Array.isArray(node)) {
        for (const child of node) stack.push(child);
        continue;
      }
      let id = null;
      for (const key of ID_KEYS) {
        const v = node[key];
        if ((typeof v === "string" || typeof v === "number") && ID_RE.test(String(v))) {
          id = String(v);
          break;
        }
      }
      if (id && !found.has(id)) {
        for (const key of NAME_KEYS) {
          const name = textOf(node[key]);
          if (name && name.length <= 60 && !ID_RE.test(name)) {
            found.set(id, name);
            break;
          }
        }
      }
      for (const key in node) {
        const v = node[key];
        if (v && typeof v === "object") stack.push(v);
      }
    }
    return [...found].slice(0, 200).map(([id, name]) => ({ id, name }));
  }

  function sample(json) {
    try {
      return JSON.stringify(json).slice(0, 6000);
    } catch (_) {
      return "";
    }
  }

  function handleCatalogResponse(op, json) {
    const topics = harvest(json);
    post("catalog", {
      origin: op === "snoozeTopicsMenuQuery" ? "menu" : "topics",
      topics,
      sample: op === "snoozeTopicsMenuQuery" ? sample(json) : undefined,
    });
  }

  const CATALOG_OPS = new Set(["snoozeTopicsMenuQuery", "pinnedTimelinesManagementSheetQuery"]);

  // ---------- fetch ----------

  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    const patchedFetch = async function (input, init) {
      let url;
      try {
        url = new URL(input instanceof Request ? input.url : String(input), location.href);
      } catch (_) {
        return originalFetch.apply(this, arguments);
      }
      const op = operationName(url);
      let report = null;

      if (op === "HomeTimeline") {
        try {
          await ready;
          const request = input instanceof Request ? input : null;
          const method = String((init && init.method) || (request && request.method) || "GET").toUpperCase();
          if (method === "GET") {
            const out = rewriteUrl(url.toString());
            report = out.report;
            if (out.url !== url.toString()) {
              input = request ? new Request(out.url, request) : out.url;
            }
          } else {
            let bodyText = null;
            if (init && typeof init.body === "string") bodyText = init.body;
            else if (request && !(init && "body" in init)) bodyText = await request.clone().text();
            if (bodyText) {
              const out = rewriteBody(bodyText);
              report = out.report;
              if (out.body !== bodyText) {
                if (request && !(init && "body" in init)) input = new Request(request, { body: out.body });
                else init = { ...init, body: out.body };
              }
            }
          }
        } catch (err) {
          console.warn("[Permanent Snooze] could not rewrite HomeTimeline", err);
        }
      }

      const response = await originalFetch.call(this, input, init);

      if (op === "HomeTimeline") reportApplied(report, response.status);
      if (CATALOG_OPS.has(op) && response.ok) {
        response
          .clone()
          .json()
          .then((json) => handleCatalogResponse(op, json))
          .catch(() => {});
      }
      return response;
    };
    try {
      Object.defineProperty(patchedFetch, "name", { value: "fetch" });
    } catch (_) {}
    window.fetch = patchedFetch;
  }

  // ---------- XMLHttpRequest ----------

  const XHR = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (XHR) {
    const originalOpen = XHR.open;
    const originalSend = XHR.send;

    XHR.open = function (method, url, ...rest) {
      this.__psMethod = String(method || "GET").toUpperCase();
      this.__psOp = null;
      this.__psReport = null;
      try {
        const parsed = new URL(String(url), location.href);
        this.__psOp = operationName(parsed);
        // open() is synchronous, so this relies on the cached config.
        if (this.__psOp === "HomeTimeline" && this.__psMethod === "GET") {
          const out = rewriteUrl(parsed.toString());
          this.__psReport = out.report;
          url = out.url;
        }
      } catch (err) {
        console.warn("[Permanent Snooze] could not rewrite HomeTimeline", err);
      }
      return originalOpen.call(this, method, url, ...rest);
    };

    XHR.send = function (body) {
      const op = this.__psOp;
      if (op === "HomeTimeline" && this.__psMethod !== "GET" && typeof body === "string") {
        try {
          const out = rewriteBody(body);
          this.__psReport = out.report;
          body = out.body;
        } catch (err) {
          console.warn("[Permanent Snooze] could not rewrite HomeTimeline", err);
        }
      }
      if (op === "HomeTimeline" || CATALOG_OPS.has(op)) {
        this.addEventListener("loadend", () => {
          if (op === "HomeTimeline") {
            reportApplied(this.__psReport, this.status);
            return;
          }
          if (this.status < 200 || this.status >= 300) return;
          try {
            let json = null;
            if (this.responseType === "json") json = this.response;
            else if (this.responseType === "" || this.responseType === "text") json = JSON.parse(this.responseText);
            if (json) handleCatalogResponse(op, json);
          } catch (_) {}
        });
      }
      return originalSend.call(this, body);
    };
  }
})();
