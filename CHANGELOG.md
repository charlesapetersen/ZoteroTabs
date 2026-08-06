# Changelog

All notable changes to ZoteroTabs are recorded here. Versions follow
[Semantic Versioning](https://semver.org/).

## [1.0.0] — 2026-08-05

First release.

### Added

- Save every tab in the current Chrome window to Zotero through the Zotero
  Connector, in one click, with full item metadata and PDFs.
- Two trigger paths over the Chrome DevTools Protocol: a direct call into the
  Connector's own content-script world
  (`Zotero.Connector_Browser.onZoteroButtonElementClick`), falling back to a
  synthesised trusted click on a `zotero.org/save` anchor.
- Reload-then-wait-for-detection: watches the Connector's own
  `Zotero.PageSaving.translators` state rather than guessing a settle delay, so
  a restored tab is saved as a journal article rather than a web page.
- Per-save verification against Zotero's local read API, reporting the item
  type and title that actually landed in the library.
- Tabs close as their saves are confirmed, leaving only tabs needing attention.
- CDP focus emulation, so runs are reliable while you work in other windows.
- Live report with per-tab outcomes, **Copy full report**, and **Reopen closed
  tabs**; reports persist across browser restarts.
- Diagnostics panel for a single tab.
- Settings for reload, tab activation, duplicate handling, multi-item and
  no-translator pages, a host blocklist, and all timeouts.

### Notes

- Verified end to end against ProQuest Dissertations & Theses: 30 tabs, 18
  unique documents saved as `thesis` items via the ProQuest translator, 12
  duplicate tabs closed.
- Requests Chrome's `debugger` permission, which cannot be optional. Chrome
  shows a "started debugging this browser" bar while a run is in progress.
