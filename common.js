// Shared constants, defaults and small helpers used by the popup, options page
// and the service worker.

/** Chrome Web Store ID of the Zotero Connector (stable; pinned by its manifest "key"). */
export const ZOTERO_CONNECTOR_ID = 'ekhagklcjbdpajgpjgmbionohlpdbjgc';

/** Zotero's local HTTP server. Used for liveness checks and save verification. */
export const ZOTERO_BASE = 'http://127.0.0.1:23119';

export const DEFAULTS = {
  // Reload each tab before saving. The Connector only knows which translator
  // applies to a page if it ran detection during that page's load, so tabs
  // restored from a previous session, or opened before the Connector woke up,
  // will otherwise be saved as a plain web page instead of a journal article.
  reloadFirst: true,

  // Bring each tab to the front while it is being saved. Slower and more
  // visually disruptive, but matches what the Connector sees when you click its
  // button by hand, which is what sites are tested against.
  activateTabs: true,

  // How long to wait for the page load to finish after a reload.
  loadTimeoutMs: 45000,

  // How long to wait for the Connector to finish translator detection. When we
  // can read the Connector's own detection state we poll it and continue as
  // soon as a translator appears; this is only the ceiling.
  detectTimeoutMs: 15000,

  // Blind settle delay used only when the Connector's detection state is not
  // readable (fallback trigger path).
  settleMs: 3500,

  // How long to wait for a new item to show up in Zotero after triggering a save.
  verifyTimeoutMs: 40000,

  // Pause between tabs, so we are not hammering a publisher with parallel
  // requests and so Zotero can work through its attachment queue.
  betweenTabsMs: 1200,

  // Skip a tab if another tab in the window already saved the same URL.
  skipDuplicateUrls: true,

  // Close each tab once its save is confirmed, so what is left open when the
  // run finishes is exactly the set of tabs that need attention. A tab is only
  // ever closed when Zotero has handed back a real item key for it, so this
  // requires verification to be on.
  closeSavedTabs: true,

  // Pages that yield a "multiple items" translator (search results, issue table
  // of contents, ...) make the Connector open a "Select Items" dialog, which
  // would stall an unattended batch. 'skip' leaves them alone, 'save' lets the
  // dialog open and waits.
  multipleItemPages: 'skip',

  // What to do with pages where no translator is detected. The Connector would
  // save these as a Web Page item rather than a journal article.
  noTranslator: 'save',

  // Hostnames to never save (one per line, matched as suffixes).
  blocklist: [],

  // Prefer calling the Connector's own save entry point directly over
  // synthesising a click. Both go through the Connector; the direct call is
  // more reliable. Turn off only for debugging.
  preferDirectCall: true,

  // Verify each save against Zotero's local API and report the item titles.
  verifySaves: true
};

export async function loadSettings() {
  const stored = await chrome.storage.sync.get('settings');
  return { ...DEFAULTS, ...(stored.settings || {}) };
}

export async function saveSettings(patch) {
  const current = await loadSettings();
  const next = { ...current, ...patch };
  await chrome.storage.sync.set({ settings: next });
  return next;
}

/**
 * A tab restored from a previous session but never activated is "lazy": Chrome
 * reports an empty `url` and puts the real one in `pendingUrl`. Reading only
 * `url` would classify a whole window of restored research tabs as unsavable.
 */
export function tabUrl(tab) {
  return tab.url || tab.pendingUrl || '';
}

/** Tabs we can never save: the Connector cannot inject into them. */
export function tabIsSavable(tab) {
  const url = tabUrl(tab);
  if (!url) return { ok: false, reason: 'No URL (tab never loaded)' };
  if (!/^https?:\/\//i.test(url)) return { ok: false, reason: `Not a web page (${url.split(':')[0]}:)` };
  return { ok: true };
}

export function hostnameOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

export function isBlocked(url, blocklist) {
  const host = hostnameOf(url);
  return blocklist.some((entry) => {
    const e = entry.trim().toLowerCase().replace(/^\*?\./, '');
    return e && (host === e || host.endsWith('.' + e));
  });
}
