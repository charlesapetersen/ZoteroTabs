# ZoteroTabs

Save **every tab in the current Chrome window** to Zotero in one click, through the
Zotero Connector — so you get proper item metadata and PDFs (journal article, book
chapter, thesis…), not HTML snapshots of the pages.

Other Chrome windows are ignored. Only the window you clicked in is processed.

## Requirements

| | |
|---|---|
| Browser | Chrome or Edge 116+. **Firefox is not supported** — it implements no `chrome.debugger` equivalent for extensions, and there is no other way to satisfy the Connector's `isTrusted` check. |
| Zotero | Zotero desktop **running**, with its local server on `127.0.0.1:23119` (the default). |
| Connector | [Zotero Connector](https://www.zotero.org/download/connectors) installed and enabled. Developed against 5.0.211. |

## Install

ZoteroTabs is not on the Chrome Web Store, so it is installed unpacked.

1. Download the latest `zoterotabs-*.zip` from the
   [Releases](../../releases) page and unzip it — or clone this repository.
2. Open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the folder.
5. Pin the red **Z** icon to the toolbar.

Chrome will warn about access to the page debugger backend at load time, and
will show a yellow "ZoteroTabs started debugging this browser" bar while a run
is in progress. Both are expected; the bar can be dismissed. `debugger` cannot
be declared optional — Chrome rejects that — so it is requested up front rather
than on first use. See *How it works* for why it is needed at all.

Chrome will periodically prompt to disable developer-mode extensions. Keep
ZoteroTabs enabled when it does.

Optional: assign a keyboard shortcut at `chrome://extensions/shortcuts`
(the extension suggests <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd>).

### Building a release

```sh
./package.sh        # -> zoterotabs-<version>.zip, ready to attach to a release
```

Bump `version` in `manifest.json` and add an entry to
[CHANGELOG.md](CHANGELOG.md) first.

---

## How it works

The Zotero Connector is deliberately closed to other extensions. Reading the
installed Connector (5.0.211) confirms it:

* its manifest declares no `externally_connectable`, so no other extension or
  page can message it;
* it registers no `onMessageExternal` handler;
* the one hook a *page* can reach — a click on an
  `<a href="https://www.zotero.org/save">` element — is guarded by
  `e.isTrusted && !Zotero.isDebug`, and `Zotero.isDebug` is hard-coded `false`
  in the shipped build. A scripted `element.click()` cannot satisfy it.

So ZoteroTabs drives the Connector the way DevTools would: over the **Chrome
DevTools Protocol**, using the in-extension `chrome.debugger` API. Everything
happens inside the tab itself, which matters — the save runs with that tab's
cookies and session, which is the only way paywalled or proxied PDFs (JSTOR,
ProQuest, your library's EZproxy) can be fetched.

Two trigger paths, tried in order:

1. **Direct call.** `Runtime.evaluate` inside the Connector's own content-script
   isolated world, calling
   `Zotero.Connector_Browser.onZoteroButtonElementClick()` — literally the
   function the Connector's own toolbar button ends up calling
   (`background.js` → `_browserAction(tab)`).
2. **Trusted click.** If that world is not reachable, ZoteroTabs injects a
   `zotero.org/save` anchor and clicks it with `Input.dispatchMouseEvent`, which
   produces a genuinely trusted event, so the Connector's own handler accepts
   it.

ZoteroTabs never parses a page, never guesses metadata and never talks to
publishers itself. The Connector does all of that.

### The reload problem, solved properly

The Connector only knows which translator applies to a page if it ran detection
**while that page was loading**. Tabs restored from a previous session, or opened
before the Connector's service worker woke up, have no detection result, so
`_browserAction` falls through to `saveAsWebpage` — which is exactly the "it saved
the webpage instead of the article" symptom.

ZoteroTabs reloads each tab first, then — instead of guessing a delay — reads the
Connector's *own* detection state (`Zotero.PageSaving.translators`) and waits until
a translator actually appears. The per-tab report shows which translator was used
(e.g. `JSTOR`, `Embedded Metadata`).

If the direct-call path is unavailable it falls back to a fixed settle delay,
configurable in Settings.

### Verification

After triggering each save, ZoteroTabs polls Zotero's local read API
(`http://127.0.0.1:23119/api/users/0/items/top`) and reports the item type and
title that actually landed in your library. A tab that says `unverified` was
triggered but produced no new top-level item within the timeout — usually a
duplicate the Connector merged, a save into a group library, or a slow PDF.

---

## Tabs close as they are saved

By default, each tab is closed the moment its save is **confirmed**, so when the
run finishes the window contains exactly the tabs that still need you — failures,
unverified saves, skipped pages and anything that was never savable.

The safety rule is strict: a tab is closed only when Zotero has handed back a real
item key for it. Never on a merely triggered save, never on `unverified`, never
when verification is switched off. Enabling this in Settings therefore pins
verification on.

Two details worth knowing:

* A tab skipped as a **duplicate** of a tab that did save is also closed at the
  end — the content is in Zotero either way, so leaving it open would look like
  unfinished business.
* If every tab in the window gets saved, a blank New Tab is opened before the
  last one closes, so the window (and possibly your whole browser) does not
  disappear.

Turn it off in Settings → *After saving* if you would rather review first;
the report in the popup is identical either way.

### Closing is guarded and reversible

Every close in the codebase goes through one function, `closeTabSafely`, which
takes a reason and refuses anything it cannot justify — a `confirmed save` must
carry actual Zotero item keys, and the only other accepted reason is
`duplicate of a tab that saved`. Anything else is refused and logged to the
service worker console. There is exactly one `tabs.remove` call in the
extension, behind that guard.

Every close also records **why**, and the report keeps each closed tab's URL.
Two buttons in the popup:

* **Copy full report** — the whole run as plain text: every tab, its outcome,
  the reason, the URL, and the Zotero items it produced. Paste it anywhere.
* **Reopen closed tabs** — restores every tab the run closed, from that report.

Reports are written to `chrome.storage.local`, so they survive a browser
restart. Closing a tab destroys the only other copy of its URL, so the report is
treated as the backup.

## Can you keep using Chrome while it runs?

Yes, in **other windows**. A run is bound to the window ID you started it from and
never touches another. It never calls `windows.update({focused: true})`, so it
will not steal focus or raise its window. The work happens in the service worker,
which is kept alive deliberately (long waits are chunked with a `chrome.*` call
between chunks), so it survives whatever you do elsewhere.

Two things make that reliable rather than merely likely:

* Chrome marks tabs in an occluded or minimised window **hidden**, which throttles
  their timers and makes some sites defer the very content a translator needs.
  ZoteroTabs turns on CDP focus emulation (`Emulation.setFocusEmulationEnabled`)
  for the whole time it holds a tab, so the renderer behaves as if the window
  were focused.
* The debugger is attached **before** the reload rather than after, so that
  emulation covers translator detection, not just the moment of the save.

What to avoid:

* **Working inside the target window.** With *Bring each tab to the front* on, the
  extension keeps activating the tab it is processing and will fight you for the
  active tab. Move to another window, or turn that setting off.
* **Opening DevTools on a tab in the target window.** `chrome.debugger` cannot
  attach where DevTools already is; that tab now fails fast with
  "DevTools is open on this tab" and is left open, without being needlessly
  reloaded first.
* Tabs you open in the target window *after* starting are not included — the tab
  list is snapshotted when you click.

## Per-tab outcomes

| Status | Meaning |
|---|---|
| `saved` | New item confirmed in your Zotero library; the item type and title are shown. The tab is closed unless closing is disabled. |
| `duplicate` | Another tab in the window had the byte-identical URL and saved. This is a success, not a problem — the document is in Zotero — so the tab is closed. Duplicates are counted separately from `skipped` precisely because they need no attention. Matching is on the browser URL only; ZoteroTabs never checks whether your library already holds the document, so a re-save of something you already have still goes through. |
| `skipped` | Not a web page (`chrome://`, PDF viewer chrome, etc.), blocklisted host, duplicate URL, a multi-item search-results page, or no translator (depending on your settings). |
| `unverified` | Save was triggered but no new item appeared before the timeout. |
| `failed` | Could not trigger the Connector — see the detail text. |

Common `failed` details:

* **"Zotero Connector did not respond on this page"** — the Connector is not
  injected there (its content script skips non-HTML documents and some frames).
* **"Another debugger is already attached"** — DevTools is open on that tab.
  Close DevTools and rerun.
* **"page overlay blocked the trigger"** — a cookie banner or modal at maximum
  z-index took the click. Dismiss it and rerun that tab.

---

## Settings

Open the popup → **Settings**.

Defaults worth knowing:

* **Reload each tab before saving** — on. Turning it off is much faster but
  reintroduces the "saved as a web page" problem.
* **Bring each tab to the front while saving** — on. Matches what the Connector
  sees when you click its button by hand. Off is less disruptive, but Chrome
  throttles background tabs and some sites only finish rendering when visible.
* **Search-result / multi-item pages** — skipped by default. Saving them makes
  the Connector open its "Select Items" dialog, which stalls an unattended batch.
* **Pages with no translator** — saved as a Web Page item by default. Set to
  *Skip them* if you only ever want real bibliographic items.

---

## Known limitations

* **Chrome's built-in PDF viewer.** Tabs showing a PDF are handled by the
  Connector's own PDF path when it is injected there, but Chrome does not let
  extensions script the viewer itself in every case. Such tabs may come back as
  `failed`; save those with the Connector button directly.
* **The popup closes when tabs are activated.** That is Chrome's behaviour, not a
  bug. The batch keeps running in the background; the toolbar badge shows
  progress (`3/12`) and reopening the popup shows the live list.
* **Group libraries.** Verification only reads your personal library, so items
  saved into a group show up as `unverified` even though they saved correctly.
* **Rate limits.** Reloading and saving many tabs from one publisher in quick
  succession can trip abuse detection. Increase *Pause between tabs* if a site
  starts returning captchas.

---

## Files

| File | Purpose |
|---|---|
| `manifest.json` | MV3 manifest. `debugger` is a required permission (Chrome does not allow it to be optional). |
| `background.js` | Service worker: the job engine, CDP plumbing, Connector discovery, verification. |
| `common.js` | Defaults, settings load/save, URL filtering. |
| `popup.*` | Popup UI: preflight checks, run/stop, live per-tab report, diagnostics. |
| `options.*` | Settings page. |

## Contributing

The one thing to know before changing anything: the direct-call path depends on
**private** Connector internals (`Zotero.Connector_Browser.onZoteroButtonElementClick`
and `Zotero.PageSaving.translators`), which Zotero can change in any release. The
click fallback is safer, since the `zotero.org/save` anchor is a deliberate,
documented-in-spirit feature. If a Connector update breaks the direct path, the
fallback should keep working — and **Diagnose this tab** will say which path is
live.

Zotero has declined to add batch saving to the Connector itself
([2016](https://forums.zotero.org/discussion/63091/save-all-tabs),
[2023](https://forums.zotero.org/discussion/106653/feature-request-for-web-connector-bulk-add)),
so this coupling is not a temporary workaround — it is the design.

There is no build step and no dependencies. Syntax-check before committing:

```sh
for f in common background popup options; do
  cp "$f.js" "/tmp/$f.mjs" && node --check "/tmp/$f.mjs" || echo "FAILED: $f.js"
done
```

## License

[MIT](LICENSE). No Zotero code is included or redistributed — ZoteroTabs only
calls into the Connector at runtime.

## Diagnostics

The popup's **Diagnose this tab** link runs a full check against the active tab and
prints, among other things, whether the Connector's isolated world is reachable
(direct-call path), how many translators it detected, and whether a synthesised
click arrives with `isTrusted: true` (fallback path). Use it first whenever a site
misbehaves.
