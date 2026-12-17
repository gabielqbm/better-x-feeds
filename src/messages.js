// Plain-language texts for every state the extension can report. Shared by
// the popup, the toolbar badge (background) and the banner on x.com (bridge).
(() => {
  "use strict";

  const REPORT = "To report it, use “Copy details & report” in the extension's menu.";
  const ISSUES_URL = "https://github.com/gabielqbm/better-x-feeds/issues/new";

  const TEXTS = {
    ok: {
      level: "ok",
      title: "Working",
      body: "Your snoozed topics are applied each time the For You feed loads.",
    },
    "hook-missing": {
      level: "error",
      title: "Can't connect to the X page",
      body: "The extension did not start on an X tab, so your snoozes are not applied there.",
      fix: [
        "Reload the X tab.",
        "If it keeps happening, check that the extension may run on x.com (its site access in your browser's extension settings).",
      ],
    },
    "feed-not-found": {
      level: "error",
      title: "Can't find the For You feed",
      body:
        "X loaded the page, but not in a way the extension recognizes. X has probably changed its site, so your For You feed is not filtered right now.",
      fix: [
        "Nothing breaks: X works as usual, just without your snoozes.",
        "Fixes are published as a rules update, which the extension picks up within a day.",
        REPORT,
      ],
    },
    rejected: {
      level: "error",
      title: "X refused the filtered feed",
      body:
        "X answered with an error when asked for your feed with your snoozes. To keep X working, the extension loaded that feed unfiltered and paused itself on that tab.",
      fix: [
        "Reload X to try again.",
        "If it keeps happening, X has probably changed its site. Fixes are published as a rules update within a day.",
        REPORT,
      ],
    },
    "context-lost": {
      level: "warn",
      title: "Reload X to reconnect",
      body: "The extension was updated or restarted, so open X tabs lost their connection to it.",
      fix: ["Reload your X tabs."],
    },
    "remote-disabled": {
      level: "warn",
      title: "Paused by the maintainer",
      body:
        "The extension's maintainer paused it, usually because X changed something. Your feed is not filtered until it is turned back on.",
      fix: ["Nothing to do: it resumes on its own with the next rules update."],
    },
  };

  function describe(health) {
    const code = health && TEXTS[health.code] ? health.code : "ok";
    const text = TEXTS[code];
    let body = text.body;
    if (code === "rejected" && health.status) body = body.replace(/\.$/, ` (HTTP ${health.status}).`);
    return { code, ...text, body };
  }

  // Errors older than this are shown as history, not as current problems.
  const STALE_MS = 3 * 24 * 60 * 60 * 1000;

  globalThis.BXF_MESSAGES = { describe, TEXTS, STALE_MS, ISSUES_URL };
})();
