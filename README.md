# Better X Feeds

A browser extension that keeps topics such as Politics, Sports or Crypto out of
X's **For You** feed for good. X's own *Snooze topics* menu only lasts 24 hours.

Install it, then snooze topics the way you already do, in X's own menu. The
extension keeps them snoozed after X forgets them, with no other steps.

## How it works

X's web app keeps snoozes on the client. Each time it loads the For You feed it
sends the GraphQL request `HomeTimeline` with the snoozed topics as negated ids:

```
variables: { "count": 20, ..., "topicIds": ["-1925952771733262336", ...] }
```

The 24-hour limit only exists in the web app's memory. The extension adds your
topics to every For You request, so the server applies them on every feed load
and they never expire. It does not click anything, replay requests or call X on
its own.

- **Snoozes in X's menu become permanent.** When X sends a snoozed topic, the
  extension keeps it. If you switch the topic off in X's menu, it is removed
  here too. A snooze that simply lapses after 24 hours stays. You can turn this
  off in the popup.
- **The popup is optional.** It lists your topics, with names learned from X's
  menu. It also lets you add or remove topics, and shows whether everything
  works. Changes reach open tabs at once and apply to posts loaded from then on.
- **Your choices sync** across your browsers through `chrome.storage.sync`.

## Built to survive changes on X

- **Rules instead of hardcoded names.** The names the extension looks for
  (operation, variable, prefix) are in [`rules.json`](rules.json). The
  extension fetches that file from this repository twice a day. When X renames
  something, a fix is an edit to `rules.json`, and every install picks it up
  within a day, with no new release. Each field is validated separately, and a
  broken or missing file falls back to the rules built into the extension.
- **Tolerant matching.** A renamed operation such as `HomeTimelineV2` is still
  recognized by a pattern.
- **It never breaks your feed.** If X rejects a filtered request, the extension
  sends X's original request instead. The feed then loads unfiltered, and the
  extension pauses itself on that tab.
- **It notices when it stops working.** If you stay on x.com/home and no feed
  request it recognizes shows up, it reports that, along with the request names
  it did see.
- **Maintainer controls.** `rules.json` can pause every install
  (`"disabled": true`) or show users a message (`"notice"`).

## Errors you can see

When something goes wrong you get:

- a **red `!` on the toolbar icon** (orange for warnings, `off` when switched off),
- a short **banner on x.com** saying what happened,
- in the popup, **a plain-language explanation and what to do**, plus a
  *Copy details & report* button. It copies diagnostics and opens a pre-filled
  GitHub issue.

| Problem | What the user sees |
| --- | --- |
| X refused the filtered request | "X refused the filtered feed". The feed loaded unfiltered and the extension paused on that tab. |
| Feed request not recognized | "Can't find the For You feed". X probably changed its site, and a rules fix arrives within a day. |
| Extension code didn't start on the tab | "Can't connect to the X page". Reload the tab or check site access. |
| Extension updated while X was open | "Reload X to reconnect". |
| Maintainer paused it | "Paused by the maintainer". |

## Install (unpacked)

**Chrome, Edge, Brave or Arc**
1. Go to `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. Pin the extension to the toolbar.

**Firefox 128+**
1. Go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and pick `manifest.json`. A temporary
   add-on is removed when Firefox restarts. To keep it, sign it on AMO.

Chrome warns about `browser_specific_settings` and `background.scripts`.
Firefox needs those keys and Chrome ignores them.

## Fixing things when X changes (maintainers)

1. Ask an affected user for their *Copy details* output, or open x.com with
   DevTools → Network and filter on `graphql`.
2. Find the request that loads For You and check its operation name and
   variables.
3. Edit `rules.json` on `main`: `feedOperations`, `feedOperationPattern`,
   `topicVariable`, `negatePrefix` or `topicTabVariable`. Keep `"schema": 1`.
4. Optionally set `"notice"` to tell users what's going on, or
   `"disabled": true` to pause the extension everywhere until it is fixed.

Installs fetch the file within 12 hours (or at browser start). `defaultTopics`
(`[{ "id": "…", "name": "…" }]`) can list topics to show in the popup before a
user has opened X's menu.

## Caveats

- **Unofficial.** It relies on how x.com builds its requests today. The
  checks above catch most breakage, but not all of it. If X quietly stopped
  honouring `topicIds` while still accepting it, the feed would just look
  unfiltered, with no error to detect.
- X's own menu won't show topics kept by the extension as switched on, because
  it reflects only its own 24-hour state.
- X launched snoozing for Premium accounts. On other accounts the server may
  ignore the ids.
- This works on the web only. The iOS and Android apps are not affected.
- **Network use:** besides x.com, the extension only downloads `rules.json`
  from `raw.githubusercontent.com`. It sends nothing about you.

## Test

`test/e2e.cjs` loads the extension in Chromium against a fake x.com (Playwright
routing). It covers:

- reading the topic list
- adopting X's snoozes, and removing them when switched off in X's menu
- live settings without reload
- GET, XHR POST and `Request` POST rewriting
- fallback when X refuses a request, with the banner, badge and recovery
- renamed operations and rules updates, including the maintainer notice
- the "feed not found" report, the maintainer switch and the off switch

```bash
xvfb-run -a node test/e2e.cjs
```

It needs Playwright with Chromium (`npm i -g playwright`) and a display, or
`xvfb-run` on Linux.
