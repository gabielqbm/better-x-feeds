// Rules that describe how x.com loads the For You feed. They are bundled
// here and refreshed daily from rules.json in the GitHub repository, so a
// change on X can be fixed by editing that file, without a new release.
//
// Loaded by the background worker, the bridge content script and the popup.
// Rules are plain data: names, one pattern and short texts. Each field is
// checked on its own and an invalid field falls back to the bundled value.
(() => {
  "use strict";

  const REMOTE_URL = "https://raw.githubusercontent.com/gabielqbm/better-x-feeds/main/rules.json";

  const DEFAULT_RULES = Object.freeze({
    schema: 1,
    // GraphQL operations that load the For You feed.
    feedOperations: ["HomeTimeline"],
    // Fallback for renamed operations, e.g. "HomeTimelineV2".
    feedOperationPattern: "^Home(?!Latest)[A-Za-z0-9_]*Timeline[A-Za-z0-9_]*$",
    // The Following tab; seeing it means the user is not on For You.
    followingOperations: ["HomeLatestTimeline", "HomeLatestTimelineQuery"],
    // Responses that list topic ids and names.
    catalogOperations: ["snoozeTopicsMenuQuery", "pinnedTimelinesManagementSheetQuery"],
    // The variable that carries snoozed topics, and how a snooze is written.
    topicVariable: "topicIds",
    negatePrefix: "-",
    // Present on pinned topic tabs (custom timelines).
    topicTabVariable: "tag",
    // Topics shown in the popup before X's menu has been seen: [{ id, name }].
    defaultTopics: [],
    // How long to wait on x.com/home for a feed request before reporting.
    feedTimeoutMs: 20000,
    // Maintainer switch: stops all rewriting if X starts reacting badly.
    disabled: false,
    // Maintainer message for users: { level: "info"|"warn"|"error", message }.
    notice: null,
  });

  const NAME_RE = /^[A-Za-z0-9_]{1,80}$/;
  const ID_RE = /^\d{5,25}$/;

  function nameList(value, max) {
    if (!Array.isArray(value)) return null;
    const list = value.filter((v) => typeof v === "string" && NAME_RE.test(v)).slice(0, max);
    return list.length ? list : null;
  }

  function validateRules(raw) {
    if (!raw || typeof raw !== "object" || raw.schema !== 1) return null;
    const rules = { ...DEFAULT_RULES };

    rules.feedOperations = nameList(raw.feedOperations, 10) || rules.feedOperations;
    rules.followingOperations = nameList(raw.followingOperations, 10) || rules.followingOperations;
    rules.catalogOperations = nameList(raw.catalogOperations, 10) || rules.catalogOperations;

    if (typeof raw.feedOperationPattern === "string" && raw.feedOperationPattern.length <= 200) {
      try {
        new RegExp(raw.feedOperationPattern);
        rules.feedOperationPattern = raw.feedOperationPattern;
      } catch (_) {}
    } else if (raw.feedOperationPattern === "") {
      rules.feedOperationPattern = "";
    }

    if (typeof raw.topicVariable === "string" && /^[A-Za-z0-9_]{1,40}$/.test(raw.topicVariable)) {
      rules.topicVariable = raw.topicVariable;
    }
    if (typeof raw.topicTabVariable === "string" && /^[A-Za-z0-9_]{1,40}$/.test(raw.topicTabVariable)) {
      rules.topicTabVariable = raw.topicTabVariable;
    }
    if (typeof raw.negatePrefix === "string" && raw.negatePrefix.length <= 3) {
      rules.negatePrefix = raw.negatePrefix;
    }
    if (Array.isArray(raw.defaultTopics)) {
      rules.defaultTopics = raw.defaultTopics
        .filter((t) => t && ID_RE.test(String(t.id)) && typeof t.name === "string")
        .slice(0, 50)
        .map((t) => ({ id: String(t.id), name: t.name.slice(0, 60) }));
    }
    if (Number.isFinite(raw.feedTimeoutMs)) {
      rules.feedTimeoutMs = Math.min(120000, Math.max(2000, raw.feedTimeoutMs));
    }
    rules.disabled = raw.disabled === true;
    if (
      raw.notice &&
      typeof raw.notice.message === "string" &&
      raw.notice.message.trim() &&
      ["info", "warn", "error"].includes(raw.notice.level)
    ) {
      rules.notice = { level: raw.notice.level, message: raw.notice.message.trim().slice(0, 300) };
    }
    return rules;
  }

  globalThis.BXF_RULES = { REMOTE_URL, DEFAULT_RULES, validateRules };
})();
