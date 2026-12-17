# Permanent Snooze for X

A browser extension that keeps topics such as Politics, Sports or Crypto out of
X's **For You** feed for good. X's own *Snooze topics* menu only lasts 24 hours.

## How it works

X's web app keeps snoozes on the client. Each time it loads the For You feed it
sends the GraphQL request `HomeTimeline` with the snoozed topics as negated ids:

```
variables: { "count": 20, ..., "topicIds": ["-1925952771733262336", ...] }
```

The 24-hour limit only exists in the web app's memory. The extension adds your
chosen ids to every `HomeTimeline` request, so the server applies the snooze on
every feed load and it never expires. It does not click anything for you,
replay requests or call X on its own.

- `src/page-hook.js` runs in the page (MAIN world) at `document_start`. It
  wraps `fetch` and `XMLHttpRequest`. It handles both the current GET request
  to `api.x.com/graphql/.../HomeTimeline` and the older POST to
  `x.com/i/api/graphql/.../HomeTimeline`. It changes only the `variables`
  parameter. X's anti-bot header (`x-client-transaction-id`) is computed from
  the method and the URL path, so it stays valid.
- It also reads the topic list (ids and names) from X's `snoozeTopicsMenuQuery`
  response when you open X's snooze menu.
- `src/bridge.js` connects the page to extension storage. When you switch a
  topic on in X's own menu, it also learns that topic's name from the click
  and the next request.
- `popup/` is the toolbar popup where you pick the topics to snooze for good.
  These choices sync across your browsers through `chrome.storage.sync`.

Pinned topic tabs (the Grok custom timelines) are left alone by default. You
can change that under *Advanced*.

## Install (unpacked)

**Chrome, Edge, Brave or Arc**
1. Go to `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. Pin the extension to the toolbar.

**Firefox 128+**
1. Go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and pick `manifest.json`. A temporary
   add-on is removed when Firefox restarts. To keep it, sign it on AMO.

Chrome shows a warning about `browser_specific_settings`. Firefox needs that
key and Chrome ignores it.

## Use

1. Open `x.com/home`, then open X's **Snooze topics** menu once (the
   "Suspender tópicos" popover). The extension reads the topic list from it.
2. Open the extension popup and switch on the topics to snooze for good.
3. Click **Reload X tabs**. The status line should then say **Working** and
   show when the snooze was last applied.

If the topic list stays empty, switch a topic on in X's own menu and scroll
the feed. That topic then appears in the popup, and you can keep it from
there. You can also add a topic by id under *Advanced*.

## Caveats

- **Unofficial.** This relies on how x.com builds its requests today. If X
  renames `HomeTimeline` or `topicIds`, the snoozes stop applying silently and
  the feed simply looks unfiltered. The popup shows the HTTP status of the last
  For You request. If it reports an error, turn the extension off.
- X's own menu won't show the toggles as on for topics snoozed by the
  extension, because that menu reflects only its own 24-hour state.
- X launched snoozing for Premium accounts. On other accounts the server may
  ignore the ids.
- This works on the web only. The iOS and Android apps are not affected.
- The topic-list response format is not documented, so the extension reads it
  heuristically. *Advanced → Copy diagnostics* copies what it saw, which helps
  with fixing it.

## Test

`test/e2e.cjs` loads the extension in Chromium against a fake x.com (Playwright
routing). It checks that the topic list is read, that names are learned, that
GET, XHR POST and `Request` POST all carry the ids, that topic tabs and other
parameters are left untouched, and that the off switch works.

```bash
xvfb-run -a node test/e2e.cjs
```

It needs Playwright with Chromium (`npm i -g playwright`) and a display, or
`xvfb-run` on Linux.
