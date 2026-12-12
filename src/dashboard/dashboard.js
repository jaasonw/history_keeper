import { getMeta, setMeta, deleteVisit, deletePage, getDeviceNames, setDeviceName } from '../lib/db.js';
import { initTheme, mountThemeToggle } from '../lib/theme.js';
import { CHROME_SYNC_DEVICE } from '../lib/record.js';
import {
  query,
  relevanceQuery,
  stats,
  deviceBreakdown,
  invalidatePageCache,
  collapseRuns,
} from '../lib/search.js';
import {
  chooseDirectory,
  directoryPickerBlockedReason,
  loadDirectory,
  verifyPermission,
  syncNow,
  syncEnvironmentDetail,
  buildSnapshot,
  importFromFile,
} from '../lib/sync.js';

const PAGE_SIZE = 100;
const AUTO_SYNC_MS = 5 * 60 * 1000;
const TYPING_DEBOUNCE_MS = 140;
const BACKFILL_CHECK_MS = 10_000;

const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat();

const state = {
  page: 0,
  filters: {},
  dirHandle: null,
  dirUsable: false,
  /**
   * Incremented per search so a slow query cannot overwrite the results of a faster
   * one the user triggered afterwards by typing another character.
   */
  generation: 0,
  sortTouched: false,
  thisDevice: '',
  // { [deviceId]: { name, at } }, this device's label included; synced (syncNames).
  deviceNames: {},
};

function deviceName(id) {
  const named = state.deviceNames[id]?.name;
  if (named) return named;
  if (id && id === state.thisDevice) return 'this device';
  if (id === CHROME_SYNC_DEVICE) return 'via Chrome Sync';
  return id || 'unknown device';
}

// ------------------------------------------------------------------ utilities

/**
 * Chrome's own favicon cache, which already holds an icon for anything the browser has
 * loaded (no fetch, no storage), and it covers history archived long before thumbnails
 * existed. Chrome serves a neutral globe for a URL it has no icon for.
 */
function faviconUrl(url) {
  return `${chrome.runtime.getURL('/_favicon/')}?pageUrl=${encodeURIComponent(url)}&size=32`;
}

/**
 * A 16px broken-image glyph reads as a bug rather than as "no icon", and _favicon/ does
 * fail wholesale until the extension is reloaded after the manifest gained the
 * permission. Collapsing the element leaves the row exactly as it was before icons.
 */
function hideIfBroken(img) {
  img.addEventListener('error', () => {
    img.style.visibility = 'hidden';
  });
}

function formatWhen(ms) {
  const d = new Date(ms);
  return `${d.toLocaleDateString(undefined, { year: '2-digit', month: 'short', day: '2-digit' })} ${d
    .toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}

function formatAgo(ms) {
  if (!ms) return 'never';
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

function formatBytes(bytes) {
  if (typeof bytes !== 'number') return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit += 1;
  }
  return `${n < 10 && unit > 0 ? n.toFixed(1) : Math.round(n)} ${units[unit]}`;
}

function startOfDay(value) {
  if (!value) return null;
  const d = new Date(`${value}T00:00:00`);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

function endOfDay(value) {
  const start = startOfDay(value);
  return start === null ? null : start + 24 * 60 * 60 * 1000 - 1;
}

function banner(id, text, { kind = '', progress = null, action = null } = {}) {
  let el = $(id);
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    $('banners').append(el);
  }
  el.className = `banner ${kind}`;
  el.replaceChildren();

  const span = document.createElement('span');
  span.textContent = text;
  el.append(span);

  if (progress) {
    const bar = document.createElement('progress');
    bar.max = progress.max;
    bar.value = progress.value;
    el.append(bar);
  }
  if (action) {
    const button = document.createElement('button');
    button.textContent = action.label;
    button.addEventListener('click', action.onClick);
    el.append(button);
  }
}

function clearBanner(id) {
  $(id)?.remove();
}

// --------------------------------------------------------------------- stats

async function renderStats() {
  const s = await stats();
  $('stat-visits').textContent = nf.format(s.visits);
  $('stat-pages').textContent = nf.format(s.pages);
  $('stat-oldest').textContent = s.oldest
    ? new Date(s.oldest).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    : '–';
  $('stat-span').textContent =
    s.oldest && s.newest ? nf.format(Math.max(1, Math.round((s.newest - s.oldest) / 86400000))) : '–';
  $('stat-size').textContent = formatBytes(s.bytes);

  const list = $('top-hosts');
  list.replaceChildren();
  for (const { host, count } of s.topHosts) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    // Same icon as the result rows, from the same cache. A host has no single page URL,
    // so its own root stands in, which is the page Chrome caches an origin's icon under.
    if (host) {
      const icon = document.createElement('img');
      icon.className = 'thumb';
      icon.src = faviconUrl(`https://${host}/`);
      icon.alt = '';
      icon.loading = 'lazy';
      hideIfBroken(icon);
      button.append(icon);
    }
    const label = document.createElement('span');
    label.textContent = host || '(no host)';
    button.append(label);
    button.title = `Filter to ${host}`;
    button.addEventListener('click', () => {
      $('host').value = host;
      runSearch(0);
    });
    const badge = document.createElement('span');
    badge.className = 'count';
    badge.textContent = nf.format(count);
    li.append(button, badge);
    list.append(li);
  }
}

// -------------------------------------------------------------------- search

function readFilters() {
  return {
    text: $('q').value.trim(),
    host: $('host').value.trim().toLowerCase(),
    from: startOfDay($('from').value),
    to: endOfDay($('to').value),
  };
}

/**
 * Relevance ordering only means anything with search text, so the control follows the
 * text box until the user overrides it themselves.
 */
function effectiveSort(hasText) {
  if (state.sortTouched) return $('sort').value;
  const wanted = hasText ? 'relevance' : 'time';
  $('sort').value = wanted;
  return wanted;
}

async function runSearch(page = 0) {
  const generation = ++state.generation;
  state.page = page;
  state.filters = readFilters();

  const sort = effectiveSort(Boolean(state.filters.text));
  $('sort').disabled = !state.filters.text;

  const started = performance.now();
  const args = { ...state.filters, limit: PAGE_SIZE, offset: page * PAGE_SIZE };
  const result = sort === 'relevance' ? await relevanceQuery(args) : await query(args);

  // A later keystroke already superseded this search.
  if (generation !== state.generation) return;

  const elapsed = Math.round(performance.now() - started);
  renderRows(sort === 'relevance' ? result.rows : collapseRuns(result.rows), sort);

  if (!result.rows.length) {
    $('result-summary').textContent = state.filters.text
      ? `Nothing matches “${state.filters.text}”.`
      : 'No matches.';
  } else if (sort === 'relevance') {
    $('result-summary').textContent =
      `${nf.format(result.matched)} matching page${result.matched === 1 ? '' : 's'}, ` +
      `best first · ${elapsed} ms`;
  } else {
    $('result-summary').textContent =
      `${nf.format(result.rows.length)} visit${result.rows.length === 1 ? '' : 's'} on this page · ${elapsed} ms`;
  }

  $('page-label').textContent = `Page ${page + 1}`;
  $('prev').disabled = page === 0;
  $('next').disabled = !result.hasMore;
}

// Search on every keystroke, but only after the user pauses, otherwise a fast typist
// queues a full scan per character.
let debounceTimer = null;
function scheduleSearch() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => runSearch(0), TYPING_DEBOUNCE_MS);
}

/**
 * Write `parts` into `node` as text nodes and <mark>s, falling back to `plain`.
 *
 * Node by node, never innerHTML: every character here is an archived title, URL, or page
 * body, and none of it has been anywhere near a sanitiser.
 */
function appendParts(node, parts, plain) {
  if (!parts?.length) {
    node.textContent = plain;
    return;
  }
  for (const part of parts) {
    if (part.hit) {
      const hit = document.createElement('mark');
      hit.textContent = part.text;
      node.append(hit);
    } else {
      node.append(document.createTextNode(part.text));
    }
  }
}

function renderRows(rows, sort) {
  const list = $('results');
  list.replaceChildren();

  if (!rows.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.style.gridColumn = '1 / -1';
    li.textContent = 'Nothing archived matches those filters.';
    list.append(li);
    return;
  }

  for (const row of rows) {
    const li = document.createElement('li');

    // Always the site's favicon, never the page's stored thumbnail: one icon per site
    // is what makes a long list scannable, and a per-page preview image made identical
    // rows look unrelated.
    const thumb = document.createElement('img');
    thumb.className = 'thumb';
    thumb.src = faviconUrl(row.url);
    thumb.alt = '';
    thumb.loading = 'lazy';
    hideIfBroken(thumb);

    const when = document.createElement('span');
    when.className = 'when';
    when.textContent = formatWhen(row.visitTime);

    const entry = document.createElement('div');
    entry.className = 'entry';
    const link = document.createElement('a');
    link.href = row.url;
    link.target = '_blank';
    link.rel = 'noreferrer noopener';
    appendParts(link, row.titleParts, row.title || row.url);
    link.title = row.url;
    const url = document.createElement('span');
    url.className = 'url';
    url.textContent = row.url;
    entry.append(link, url);

    // Only set when the page matched on its stored text rather than its title or address,
    // so its presence is the answer to "why is this here?".
    if (row.snippet?.length) {
      const snippet = document.createElement('span');
      snippet.className = 'snippet';
      appendParts(snippet, row.snippet, '');
      entry.append(snippet);
    }

    // The count and the ✕ share the trailing column: the delete button reserves its slot
    // even while hidden, so the badge does not shift when the row is hovered.
    const actions = document.createElement('div');
    actions.className = 'row-actions';

    // A relevance row stands for a whole page and a time row for a run of folded visits
    // (collapseRuns); either way the count says how many, and ✕ removes all of them.
    if (row.visitCount > 1) {
      const visits = document.createElement('span');
      visits.className = 'visit-count';
      visits.textContent = `${nf.format(row.visitCount)}×`;
      visits.title =
        sort === 'relevance'
          ? `${nf.format(row.visitCount)} visits to this page`
          : `${nf.format(row.visitCount)} visits in a row to this page or a variant of its address`;
      actions.append(visits);
    }

    // A page row can span several devices, so only a visit row names one.
    if (sort !== 'relevance') {
      const device = document.createElement('span');
      device.className = 'visit-count';
      device.textContent = deviceName(row.deviceId);
      device.title = `Captured on device ${row.deviceId || 'unknown'}`;
      actions.append(device);
    }

    const remove = document.createElement('button');
    remove.className = 'row-delete';
    remove.textContent = '✕';
    remove.title =
      sort === 'relevance'
        ? 'Delete this page and all its visits from the archive'
        : row.ids.length > 1
          ? `Delete these ${row.ids.length} visits from the archive`
          : 'Delete this visit from the archive';
    // The visible label is '✕', which screen readers don't announce usefully, so reuse
    // the descriptive title text as the accessible name instead of writing a second one.
    remove.setAttribute('aria-label', remove.title);
    remove.addEventListener('click', async () => {
      try {
        if (sort === 'relevance') await deletePage(row.urlHash);
        else for (const id of row.ids) await deleteVisit(id);
        invalidatePageCache();
        li.remove();
        await renderStats();
      } catch (err) {
        banner('init-error', `Delete failed: ${err.message}`, { kind: 'error' });
      }
    });

    actions.append(remove);
    li.append(when, thumb, entry, actions);
    list.append(li);
  }
}

// ---------------------------------------------------------------------- sync

async function refreshSyncPanel() {
  // No picker in this context: say why up front rather than letting the click fail, and
  // leave the snapshot/import path, which works everywhere, as the way through.
  const blocked = directoryPickerBlockedReason();
  if (blocked) {
    state.dirHandle = null;
    state.dirUsable = false;
    $('sync-status').textContent = blocked;
    $('sync-status').className = 'warn';
    $('connect').disabled = true;
    $('sync-now').disabled = true;
    $('sync-detail').textContent =
      `Download snapshot and Import file still work here. (${syncEnvironmentDetail()})`;
    return;
  }

  state.dirHandle = await loadDirectory();

  if (!state.dirHandle) {
    state.dirUsable = false;
    $('sync-status').textContent = 'Not connected.';
    $('sync-status').className = 'muted';
    $('connect').textContent = 'Connect folder';
    $('sync-now').disabled = true;
    return;
  }

  state.dirUsable = await verifyPermission(state.dirHandle);
  $('connect').textContent = state.dirUsable ? 'Change folder' : 'Reconnect folder';
  $('sync-now').disabled = !state.dirUsable;

  if (state.dirUsable) {
    $('sync-status').textContent = `Connected to “${state.dirHandle.name}”.`;
    $('sync-status').className = 'ok';
  } else {
    // Chrome dropped the grant, which it may do after a browser restart.
    $('sync-status').textContent = `“${state.dirHandle.name}” needs permission again.`;
    $('sync-status').className = 'warn';
  }

  const lastSync = await getMeta('lastSyncTime', null);
  const lastExport = await getMeta('lastExportAt', null);
  $('sync-detail').textContent = `Last sync ${formatAgo(lastSync)} · last export ${formatAgo(lastExport)}`;
}

let syncInFlight = false;

async function doSync({ interactive = false } = {}) {
  // The 5-minute timer only checks state.dirUsable, not the button's disabled state, so
  // it can fire while a manual sync is still running. Concurrent File System Access
  // writes to the same shard silently clobber each other, so this guard makes doSync
  // safe to call re-entrantly.
  if (syncInFlight) return;
  if (!state.dirHandle) return;
  if (!(await verifyPermission(state.dirHandle, { request: interactive }))) {
    await refreshSyncPanel();
    return;
  }

  syncInFlight = true;
  $('sync-now').disabled = true;
  $('sync-status').textContent = 'Syncing…';
  $('sync-status').className = 'muted';
  try {
    const result = await syncNow(state.dirHandle, (name, done, total) => {
      $('sync-status').textContent = `Importing ${name} (${done}/${total})…`;
    });
    await refreshSyncPanel();
    $('sync-detail').textContent =
      `Exported ${nf.format(result.exported)} · imported ${nf.format(result.added)} new ` +
      `from ${result.filesRead} file${result.filesRead === 1 ? '' : 's'}` +
      (result.contentExported || result.contentImported
        ? ` · page text ${nf.format(result.contentExported)} out, ${nf.format(result.contentImported)} in`
        : '');
    if (result.added || result.titled || result.contentImported) invalidatePageCache();
    if (result.namesChanged) state.deviceNames = await getDeviceNames();
    await renderStats();
    await runSearch(state.page);
  } catch (err) {
    $('sync-status').textContent = `Sync failed: ${err.message}`;
    $('sync-status').className = 'warn';
  } finally {
    syncInFlight = false;
    $('sync-now').disabled = !state.dirUsable;
  }
}

// ------------------------------------------------------------------- banners

async function refreshBackfillBanner() {
  const complete = await getMeta('backfillComplete', false);
  const started = await getMeta('backfillStartedAt', null);
  if (complete || !started) {
    clearBanner('backfill-banner');
    return false;
  }

  const total = await getMeta('backfillTotal', 0);
  const done = await getMeta('backfillDone', 0);
  banner('backfill-banner', `Reading Chrome history: ${nf.format(done)} of ${nf.format(total)} pages`, {
    progress: { max: Math.max(total, 1), value: done },
  });
  return true;
}

let backfillTimer = null;

/** While a backfill or re-scan runs, keep the banner and counters moving. */
async function watchBackfill() {
  if (backfillTimer || !(await refreshBackfillBanner())) return;
  backfillTimer = setInterval(async () => {
    const running = await refreshBackfillBanner();
    invalidatePageCache(); // pages are streaming in behind us
    await renderStats();
    if (running) return;
    clearInterval(backfillTimer);
    backfillTimer = null;
    await runSearch(state.page);
    // The run ends by dropping the peer shard bookmarks, so a sync now reads every peer
    // shard again and restores real device ids without waiting for the 5-minute timer.
    if (state.dirUsable) await doSync();
  }, 2000);
}

async function refreshSnapshotBanner() {
  if (!(await getMeta('snapshotDue', false))) return;
  banner('snapshot-banner', 'Backup snapshot is due.', {
    action: { label: 'Download now', onClick: () => downloadSnapshot() },
  });
}

// ------------------------------------------------------------ backup buttons

async function downloadSnapshot() {
  $('backup-detail').textContent = 'Building snapshot…';
  try {
    const blob = await buildSnapshot();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `history-keeper-${new Date().toISOString().slice(0, 10)}.ndjson`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);

    await setMeta('snapshotDue', false);
    clearBanner('snapshot-banner');
    $('backup-detail').textContent = `Snapshot written (${(blob.size / 1048576).toFixed(1)} MB).`;
  } catch (err) {
    $('backup-detail').textContent = `Snapshot failed: ${err.message}`;
  }
}

async function handleImport(file) {
  $('backup-detail').textContent = `Reading ${file.name}…`;
  try {
    const { added, titled, total } = await importFromFile(file, (done, all) => {
      $('backup-detail').textContent = `Merging ${done}/${all}…`;
    });
    $('backup-detail').textContent =
      `Merged ${nf.format(added)} new of ${nf.format(total)} records` +
      (titled ? `, and filled in ${nf.format(titled)} missing title${titled === 1 ? '' : 's'}.` : '.');
    invalidatePageCache();
    await renderStats();
    await runSearch(0);
  } catch (err) {
    $('backup-detail').textContent = `Import failed: ${err.message}`;
  }
}

// --------------------------------------------------------------------- wiring

$('search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  clearTimeout(debounceTimer);
  runSearch(0);
});

$('q').addEventListener('input', scheduleSearch);
$('q').addEventListener('keydown', (event) => {
  // There is no Search button any more, so Enter means "skip the debounce".
  if (event.key === 'Enter') {
    event.preventDefault();
    clearTimeout(debounceTimer);
    runSearch(0);
  }
});
$('host').addEventListener('input', scheduleSearch);
$('from').addEventListener('change', () => runSearch(0));
$('to').addEventListener('change', () => runSearch(0));

$('sort').addEventListener('change', () => {
  state.sortTouched = true;
  runSearch(0);
});

$('clear').addEventListener('click', () => {
  $('q').value = '';
  $('host').value = '';
  $('from').value = '';
  $('to').value = '';
  state.sortTouched = false;
  runSearch(0);
});

$('prev').addEventListener('click', () => runSearch(Math.max(0, state.page - 1)));
$('next').addEventListener('click', () => runSearch(state.page + 1));

$('connect').addEventListener('click', async () => {
  try {
    if (state.dirHandle && !state.dirUsable) {
      await verifyPermission(state.dirHandle, { request: true });
    } else {
      await chooseDirectory();
    }
    await refreshSyncPanel();
    await doSync({ interactive: true });
  } catch (err) {
    if (err.name !== 'AbortError') {
      $('sync-status').textContent = `Could not open folder: ${err.message}`;
      $('sync-status').className = 'warn';
    }
  }
});

$('sync-now').addEventListener('click', () => doSync({ interactive: true }));
$('snapshot').addEventListener('click', () => downloadSnapshot());
$('import-btn').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', (event) => {
  const file = event.target.files[0];
  if (file) handleImport(file);
  event.target.value = '';
});

$('load-devices').addEventListener('click', async () => {
  const button = $('load-devices');
  button.disabled = true;
  button.textContent = 'Counting…';
  const rows = await deviceBreakdown();
  const list = $('devices');
  list.replaceChildren();
  for (const { id, count } of rows) {
    const li = document.createElement('li');
    const own = id === state.thisDevice;
    const name = document.createElement('input');
    name.type = 'text';
    name.maxLength = 40;
    name.placeholder = own ? 'this device' : id === CHROME_SYNC_DEVICE ? 'via Chrome Sync' : id || 'unknown';
    name.value = state.deviceNames[id]?.name || '';
    name.title = `Device ${id || 'unknown'}`;
    name.setAttribute('aria-label', `Name for device ${id || 'unknown'}`);
    name.disabled = !id;
    name.addEventListener('change', async () => {
      state.deviceNames = await setDeviceName(id, name.value);
      await runSearch(state.page);
    });
    const badge = document.createElement('span');
    badge.className = 'count';
    badge.textContent = nf.format(count);
    li.append(name, badge);
    list.append(li);
  }
  button.remove();
});

// ----------------------------------------------------------------- lifecycle

// Ahead of init() and unawaited: the archive queries below take long enough that waiting
// on them would leave the page in the wrong flavour while they run.
initTheme();

async function init() {
  await mountThemeToggle($('theme'));
  state.thisDevice = (await getMeta('deviceId')) || '';
  state.deviceNames = await getDeviceNames();
  $('device-badge').textContent = state.thisDevice || '…';

  await renderStats();
  await runSearch(0);
  await refreshSyncPanel();
  await refreshSnapshotBanner();

  await watchBackfill();
  // A re-scan can start from the options page while this tab is open.
  setInterval(watchBackfill, BACKFILL_CHECK_MS);

  // The dashboard is the only context that can touch the sync folder, so it syncs on
  // open and then on a timer for as long as the tab stays around.
  if (state.dirUsable) await doSync();
  setInterval(() => {
    if (state.dirUsable && document.visibilityState === 'visible') doSync();
  }, AUTO_SYNC_MS);

  if (location.hash === '#sync' && state.dirHandle) await doSync({ interactive: true });
}

init().catch((err) => {
  console.error(err);
  banner('init-error', `Dashboard failed to start: ${err.message}`, { kind: 'error' });
});
