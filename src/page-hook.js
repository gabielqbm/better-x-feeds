// Runs in the page's own JavaScript world (MAIN) at document_start, before
// x.com's code. It wraps fetch and XMLHttpRequest so that every For You
// request carries the user's permanently snoozed topics.
//
// How X's snooze works: the web app keeps snoozes on the client and sends
// them as negated ids in the `topicIds` variable of the GraphQL operation
// HomeTimeline, e.g. ["-1925952771733262336"]. The 24-hour limit only exists
// in the web app's memory. X's anti-bot header (x-client-transaction-id) is
// derived from the method and URL path, so changing variables keeps it valid.
//
// Safety rules followed here:
// - Never break the feed: if X rejects a rewritten request, the original
//   request is sent instead and rewriting pauses for the rest of the page.
// - Never wait long: the feed is held for at most 1.5 s for settings.
// - Report problems (feed not found, rejected) to the bridge for the user.
(() => {
  "use strict";
  if (window.__betterXFeedsInstalled) return;
  window.__betterXFeedsInstalled = true;

  const FROM_PAGE = "better-x-feeds:page";
  const FROM_BRIDGE = "better-x-feeds:bridge";
  const CACHE_KEY = "better-x-feeds:config";
  const ID_RE = /^\d{5,25}$/;
  const NAME_RE = /^[A-Za-z0-9_]{1,80}$/;

  // Same values as DEFAULT_RULES in src/rules.js. The page cannot load that
  // file, so the bridge sends the current rules along with the settings.
  const BUILT_IN_RULES = {
    feedOperations: ["HomeTimeline"],
    feedOperationPattern: "^Home(?!Latest)[A-Za-z0-9_]*Timeline[A-Za-z0-9_]*$",
    followingOperations: ["HomeLatestTimeline", "HomeLatestTimelineQuery"],
    catalogOperations: ["snoozeTopicsMenuQuery", "pinnedTimelinesManagementSheetQuery"],
    topicVariable: "topicIds",
    negatePrefix: "-",
    topicTabVariable: "tag",
    feedTimeoutMs: 20000,
    disabled: false,
  };

  // ---------- configuration ----------

  function names(value, fallback) {
    return Array.isArray(value) && value.every((v) => typeof v === "string" && NAME_RE.test(v)) && value.length
      ? value
      : fallback;
  }

  function sanitizeRules(raw) {
    const r = raw && typeof raw === "object" ? raw : {};
    let pattern = null;
    const source = typeof r.feedOperationPattern === "string" ? r.feedOperationPattern : BUILT_IN_RULES.feedOperationPattern;
    try {
      pattern = source ? new RegExp(source) : null;
    } catch (_) {
      pattern = new RegExp(BUILT_IN_RULES.feedOperationPattern);
    }
    const word = (v, fallback) => (typeof v === "string" && /^[A-Za-z0-9_]{1,40}$/.test(v) ? v : fallback);
    return {
      feedOperations: names(r.feedOperations, BUILT_IN_RULES.feedOperations),
      feedPattern: pattern,
      followingOperations: names(r.followingOperations, BUILT_IN_RULES.followingOperations),
      catalogOperations: names(r.catalogOperations, BUILT_IN_RULES.catalogOperations),
      topicVariable: word(r.topicVariable, BUILT_IN_RULES.topicVariable),
      topicTabVariable: word(r.topicTabVariable, BUILT_IN_RULES.topicTabVariable),
      negatePrefix: typeof r.negatePrefix === "string" && r.negatePrefix.length <= 3 ? r.negatePrefix : "-",
      feedTimeoutMs: Number.isFinite(r.feedTimeoutMs)
        ? Math.min(120000, Math.max(2000, r.feedTimeoutMs))
        : BUILT_IN_RULES.feedTimeoutMs,
      disabled: r.disabled === true,
    };
  }

  function sanitize(raw) {
    if (!raw || typeof raw !== "object") return null;
    const ids = Array.isArray(raw.ids)
      ? raw.ids.map(String).map((s) => s.replace(/^-/, "")).filter((s) => ID_RE.test(s))
      : [];
    return {
      enabled: raw.enabled !== false,
      ids: [...new Set(ids)],
      applyToTopicTabs: raw.applyToTopicTabs === true,
      rules: sanitizeRules(raw.rules),
    };
  }

  // The bridge keeps a copy in x.com's localStorage, so the first request of
  // a page load can be rewritten without waiting for extension storage.
  let config = null;
  try {
    config = sanitize(JSON.parse(localStorage.getItem(CACHE_KEY) || "null"));
  } catch (_) {}
  let rules = config ? config.rules : sanitizeRules(null);

  let markReady;
  const ready = new Promise((resolve) => (markReady = resolve));
  if (config) markReady();
  setTimeout(() => markReady(), 1500); // never hold the feed for long

  function post(type, payload) {
    try {
      window.postMessage({ source: FROM_PAGE, type, ...payload }, location.origin);
    } catch (_) {}
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== FROM_BRIDGE) return;
    if (data.type === "ping") post("hello", {});
    if (data.type === "config") {
      const next = sanitize(data.config);
      if (next) {
        config = next;
        rules = next.rules;
        markReady();
      }
    }
  });
  post("hello", {});

  // ---------- recognizing requests ----------

  function operationName(url) {
    const m = /\/graphql\/[^/]+\/([A-Za-z0-9_]+)$/.exec(url.pathname);
    return m ? m[1] : null;
  }

  function kindOf(op) {
    if (!op) return null;
    if (rules.followingOperations.includes(op)) return "following";
    if (rules.catalogOperations.includes(op)) return "catalog";
    if (rules.feedOperations.includes(op)) return "feed";
    if (rules.feedPattern && rules.feedPattern.test(op)) return "feed";
    return "other";
  }

  // ---------- health: is the feed request still recognizable? ----------

  const seenOps = new Set();
  let feedSeen = false;
  let followingSeen = false;
  let homeSince = 0;
  let notFoundReported = false;
  let paused = false; // set when X rejects a rewritten request

  function noteOperation(op, kind) {
    if (seenOps.size < 200) seenOps.add(op);
    if (kind === "feed") feedSeen = true;
    if (kind === "following") followingSeen = true;
  }

  // Report once per page if the user stays on x.com/home and no feed request
  // shows up. Only checked while snoozes are configured and switched on.
  setInterval(() => {
    const onHome = location.pathname === "/home" || location.pathname === "/";
    if (!onHome) {
      homeSince = 0;
      return;
    }
    if (!homeSince) homeSince = Date.now();
    if (feedSeen || followingSeen || notFoundReported || document.visibilityState !== "visible") return;
    if (!config || !config.enabled || !config.ids.length || rules.disabled) return;
    if (Date.now() - homeSince < rules.feedTimeoutMs) return;
    notFoundReported = true;
    const homeish = [...seenOps].filter((op) => /home|timeline|feed/i.test(op)).slice(0, 15);
    post("health", {
      code: "feed-not-found",
      details: { graphqlOperationsSeen: seenOps.size, timelineLikeOperations: homeish },
    });
  }, 1000);

  // ---------- rewriting ----------

  // Mutates `vars`; returns what happened.
  function applySnoozes(vars) {
    const key = rules.topicVariable;
    const prefix = rules.negatePrefix;
    const existing = Array.isArray(vars[key]) ? vars[key].map(String) : [];
    const native = prefix
      ? existing.filter((s) => s.startsWith(prefix)).map((s) => s.slice(prefix.length))
      : [];
    const report = { native, injected: [], skipped: null, topicTab: Boolean(vars[rules.topicTabVariable]) };

    if (!config) report.skipped = "no-config";
    else if (!config.enabled) report.skipped = "disabled";
    else if (rules.disabled) report.skipped = "remote-disabled";
    else if (paused) report.skipped = "paused";
    else if (!config.ids.length) report.skipped = "no-topics";
    else if (report.topicTab && !config.applyToTopicTabs) report.skipped = "topic-tab";
    if (report.skipped) return report;

    const merged = new Set(existing);
    for (const id of config.ids) {
      if (!merged.has(prefix + id)) report.injected.push(id);
      merged.add(prefix + id);
    }
    vars[key] = [...merged];
    return report;
  }

  // GET: variables live in the query string. Only that parameter is
  // re-encoded; the others stay byte-for-byte as X wrote them.
  function rewriteUrl(urlString) {
    const url = new URL(urlString, location.href);
    const raw = url.searchParams.get("variables");
    if (raw == null) return { url: urlString, report: null };
    const vars = JSON.parse(raw);
    if (!vars || typeof vars !== "object") return { url: urlString, report: null };
    const report = applySnoozes(vars);
    if (!report.injected.length) return { url: urlString, report };
    const parts = url.search.replace(/^\?/, "").split("&").map((part) =>
      part.startsWith("variables=") ? "variables=" + encodeURIComponent(JSON.stringify(vars)) : part
    );
    url.search = "?" + parts.join("&");
    return { url: url.toString(), report };
  }

  // POST: variables live in the JSON body.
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

  function reportRejected(op, status, reason) {
    paused = true;
    post("health", { code: "rejected", status, details: { operation: op, reason } });
  }

  // A GraphQL answer that carries errors and no data.
  async function graphqlFailed(response) {
    try {
      const json = await response.clone().json();
      if (json && Array.isArray(json.errors) && json.errors.length && !json.data) {
        return String((json.errors[0] && json.errors[0].message) || "GraphQL error").slice(0, 200);
      }
    } catch (_) {}
    return null;
  }

  function failureOf(status) {
    // 429 is a rate limit, not caused by the rewrite.
    return status >= 400 && status !== 429;
  }

  // ---------- learning topic names ----------

  const NAME_KEYS = ["name", "display_name", "title", "label", "topic_name", "text", "tab_label"];
  const ID_KEYS = ["topic_id", "tag", "rest_id", "id_str", "id", "filter_id", "value"];

  function textOf(value) {
    if (typeof value === "string") return value.trim();
    if (value && typeof value === "object" && typeof value.text === "string") return value.text.trim();
    return "";
  }

  // The response shape is not documented, so walk it and collect any object
  // that pairs a numeric id with a short name.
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

  function handleCatalogResponse(op, json) {
    const isMenu = /snooze/i.test(op) || op === rules.catalogOperations[0];
    let sample = "";
    try {
      if (isMenu) sample = JSON.stringify(json).slice(0, 6000);
    } catch (_) {}
    post("catalog", { origin: isMenu ? "menu" : "topics", topics: harvest(json), sample });
  }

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
      const kind = kindOf(op);
      if (op) noteOperation(op, kind);
      if (kind !== "feed" && kind !== "catalog") return originalFetch.apply(this, arguments);

      // Keep what is needed to send the untouched request if X rejects ours.
      const originalInput = input instanceof Request ? input.clone() : input;
      const originalInit = init;
      let report = null;
      let rewritten = false;

      if (kind === "feed") {
        try {
          await ready;
          const request = input instanceof Request ? input : null;
          const method = String((init && init.method) || (request && request.method) || "GET").toUpperCase();
          if (method === "GET") {
            const out = rewriteUrl(url.toString());
            report = out.report;
            if (out.url !== url.toString()) {
              input = request ? new Request(out.url, request) : out.url;
              rewritten = true;
            }
          } else {
            const bodyInInit = init && "body" in init;
            let bodyText = null;
            if (bodyInInit && typeof init.body === "string") bodyText = init.body;
            else if (request && !bodyInInit) bodyText = await request.clone().text();
            if (bodyText) {
              const out = rewriteBody(bodyText);
              report = out.report;
              if (out.body !== bodyText) {
                if (request && !bodyInInit) input = new Request(request, { body: out.body });
                else init = { ...init, body: out.body };
                rewritten = true;
              }
            }
          }
        } catch (err) {
          console.warn("[Better X Feeds] could not rewrite the feed request; sending it unchanged", err);
          input = originalInput instanceof Request ? originalInput.clone() : originalInput;
          init = originalInit;
          rewritten = false;
          report = null;
        }
      }

      let response = await originalFetch.call(this, input, init);

      if (kind === "feed") {
        if (rewritten) {
          const reason = failureOf(response.status)
            ? `HTTP ${response.status}`
            : response.ok
              ? await graphqlFailed(response)
              : null;
          if (reason) {
            // Try X's own request. If that works, our change caused the failure.
            const retry = await originalFetch.call(this, originalInput, originalInit);
            if (retry.ok && !(await graphqlFailed(retry))) {
              reportRejected(op, response.status, reason);
              return retry;
            }
            response = retry; // X itself is failing; not ours to report
          }
        }
        reportApplied(report, response.status);
      } else if (response.ok) {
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
      this.__bxfMethod = String(method || "GET").toUpperCase();
      this.__bxfOp = null;
      this.__bxfKind = null;
      this.__bxfReport = null;
      this.__bxfRewritten = false;
      try {
        const parsed = new URL(String(url), location.href);
        this.__bxfOp = operationName(parsed);
        this.__bxfKind = kindOf(this.__bxfOp);
        if (this.__bxfOp) noteOperation(this.__bxfOp, this.__bxfKind);
        // open() is synchronous, so this relies on the cached settings.
        if (this.__bxfKind === "feed" && this.__bxfMethod === "GET") {
          const out = rewriteUrl(parsed.toString());
          this.__bxfReport = out.report;
          this.__bxfRewritten = out.url !== parsed.toString();
          url = out.url;
        }
      } catch (err) {
        console.warn("[Better X Feeds] could not rewrite the feed request; sending it unchanged", err);
      }
      return originalOpen.call(this, method, url, ...rest);
    };

    XHR.send = function (body) {
      const kind = this.__bxfKind;
      if (kind === "feed" && this.__bxfMethod !== "GET" && typeof body === "string") {
        try {
          const out = rewriteBody(body);
          this.__bxfReport = out.report;
          this.__bxfRewritten = out.body !== body;
          body = out.body;
        } catch (err) {
          console.warn("[Better X Feeds] could not rewrite the feed request; sending it unchanged", err);
        }
      }
      if (kind === "feed" || kind === "catalog") {
        this.addEventListener("loadend", () => {
          if (kind === "feed") {
            // An XHR cannot be re-sent transparently, so pause for the rest
            // of the page; X's own retry then goes out unchanged.
            if (this.__bxfRewritten && failureOf(this.status)) {
              reportRejected(this.__bxfOp, this.status, `HTTP ${this.status}`);
            }
            reportApplied(this.__bxfReport, this.status);
            return;
          }
          if (this.status < 200 || this.status >= 300) return;
          try {
            let json = null;
            if (this.responseType === "json") json = this.response;
            else if (this.responseType === "" || this.responseType === "text") json = JSON.parse(this.responseText);
            if (json) handleCatalogResponse(this.__bxfOp, json);
          } catch (_) {}
        });
      }
      return originalSend.call(this, body);
    };
  }
})();
