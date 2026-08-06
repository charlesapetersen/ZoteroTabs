// ZoteroTabs — save every tab in a window to Zotero through the Zotero Connector.
//
// How it works
// ------------
// The Connector deliberately exposes no API to other extensions: its manifest
// has no "externally_connectable", it registers no onMessageExternal handler,
// and the one hook a page can reach (an <a href="https://www.zotero.org/save">
// element) is guarded by `e.isTrusted`, which a normal dispatchEvent cannot
// satisfy.
//
// So we drive the Connector the same way DevTools would, over the Chrome
// DevTools Protocol via chrome.debugger, and we do it in the tab itself so the
// save runs with that tab's cookies and session (essential for JSTOR, ProQuest
// and anything else behind a paywall or proxy):
//
//   1. Direct call (preferred). Runtime.evaluate inside the Connector's own
//      content-script isolated world, calling
//      Zotero.Connector_Browser.onZoteroButtonElementClick() — the exact
//      function the Connector's toolbar button ends up calling.
//   2. Trusted click (fallback). Inject an <a href="https://www.zotero.org/save">
//      element and click it with Input.dispatchMouseEvent, which produces a
//      genuinely trusted event, so the Connector's own click handler takes it.
//
// Either way the Connector does all the real work: translator selection,
// metadata extraction, PDF download, saving into the collection selected in
// Zotero. We never parse a page ourselves.

import {
  DEFAULTS, ZOTERO_BASE, ZOTERO_CONNECTOR_ID, loadSettings, tabIsSavable, tabUrl, isBlocked
} from './common.js';

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

/**
 * setTimeout in chunks, touching a chrome API between chunks. An MV3 service
 * worker is torn down after ~30s of inactivity, and a plain await of a long
 * timer counts as inactivity.
 */
async function sleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const chunk = Math.min(20000, end - Date.now());
    await new Promise((r) => setTimeout(r, chunk));
    try { await chrome.runtime.getPlatformInfo(); } catch { /* keepalive only */ }
  }
}

const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------------------
// chrome.debugger / CDP wrappers
// ---------------------------------------------------------------------------

function cdp(target, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(target, method, params, (result) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(result);
    });
  });
}

function attachDebugger(target) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach(target, '1.3', () => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve();
    });
  });
}

function detachDebugger(target) {
  return new Promise((resolve) => {
    try {
      chrome.debugger.detach(target, () => { void chrome.runtime.lastError; resolve(); });
    } catch { resolve(); }
  });
}

// "debugger" must be a required manifest permission — Chrome rejects it as an
// optional one. The API object being present is the authoritative signal.
export async function hasDebuggerPermission() {
  if (typeof chrome.debugger === 'undefined') return false;
  try { return await chrome.permissions.contains({ permissions: ['debugger'] }); }
  catch { return true; }
}

// ---------------------------------------------------------------------------
// Zotero local server
// ---------------------------------------------------------------------------

// Zotero's local server drops any request that carries an Origin header unless
// it also carries this one. It is an anti-CSRF measure: a web page cannot set a
// custom header without a CORS preflight, which Zotero refuses. Chrome attaches
// Origin: chrome-extension://<id> to our fetches, so without this every request
// fails at the socket, which reads as "Zotero is not running".
const ZOTERO_HEADERS = { 'Zotero-Allowed-Request': 'true' };

async function zoteroIsRunning() {
  try {
    const res = await fetch(`${ZOTERO_BASE}/connector/ping`, {
      method: 'GET', headers: ZOTERO_HEADERS
    });
    return res.ok;
  } catch { return false; }
}

/** Verbose variant for diagnostics: says *why* Zotero could not be reached. */
async function zoteroProbe() {
  try {
    const res = await fetch(`${ZOTERO_BASE}/connector/ping`, {
      method: 'GET', headers: ZOTERO_HEADERS
    });
    const version = res.headers.get('X-Zotero-Version') || '?';
    return res.ok ? `yes (HTTP ${res.status}, Zotero ${version})` : `refused (HTTP ${res.status})`;
  } catch (e) {
    return `NO — ${e.message}`;
  }
}

/** Newest top-level items, used to work out what a save actually produced. */
async function zoteroTopItems(limit = 50) {
  const url = `${ZOTERO_BASE}/api/users/0/items/top`
    + `?limit=${limit}&sort=dateAdded&direction=desc&format=json`;
  const res = await fetch(url, { headers: ZOTERO_HEADERS });
  if (!res.ok) throw new Error(`Zotero local API returned ${res.status}`);
  const json = await res.json();
  return json.map((it) => ({
    key: it.key,
    itemType: it.data?.itemType || 'unknown',
    url: it.data?.url || '',
    title: it.data?.title || it.data?.caseName || it.data?.subject || '(untitled)'
  }));
}

function hostKey(u) {
  try { return new URL(u).hostname.replace(/^www\./i, '').toLowerCase(); }
  catch { return ''; }
}

/**
 * Decide whether items that just appeared in the library actually belong to
 * this tab. "A new item exists" is not proof on its own — Zotero can finish a
 * previous tab's save while we are watching for this one, and attributing that
 * to the wrong tab would close a tab that never saved.
 */
function attributeSave(fresh, tabUrl) {
  if (!fresh.length) return { items: [], note: null };

  const want = hostKey(tabUrl);
  const matched = fresh.filter((f) => f.url && hostKey(f.url) === want);
  if (matched.length) return { items: matched, note: null };

  // No host match. A single new item during this tab's window is almost
  // certainly this tab's — items with no URL (books, some PDFs) land here too.
  if (fresh.length === 1) {
    return { items: fresh, note: fresh[0].url ? `item URL ${hostKey(fresh[0].url)}` : null };
  }

  return {
    items: [],
    note: `${fresh.length} new items appeared, none matching this page`
  };
}

/** Poll until items appear that were not present in `beforeKeys`. */
async function waitForNewItems(beforeKeys, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    await sleep(1200);
    try {
      const items = await zoteroTopItems();
      const fresh = items.filter((i) => !beforeKeys.has(i.key));
      if (fresh.length) {
        // Give Zotero a moment in case a second item lands in the same save.
        await sleep(800);
        try {
          const again = await zoteroTopItems();
          return again.filter((i) => !beforeKeys.has(i.key));
        } catch { return fresh; }
      }
      last = items;
    } catch { /* Zotero may be busy; keep polling */ }
  }
  void last;
  return [];
}

// ---------------------------------------------------------------------------
// Tab helpers
// ---------------------------------------------------------------------------

/**
 * Reload a tab and resolve when it has finished loading again. We wait for a
 * 'loading' status before accepting 'complete', otherwise the still-current
 * 'complete' from the previous page resolves us immediately.
 */
function reloadAndWait(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let sawLoading = false;
    let settled = false;

    const finish = (ok, note) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(hardTimer);
      clearTimeout(graceTimer);
      resolve({ ok, note });
    };

    const onUpdated = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status === 'complete' && sawLoading) finish(true);
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    const hardTimer = setTimeout(() => finish(false, 'load timed out'), timeoutMs);

    // If the reload never even flips the tab to 'loading' (cached no-op, or a
    // page that refuses to reload), don't hang on it.
    const graceTimer = setTimeout(async () => {
      if (sawLoading) return;
      try {
        const t = await chrome.tabs.get(tabId);
        if (t.status === 'complete') finish(true, 'no reload observed');
      } catch { finish(false, 'tab closed'); }
    }, 4000);

    chrome.tabs.reload(tabId, { bypassCache: false }).catch(() => finish(false, 'reload failed'));
  });
}

/**
 * Close a tab without taking the window (or the browser) down with it. Chrome
 * closes a window when its last tab goes, so if this is the last one we leave a
 * fresh New Tab page behind first.
 */
async function closeTabSafely(item, windowId, reason) {
  // Single choke point for tab destruction. Every close must name a reason and
  // satisfy it, so a tab can never be closed by an unrelated code path.
  const justified = reason === 'confirmed save'
    ? item.status === 'saved' && (item.saved?.length > 0)
    : reason === 'duplicate of a tab that saved' && item.status === 'duplicate';
  if (!justified) {
    console.error('[ZoteroTabs] refused to close a tab without justification',
      { reason, status: item.status, url: item.url });
    return false;
  }
  try {
    const remaining = await chrome.tabs.query({ windowId });
    if (remaining.length <= 1) {
      await chrome.tabs.create({ windowId, active: false });
    }
    await chrome.tabs.remove(item.tabId);
    return true;
  } catch {
    return false;
  }
}

function waitForComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve({ ok });
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') finish(true);
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.get(tabId)
      .then((t) => { if (t.status === 'complete') finish(true); })
      .catch(() => finish(false));
  });
}

// ---------------------------------------------------------------------------
// Injected functions (run in our own isolated world in the target page)
// ---------------------------------------------------------------------------

/**
 * Place an anchor the Connector's click handler will accept, at a spot where it
 * actually wins hit-testing, and report the point to click.
 */
function placeTriggerAnchor() {
  document.getElementById('__zoterotabs_trigger__')?.remove();

  const a = document.createElement('a');
  a.id = '__zoterotabs_trigger__';
  a.href = 'https://www.zotero.org/save';
  a.setAttribute('aria-hidden', 'true');
  a.textContent = '​';
  Object.assign(a.style, {
    position: 'fixed', display: 'block', margin: '0', padding: '0', border: '0',
    width: '48px', height: '24px', opacity: '0', background: 'transparent',
    pointerEvents: 'auto', zIndex: '2147483647'
  });

  // If the Connector is not there to intercept, make sure we never navigate the
  // user's tab to zotero.org/save. The Connector's handler is a capture-phase
  // listener on document that calls stopPropagation, so when it is present this
  // listener never runs — which is precisely how we detect that it handled it.
  window.__zoteroTabsAnchorFired = false;
  a.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    window.__zoteroTabsAnchorFired = true;
  });

  (document.body || document.documentElement).appendChild(a);

  const vw = window.innerWidth, vh = window.innerHeight;
  const candidates = [
    [8, 8], [vw / 2 - 24, vh / 2 - 12], [vw - 64, 8], [8, vh - 40], [vw - 64, vh - 40]
  ];
  for (const [left, top] of candidates) {
    a.style.left = Math.max(0, Math.round(left)) + 'px';
    a.style.top = Math.max(0, Math.round(top)) + 'px';
    const r = a.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (document.elementFromPoint(x, y) === a) return { ok: true, x, y };
  }
  const r = a.getBoundingClientRect();
  return { ok: false, x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function readTriggerResult() {
  const fired = window.__zoteroTabsAnchorFired === true;
  document.getElementById('__zoterotabs_trigger__')?.remove();
  delete window.__zoteroTabsAnchorFired;
  return { fired };
}

/** Soft check: is the Connector installed and enabled for this page? */
async function connectorResourceReachable(id) {
  try {
    const res = await fetch(`chrome-extension://${id}/images/treeitem-webpage-gray.png`);
    return res.ok;
  } catch { return false; }
}

// ---------------------------------------------------------------------------
// Talking to the Connector's content-script world over CDP
// ---------------------------------------------------------------------------

/**
 * Collect execution contexts for a tab, then find the one belonging to the
 * Zotero Connector by feature-testing it rather than matching on a name.
 */
async function findConnectorWorld(target, contexts) {
  let mainFrameId = null;
  try {
    const tree = await cdp(target, 'Page.getFrameTree');
    mainFrameId = tree?.frameTree?.frame?.id || null;
  } catch { /* Page domain unavailable; fall back to checking every world */ }

  const candidates = contexts.filter((c) =>
    c.auxData && c.auxData.isDefault === false
    && (!mainFrameId || c.auxData.frameId === mainFrameId));

  for (const ctx of candidates) {
    try {
      const res = await cdp(target, 'Runtime.evaluate', {
        contextId: ctx.id,
        returnByValue: true,
        expression: `typeof Zotero !== 'undefined'
          && !!(Zotero.Connector_Browser && Zotero.Connector_Browser.onZoteroButtonElementClick)
          && !!Zotero.PageSaving`
      });
      if (res?.result?.value === true) return ctx.id;
    } catch { /* context may be gone; try the next */ }
  }
  return null;
}

/** Read the Connector's own translator-detection state. */
async function readDetection(target, contextId) {
  const res = await cdp(target, 'Runtime.evaluate', {
    contextId,
    returnByValue: true,
    expression: `JSON.stringify({
      count: (Zotero.PageSaving.translators || []).length,
      label: (Zotero.PageSaving.translators || [])[0]?.label || null,
      itemType: (Zotero.PageSaving.translators || [])[0]?.itemType || null
    })`
  });
  try { return JSON.parse(res.result.value); }
  catch { return { count: 0, label: null, itemType: null }; }
}

/**
 * Wait for the Connector to detect a translator. This is the principled version
 * of "reload the page first and give it a second": we watch the Connector's own
 * state instead of guessing a delay.
 */
async function waitForDetection(target, contexts, contextId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let latest = { count: 0, label: null, itemType: null };
  let ctx = contextId;
  while (Date.now() < deadline) {
    try {
      latest = await readDetection(target, ctx);
      if (latest.count > 0) return { detection: latest, contextId: ctx };
    } catch {
      // The document navigated out from under us — a proxy hop, a cookie wall,
      // or an SPA route change. The old context is dead; find the new one.
      const next = await findConnectorWorld(target, contexts).catch(() => null);
      if (!next) return { detection: latest, contextId: ctx };
      ctx = next;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return { detection: latest, contextId: ctx };
}

// ---------------------------------------------------------------------------
// Triggering a save in one tab
// ---------------------------------------------------------------------------

/**
 * Attach the debugger to a tab and keep it attached across the reload, so that:
 *
 *  - focus emulation is in force *while the Connector runs detection*, not just
 *    when we trigger the save. Chrome marks tabs in an occluded or minimised
 *    window hidden, which throttles their timers and makes some sites defer the
 *    very content a translator needs. This tells the renderer it is focused and
 *    active regardless of what the user is doing in other windows.
 *  - we learn immediately if the debugger cannot attach (DevTools already open
 *    on the tab), instead of reloading a tab we were never going to save.
 */
async function openDebugSession(tabId) {
  const target = { tabId };
  const contexts = [];
  const onEvent = (source, method, params) => {
    if (source.tabId !== tabId) return;
    // A navigation invalidates every context from the previous document.
    if (method === 'Runtime.executionContextsCleared') contexts.length = 0;
    if (method === 'Runtime.executionContextCreated') contexts.push(params.context);
  };

  chrome.debugger.onEvent.addListener(onEvent);
  try {
    await attachDebugger(target);
  } catch (e) {
    chrome.debugger.onEvent.removeListener(onEvent);
    throw e;
  }

  const session = { target, contexts, onEvent };
  // Both are best-effort: neither is required for a save to work.
  try { await cdp(target, 'Runtime.enable'); } catch { /* non-fatal */ }
  try {
    await cdp(target, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    session.focusEmulated = true;
  } catch { session.focusEmulated = false; }
  return session;
}

async function closeDebugSession(session) {
  if (!session) return;
  chrome.debugger.onEvent.removeListener(session.onEvent);
  await detachDebugger(session.target); // also drops focus emulation
}

/**
 * @returns {Promise<{triggered:boolean, method:string, translator:?string,
 *                    itemType:?string, note:?string}>}
 */
async function triggerSaveForTab(session, settings) {
  const { target, contexts } = session;
  const tabId = target.tabId;

  {
    let contextId = null;
    let detection = { count: 0, label: null, itemType: null };

    if (settings.preferDirectCall) {
      try { contextId = await findConnectorWorld(target, contexts); }
      catch { contextId = null; }
      if (!contextId) {
        // The Connector injects at document_start, so its world normally exists
        // well before load completes — but give a slow renderer one more go
        // before falling back to the click path.
        await new Promise((r) => setTimeout(r, 600));
        try { contextId = await findConnectorWorld(target, contexts); } catch { /* fall back */ }
      }
    }

    if (contextId) {
      const detected = await waitForDetection(target, contexts, contextId, settings.detectTimeoutMs);
      detection = detected.detection;
      contextId = detected.contextId;

      if (detection.itemType === 'multiple' && settings.multipleItemPages === 'skip') {
        return {
          triggered: false, method: 'direct', translator: detection.label,
          itemType: detection.itemType,
          note: 'Multiple-item page — would open Zotero’s "Select Items" dialog'
        };
      }
      if (detection.count === 0 && settings.noTranslator === 'skip') {
        return {
          triggered: false, method: 'direct', translator: null, itemType: null,
          note: 'No translator detected — would save as a plain web page'
        };
      }

      const res = await cdp(target, 'Runtime.evaluate', {
        contextId,
        returnByValue: true,
        // Not awaited: the returned promise only settles once the whole save
        // (including PDF download) is finished, which we verify separately.
        expression: `(function () {
          try { Zotero.Connector_Browser.onZoteroButtonElementClick(); return 'ok'; }
          catch (e) { return 'error: ' + e; }
        })()`
      });
      const value = res?.result?.value;
      if (value === 'ok') {
        return {
          triggered: true, method: 'direct', translator: detection.label,
          itemType: detection.itemType, note: null
        };
      }
      return {
        triggered: false, method: 'direct', translator: detection.label,
        itemType: detection.itemType, note: String(value || 'direct call failed')
      };
    }

    // ---- Fallback: synthesise a trusted click on a zotero.org/save anchor ----
    await sleep(settings.settleMs);

    const [placed] = await chrome.scripting.executeScript({
      target: { tabId }, func: placeTriggerAnchor
    });
    const spot = placed?.result;
    if (!spot) return { triggered: false, method: 'click', note: 'could not inject trigger' };
    if (!spot.ok) {
      await chrome.scripting.executeScript({ target: { tabId }, func: readTriggerResult });
      return { triggered: false, method: 'click', note: 'page overlay blocked the trigger' };
    }

    const common = { x: spot.x, y: spot.y, button: 'left', clickCount: 1 };
    await cdp(target, 'Input.dispatchMouseEvent',
      { type: 'mouseMoved', x: spot.x, y: spot.y, button: 'none', buttons: 0 });
    await cdp(target, 'Input.dispatchMouseEvent', { ...common, type: 'mousePressed', buttons: 1 });
    await cdp(target, 'Input.dispatchMouseEvent', { ...common, type: 'mouseReleased', buttons: 0 });
    await new Promise((r) => setTimeout(r, 300));

    const [after] = await chrome.scripting.executeScript({
      target: { tabId }, func: readTriggerResult
    });
    if (after?.result?.fired) {
      // Our own listener ran, so the Connector did not intercept the click.
      return {
        triggered: false, method: 'click',
        note: 'Zotero Connector did not respond on this page'
      };
    }
    return { triggered: true, method: 'click', translator: null, itemType: null, note: null };
  }
}

// ---------------------------------------------------------------------------
// Job state
// ---------------------------------------------------------------------------

const state = { job: null, cancel: false };
let badgeClearTimer = null;

async function publish() {
  const job = state.job;
  // session survives service-worker restarts; local survives a browser restart,
  // which matters because closing tabs destroys the only other copy of a URL.
  try { await chrome.storage.session.set({ job }); } catch { /* ignore */ }
  if (job && !job.running) {
    try { await chrome.storage.local.set({ lastReport: job }); } catch { /* ignore */ }
  }
  chrome.runtime.sendMessage({ type: 'job-update', job }).catch(() => {});

  if (badgeClearTimer) { clearTimeout(badgeClearTimer); badgeClearTimer = null; }
  if (job?.running) {
    const done = job.items.filter((i) => i.status !== 'pending' && i.status !== 'working').length;
    chrome.action.setBadgeText({ text: `${done}/${job.items.length}` });
    chrome.action.setBadgeBackgroundColor({ color: '#CC2936' });
  } else {
    const saved = job ? job.items.filter((i) => i.status === 'saved').length : 0;
    chrome.action.setBadgeText({ text: saved ? String(saved) : '' });
    chrome.action.setBadgeBackgroundColor({ color: '#2E7D32' });
    badgeClearTimer = setTimeout(() => chrome.action.setBadgeText({ text: '' }), 20000);
  }
}

/**
 * A service-worker restart kills any in-flight run, but the stored report still
 * claims to be running, which leaves the popup showing "Saving…" with the run
 * button disabled forever. Reconcile once at startup.
 */
const reconciled = (async () => {
  try {
    const { job } = await chrome.storage.session.get('job');
    if (!job?.running || state.job) return;
    job.running = false;
    job.finishedAt = nowIso();
    job.interrupted = true;
    for (const it of job.items) {
      if (it.status === 'pending' || it.status === 'working') {
        it.status = 'failed';
        it.detail = 'Interrupted — the extension restarted mid-run';
      }
    }
    if (state.job) return; // a new run started while we were reading
    await chrome.storage.session.set({ job });
    await chrome.storage.local.set({ lastReport: job });
  } catch { /* best effort */ }
})();

/** Reopen every tab this run closed, for when a save was attributed wrongly. */
async function reopenClosedTabs(windowId) {
  const stored = await chrome.storage.session.get('job');
  const local = await chrome.storage.local.get('lastReport');
  const job = state.job || stored.job || local.lastReport;
  if (!job) return { error: 'No report to restore from.' };

  const urls = job.items.filter((i) => i.closed && /^https?:/i.test(i.url)).map((i) => i.url);
  if (!urls.length) return { error: 'That run closed no tabs.' };

  for (const url of urls) {
    await chrome.tabs.create({ windowId, url, active: false }).catch(() => {});
  }
  return { ok: true, reopened: urls.length };
}

function setItem(index, patch) {
  Object.assign(state.job.items[index], patch);
  return publish();
}

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

/** Everything that can fail fast, so the popup gets a real error message. */
export async function preflight() {
  if (state.job?.running) return { error: 'A save is already running.' };
  if (!(await hasDebuggerPermission())) {
    return { error: 'The debugger API is unavailable. Reload the extension on chrome://extensions and try again.' };
  }
  if (!(await zoteroIsRunning())) {
    return { error: 'Zotero is not running (no response on 127.0.0.1:23119). Start Zotero and try again.' };
  }
  return { ok: true };
}

export async function runJob(windowId) {
  const pre = await preflight();
  if (pre.error) return pre;

  const settings = await loadSettings();
  const tabs = await chrome.tabs.query({ windowId });
  const seenUrls = new Set();

  const items = tabs.map((tab) => {
    const url = tabUrl(tab);
    const base = {
      tabId: tab.id, url, title: tab.title || url || '(untitled)',
      status: 'pending', detail: '', translator: null, saved: [],
      closed: false, closedReason: null
    };
    const savable = tabIsSavable(tab);
    if (!savable.ok) return { ...base, status: 'skipped', detail: savable.reason };
    if (isBlocked(url, settings.blocklist)) return { ...base, status: 'skipped', detail: 'Blocklisted host' };
    if (settings.skipDuplicateUrls) {
      if (seenUrls.has(url)) {
        return { ...base, status: 'duplicate', detail: 'Same URL as an earlier tab' };
      }
      seenUrls.add(url);
    }
    return base;
  });

  state.cancel = false;
  state.job = {
    id: `${Date.now()}`, windowId, startedAt: nowIso(), finishedAt: null,
    running: true, items, settings
  };
  await publish();

  const originalActiveTab = tabs.find((t) => t.active)?.id;
  const savedUrls = new Set();

  for (let i = 0; i < items.length; i++) {
    if (items[i].status !== 'pending') continue; // already filtered out above
    if (state.cancel) { await setItem(i, { status: 'skipped', detail: 'Cancelled' }); continue; }

    const { tabId } = items[i];
    await setItem(i, { status: 'working', detail: 'Preparing…' });

    try {
      // The tab may have been closed since we enumerated.
      let tab;
      try { tab = await chrome.tabs.get(tabId); }
      catch { await setItem(i, { status: 'failed', detail: 'Tab was closed' }); continue; }

      if (settings.activateTabs) {
        await chrome.tabs.update(tabId, { active: true }).catch(() => {});
        await new Promise((r) => setTimeout(r, 250));
      }

      // Attach before reloading, so focus emulation covers translator detection.
      let session;
      try {
        session = await openDebugSession(tabId);
      } catch (e) {
        const msg = /already attached|Another debugger/i.test(String(e?.message || e))
          ? 'DevTools is open on this tab — close it and rerun'
          : `Could not attach debugger: ${e?.message || e}`;
        await setItem(i, { status: 'failed', detail: msg });
        continue;
      }

      let result;
      let before = null;
      try {
        if (settings.reloadFirst) {
          await setItem(i, { detail: 'Reloading…' });
          const loaded = await reloadAndWait(tabId, settings.loadTimeoutMs);
          if (!loaded.ok) await setItem(i, { detail: `Load: ${loaded.note || 'incomplete'}` });
        } else if (tab.status !== 'complete') {
          await waitForComplete(tabId, settings.loadTimeoutMs);
        }

        await setItem(i, { detail: 'Waiting for the Connector…' });

        before = settings.verifySaves
          ? new Set((await zoteroTopItems().catch(() => [])).map((it) => it.key))
          : null;

        result = await triggerSaveForTab(session, settings);
      } finally {
        await closeDebugSession(session);
      }

      if (!result.triggered) {
        await setItem(i, {
          status: result.note?.startsWith('Multiple-item') || result.note?.startsWith('No translator')
            ? 'skipped' : 'failed',
          detail: result.note || 'Could not trigger the Connector',
          translator: result.translator || null
        });
        continue;
      }

      await setItem(i, {
        detail: result.translator ? `Saving with ${result.translator}…` : 'Saving…',
        translator: result.translator || null
      });

      if (settings.verifySaves && before) {
        const fresh = await waitForNewItems(before, settings.verifyTimeoutMs);
        // Attribute against the URL the tab actually ended on, which may differ
        // from where it started after a proxy or cookie-wall redirect.
        const finalUrl = await chrome.tabs.get(tabId).then((t) => t.url, () => items[i].url);
        const { items: mine, note } = attributeSave(fresh, finalUrl);

        if (mine.length) {
          await setItem(i, {
            status: 'saved',
            detail: [mine.map((f) => f.itemType).join(', '), note].filter(Boolean).join(' · '),
            saved: mine.map((f) => ({ key: f.key, title: f.title, itemType: f.itemType }))
          });
          savedUrls.add(items[i].url);
          // Confirmed in the library — the tab has done its job.
          if (settings.closeSavedTabs) {
            const closed = await closeTabSafely(items[i], windowId, 'confirmed save');
            await setItem(i, closed
              ? { closed: true, closedReason: 'confirmed save' }
              : { detail: `${items[i].detail} · could not close tab` });
          }
        } else if (fresh.length) {
          await setItem(i, { status: 'unverified', detail: note || 'Could not attribute the new item to this tab' });
        } else {
          await setItem(i, {
            status: 'unverified',
            detail: 'Triggered, but no new item appeared in Zotero within the timeout'
          });
        }
      } else {
        // No verification means no item key, and without proof a save landed we
        // will not close the tab.
        await setItem(i, {
          status: 'saved',
          detail: settings.closeSavedTabs
            ? 'Triggered — left open (verification is off)'
            : 'Triggered'
        });
      }
    } catch (e) {
      await setItem(i, { status: 'failed', detail: String(e?.message || e) });
    }

    if (i < items.length - 1) await sleep(settings.betweenTabsMs);
  }

  // A duplicate of a tab that saved holds content that is already in Zotero, so
  // closing it is safe. This is the ONLY case other than a confirmed save in
  // which a tab is ever closed, and it records why.
  if (settings.closeSavedTabs) {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.closed || it.status !== 'duplicate' || !savedUrls.has(it.url)) continue;
      if (await closeTabSafely(it, windowId, 'duplicate of a tab that saved')) {
        await setItem(i, {
          closed: true,
          closedReason: 'duplicate of a tab that saved',
          detail: 'Same document as a tab that saved'
        });
      }
    }
  }

  // Only worth restoring if it is still there — we may have just closed it.
  if (originalActiveTab) {
    const stillOpen = await chrome.tabs.get(originalActiveTab).then(() => true, () => false);
    if (stillOpen) await chrome.tabs.update(originalActiveTab, { active: true }).catch(() => {});
  }

  state.job.running = false;
  state.job.finishedAt = nowIso();
  await publish();
  return { ok: true, job: state.job };
}

// ---------------------------------------------------------------------------
// Diagnostics — one tab, verbose, no save unless asked
// ---------------------------------------------------------------------------

export async function diagnose(tabId) {
  const out = { steps: [], ok: false };
  const push = (label, value) => out.steps.push({ label, value });

  push('Zotero reachable (127.0.0.1:23119)', await zoteroProbe());
  try {
    const items = await zoteroTopItems(1);
    push('Zotero local read API', `OK (newest: ${items[0]?.itemType || 'library empty'})`);
  } catch (e) {
    push('Zotero local read API', `unavailable — ${e.message}`);
  }
  push('debugger API available', await hasDebuggerPermission() ? 'yes' : 'NO');

  let tab;
  try { tab = await chrome.tabs.get(tabId); }
  catch { push('tab', 'could not read tab'); return out; }
  push('tab URL', tab.url || '(none)');

  const savable = tabIsSavable(tab);
  if (!savable.ok) { push('savable', savable.reason); return out; }

  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId }, func: connectorResourceReachable,
      args: [ZOTERO_CONNECTOR_ID]
    });
    push('Zotero Connector installed & enabled', res?.result ? 'yes' : 'no / not reachable');
  } catch (e) { push('Connector resource check', String(e.message || e)); }

  if (!(await hasDebuggerPermission())) return out;

  let session;
  try {
    try {
      session = await openDebugSession(tabId);
    } catch (e) {
      push('chrome.debugger attach', `FAILED — ${e?.message || e}`);
      return out;
    }
    const { target, contexts } = session;
    push('chrome.debugger attach', 'OK');
    push('focus emulation (works in background windows)',
      session.focusEmulated ? 'enabled' : 'unavailable');

    await new Promise((r) => setTimeout(r, 400));
    push('execution contexts seen', String(contexts.length));
    push('isolated worlds', contexts.filter((c) => c.auxData?.isDefault === false)
      .map((c) => c.name || '(unnamed)').join(', ') || 'none');

    const contextId = await findConnectorWorld(target, contexts);
    push('Connector world reachable (direct-call path)', contextId ? 'YES' : 'no');

    if (contextId) {
      const det = await readDetection(target, contextId);
      push('translators detected', det.count ? `${det.count} — ${det.label} (${det.itemType || 'single'})` : '0');
      try {
        const pref = await cdp(target, 'Runtime.evaluate', {
          contextId, returnByValue: true,
          expression: `String(Zotero.Prefs.get('firstUse'))`
        });
        push('Connector firstUse prompt pending', String(pref?.result?.value));
      } catch { /* optional */ }
      out.ok = true;
    }

    // Trusted-click path check: place the anchor, click it with a harmless
    // href so nothing is saved, and confirm the event arrived trusted.
    const [placed] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        document.getElementById('__zt_diag__')?.remove();
        const a = document.createElement('a');
        a.id = '__zt_diag__';
        a.href = '#zoterotabs-diagnostic';
        Object.assign(a.style, {
          position: 'fixed', left: '8px', top: '8px', width: '48px', height: '24px',
          opacity: '0', zIndex: '2147483647', display: 'block'
        });
        window.__ztDiag = null;
        a.addEventListener('click', (e) => {
          e.preventDefault();
          window.__ztDiag = { fired: true, isTrusted: e.isTrusted };
        });
        (document.body || document.documentElement).appendChild(a);
        const r = a.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        return { x, y, hit: document.elementFromPoint(x, y)?.id === '__zt_diag__' };
      }
    });
    const p = placed?.result;
    if (p?.hit) {
      const c = { x: p.x, y: p.y, button: 'left', clickCount: 1 };
      await cdp(target, 'Input.dispatchMouseEvent', { ...c, type: 'mousePressed', buttons: 1 });
      await cdp(target, 'Input.dispatchMouseEvent', { ...c, type: 'mouseReleased', buttons: 0 });
      await new Promise((r) => setTimeout(r, 250));
      const [read] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => { const v = window.__ztDiag; document.getElementById('__zt_diag__')?.remove(); return v; }
      });
      push('synthetic click delivered', read?.result?.fired ? 'yes' : 'no');
      push('click was isTrusted (fallback path)', read?.result?.isTrusted === true ? 'YES' : 'no');
    } else {
      push('trigger element hit-testable', 'no — page overlay in the way');
    }
  } catch (e) {
    push('error', String(e?.message || e));
  } finally {
    await closeDebugSession(session);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case 'get-state': {
        await reconciled;
        const stored = await chrome.storage.session.get('job');
        const local = await chrome.storage.local.get('lastReport');
        sendResponse({
          job: state.job || stored.job || local.lastReport || null,
          zoteroRunning: await zoteroIsRunning(),
          hasDebugger: await hasDebuggerPermission(),
          settings: await loadSettings()
        });
        break;
      }
      case 'reopen-closed': sendResponse(await reopenClosedTabs(msg.windowId)); break;
      case 'run': {
        // Respond before starting: the job outlives the popup, which Chrome
        // closes as soon as we activate a different tab.
        const pre = await preflight();
        if (pre.error) { sendResponse(pre); break; }
        sendResponse({ started: true });
        runJob(msg.windowId).catch((e) => console.error('[ZoteroTabs] job failed', e));
        break;
      }
      case 'cancel': state.cancel = true; sendResponse({ ok: true }); break;
      case 'diagnose': sendResponse(await diagnose(msg.tabId)); break;
      default: sendResponse({ error: 'unknown message' });
    }
  })();
  return true; // async response
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'save-all-tabs') return;
  const win = await chrome.windows.getLastFocused();
  await runJob(win.id);
});

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.sync.get('settings');
  if (!stored.settings) await chrome.storage.sync.set({ settings: DEFAULTS });
});
