import { DEFAULTS, loadSettings } from './common.js';

const BOOLS = ['reloadFirst', 'activateTabs', 'skipDuplicateUrls', 'closeSavedTabs',
  'preferDirectCall', 'verifySaves'];
const NUMBERS = ['loadTimeoutMs', 'detectTimeoutMs', 'settleMs', 'verifyTimeoutMs', 'betweenTabsMs'];
const SELECTS = ['multipleItemPages', 'noTranslator'];

const $ = (id) => document.getElementById(id);

/**
 * Closing a tab is irreversible for the user, so it is only allowed on a
 * verified save. Rather than let the two settings contradict each other, keep
 * verification pinned on whenever closing is enabled.
 */
function syncVerifyLock() {
  const closing = $('closeSavedTabs').checked;
  if (closing) $('verifySaves').checked = true;
  $('verifySaves').disabled = closing;
  $('verifySaves').title = closing
    ? 'Required while “Close each tab once its save is confirmed” is on'
    : '';
}

function apply(settings) {
  for (const k of BOOLS) $(k).checked = !!settings[k];
  for (const k of NUMBERS) $(k).value = settings[k];
  for (const k of SELECTS) $(k).value = settings[k];
  $('blocklist').value = (settings.blocklist || []).join('\n');
  syncVerifyLock();
}

$('closeSavedTabs').addEventListener('change', syncVerifyLock);

function collect() {
  const out = {};
  for (const k of BOOLS) out[k] = $(k).checked;
  for (const k of NUMBERS) out[k] = Math.max(0, Number($(k).value) || DEFAULTS[k]);
  for (const k of SELECTS) out[k] = $(k).value;
  out.blocklist = $('blocklist').value.split('\n').map((s) => s.trim()).filter(Boolean);
  if (out.closeSavedTabs) out.verifySaves = true;
  return out;
}

function flash(text) {
  $('status').textContent = text;
  setTimeout(() => { $('status').textContent = ''; }, 2000);
}

$('save').addEventListener('click', async () => {
  await chrome.storage.sync.set({ settings: { ...DEFAULTS, ...collect() } });
  flash('Saved.');
});

$('reset').addEventListener('click', async () => {
  await chrome.storage.sync.set({ settings: { ...DEFAULTS } });
  apply(DEFAULTS);
  flash('Defaults restored.');
});

apply(await loadSettings());
