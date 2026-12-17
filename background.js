// Background worker: keeps the rules up to date and shows problems on the
// toolbar icon. Chrome runs it as a service worker, Firefox as an event page
// (which loads src/rules.js and src/messages.js itself, see manifest.json).
/* global importScripts */
if (typeof importScripts === "function" && !globalThis.BXF_RULES) {
  importScripts("src/rules.js", "src/messages.js");
}

const { REMOTE_URL, validateRules } = globalThis.BXF_RULES;
const { describe, STALE_MS } = globalThis.BXF_MESSAGES;
const RULES_ALARM = "refresh-rules";

// ---------- rules ----------

async function refreshRules() {
  const status = { at: Date.now(), ok: false, error: null };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const response = await fetch(REMOTE_URL, { cache: "no-store", signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const rules = validateRules(await response.json());
    if (!rules) throw new Error("unsupported rules format");
    await chrome.storage.local.set({ rules: { ...rules, fetchedAt: Date.now() } });
    status.ok = true;
  } catch (err) {
    // Keep the last good rules (or the bundled ones). Not a user-facing error.
    status.error = String((err && err.message) || err).slice(0, 200);
  }
  await chrome.storage.local.set({ rulesStatus: status });
}

function schedule() {
  chrome.alarms.create(RULES_ALARM, { periodInMinutes: 12 * 60, delayInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(() => {
  schedule();
  refreshRules();
  updateBadge();
});
chrome.runtime.onStartup.addListener(() => {
  schedule();
  refreshRules();
  updateBadge();
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RULES_ALARM) refreshRules();
});

// ---------- toolbar badge ----------

async function updateBadge() {
  const { enabled } = await chrome.storage.sync.get({ enabled: true });
  const { health, rules } = await chrome.storage.local.get({ health: null, rules: null });

  let text = "";
  let color = "#1d9bf0";
  let title = "Better X Feeds";

  const current = health && Date.now() - health.at < STALE_MS ? describe(health) : null;
  if (!enabled) {
    text = "off";
    color = "#8b98a5";
    title += ": off";
  } else if (rules && rules.disabled) {
    text = "!";
    color = "#c77700";
    title += ": " + describe({ code: "remote-disabled" }).title;
  } else if (current && current.level === "error") {
    text = "!";
    color = "#f4212e";
    title += ": " + current.title;
  } else if (current && current.level === "warn") {
    text = "!";
    color = "#c77700";
    title += ": " + current.title;
  } else if (rules && rules.notice && rules.notice.level !== "info") {
    text = "i";
    color = rules.notice.level === "error" ? "#f4212e" : "#c77700";
    title += ": " + rules.notice.message;
  }

  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setTitle({ title });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === "local" && (changes.health || changes.rules)) || (area === "sync" && changes.enabled)) {
    updateBadge();
  }
});
updateBadge();
