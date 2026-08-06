const $ = (id) => document.getElementById(id);

const ICONS = {
  pending: '·', working: '◐', saved: '✓', failed: '✕',
  skipped: '–', unverified: '?', duplicate: '⧉'
};

let currentWindowId = null;

function renderChecks(st) {
  const rows = [];
  rows.push(st.zoteroRunning
    ? '<div><span class="good">✓</span> Zotero is running</div>'
    : '<div><span class="bad">✕ Zotero is not running</span> — start Zotero first</div>');
  rows.push(st.hasDebugger
    ? '<div><span class="good">✓</span> DevTools Protocol access available</div>'
    : '<div><span class="bad">✕ Debugger API unavailable</span> — reload the extension on chrome://extensions</div>');
  $('checks').innerHTML = rows.join('');
}

function renderJob(job) {
  const list = $('list');
  if (!job) { list.innerHTML = ''; $('summary').textContent = ''; return; }

  list.innerHTML = job.items.map((it) => {
    const saved = it.saved?.length
      ? it.saved.map((s) => `${s.itemType}: ${s.title}`).join(' · ')
      : '';
    const detail = [saved || it.detail || '', it.closed ? 'tab closed' : '']
      .filter(Boolean).join(' · ');
    return `<li class="s-${it.status}${it.closed ? ' closed' : ''}">
      <span class="icon">${ICONS[it.status] || '·'}</span>
      <span>
        <span class="title" title="${escapeAttr(it.url)}">${escapeHtml(it.title)}</span>
        ${detail ? `<span class="detail">${escapeHtml(detail)}</span>` : ''}
      </span>
    </li>`;
  }).join('');

  const n = (s) => job.items.filter((i) => i.status === s).length;
  const closed = job.items.filter((i) => i.closed).length;
  const left = job.items.length - closed;
  // "duplicate" is called out separately from "skipped": a duplicate is a tab
  // whose document did save, which is a success, not something needing action.
  const parts = [`${n('saved')} saved`];
  if (n('duplicate')) parts.push(`${n('duplicate')} duplicate${n('duplicate') === 1 ? '' : 's'}`);
  if (n('unverified')) parts.push(`${n('unverified')} unverified`);
  if (n('failed')) parts.push(`${n('failed')} failed`);
  if (n('skipped')) parts.push(`${n('skipped')} skipped`);
  $('summary').textContent = job.running
    ? `Working… ${n('saved')} saved, ${closed} closed`
    : `${parts.join(' · ')} — ${left} tab${left === 1 ? '' : 's'} left open`;

  $('cancel').classList.toggle('hidden', !job.running);
  $('run').disabled = job.running;
  $('run').textContent = job.running ? 'Saving…' : 'Save tabs in this window';

  $('recovery').classList.toggle('hidden', job.running);
  $('reopen').disabled = !closed;
  $('reopen').textContent = closed
    ? `Reopen ${closed} closed tab${closed === 1 ? '' : 's'}`
    : 'No tabs were closed';
}

/** Plain-text report: every tab, its outcome, why, and its URL. */
function reportText(job) {
  if (!job) return '';
  const n = (s) => job.items.filter((i) => i.status === s).length;
  const lines = [
    `ZoteroTabs report`,
    `started  ${job.startedAt}`,
    `finished ${job.finishedAt || '(still running)'}`,
    `${job.items.length} tabs — ${n('saved')} saved, ${n('unverified')} unverified, `
      + `${n('failed')} failed, ${n('skipped')} skipped, `
      + `${job.items.filter((i) => i.closed).length} closed`,
    job.interrupted ? 'RUN WAS INTERRUPTED' : '',
    ''
  ].filter((l) => l !== '');

  for (const it of job.items) {
    lines.push(`[${it.status}]${it.closed ? ` [closed: ${it.closedReason || 'reason not recorded'}]` : ''} ${it.title}`);
    lines.push(`    url:    ${it.url}`);
    if (it.detail) lines.push(`    detail: ${it.detail}`);
    if (it.translator) lines.push(`    translator: ${it.translator}`);
    for (const s of it.saved || []) lines.push(`    item:   ${s.itemType} — ${s.title} (${s.key})`);
  }
  lines.push('');
  lines.push(`settings: ${JSON.stringify(job.settings)}`);
  return lines.join('\n');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const escapeAttr = escapeHtml;

async function refresh() {
  const st = await chrome.runtime.sendMessage({ type: 'get-state' });
  renderChecks(st);

  const tabs = await chrome.tabs.query({ currentWindow: true });
  const savable = tabs.filter((t) => /^https?:\/\//i.test(t.url || '')).length;

  const ready = st.zoteroRunning && st.hasDebugger;
  $('run').disabled = !ready || !savable || !!st.job?.running;
  if (!st.job?.running) {
    $('run').textContent = savable
      ? `Save ${savable} tab${savable === 1 ? '' : 's'} in this window`
      : 'No savable tabs in this window';
  }

  $('hint').textContent = st.settings.reloadFirst
    ? 'Each tab is reloaded first so the Connector can detect the right translator, then saved.'
    : 'Reload-before-save is off — tabs opened before the Connector woke up may save as plain web pages.';

  renderJob(st.job);
}

$('run').addEventListener('click', async () => {
  const win = await chrome.windows.getCurrent();
  currentWindowId = win.id;
  $('run').disabled = true;
  $('run').textContent = 'Starting…';
  const res = await chrome.runtime.sendMessage({ type: 'run', windowId: currentWindowId });
  if (res?.error) {
    $('hint').textContent = res.error;
    $('run').disabled = false;
    await refresh();
  }
});

$('cancel').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'cancel' });
  $('cancel').textContent = 'Stopping after this tab…';
});

$('copy-report').addEventListener('click', async () => {
  const st = await chrome.runtime.sendMessage({ type: 'get-state' });
  if (!st.job) { $('hint').textContent = 'No report to copy yet.'; return; }
  await navigator.clipboard.writeText(reportText(st.job));
  $('copy-report').textContent = 'Copied';
  setTimeout(() => { $('copy-report').textContent = 'Copy full report'; }, 1800);
});

$('reopen').addEventListener('click', async () => {
  const win = await chrome.windows.getCurrent();
  const res = await chrome.runtime.sendMessage({ type: 'reopen-closed', windowId: win.id });
  $('hint').textContent = res?.error
    ? res.error
    : `Reopened ${res.reopened} tab${res.reopened === 1 ? '' : 's'}.`;
});

$('open-options').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

$('diagnose').addEventListener('click', async (e) => {
  e.preventDefault();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  const pre = $('diag');
  pre.classList.remove('hidden');
  pre.textContent = 'Running diagnostics on the active tab…';
  const res = await chrome.runtime.sendMessage({ type: 'diagnose', tabId: tab.id });
  pre.textContent = (res.steps || [])
    .map((s) => `${s.label.padEnd(38, ' ')} ${s.value}`).join('\n');
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'job-update') renderJob(msg.job);
});

refresh();
setInterval(refresh, 4000);
