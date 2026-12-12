// Normalisation of Chrome history entries into the archive's record shape.

const ARCHIVABLE_SCHEMES = new Set(['http:', 'https:', 'ftp:', 'file:']);

/**
 * deviceId for a visit Chrome Sync brought in from another machine (VisitItem.isLocal
 * false). Chrome does not say which machine, and tagging it with this device's id would
 * claim it. The real id, when that machine's shard arrives, replaces it (putVisits).
 */
export const CHROME_SYNC_DEVICE = 'chrome-sync';

export const MAX_DEVICE_NAME = 40;
const DEVICE_ID_RE = /^(?:[0-9a-f]{8}|chrome-sync)$/;
const MAX_DEVICE_NAMES = 256;
// A peer clock a day fast is a misconfigured machine; a stamp further out than that is a
// hostile one, which would otherwise win every later rename for as long as it pleased.
const NAME_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * Device names as `{ [deviceId]: { name, at } }`, from anything: a peer's names file, or
 * a map stored by a build that kept bare strings (read as `at: 0`, so any stamped rename
 * beats it). Untrusted input, so ids, sizes and stamps are all checked.
 */
export function cleanDeviceNames(raw, now) {
  const out = {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out;
  let count = 0;
  for (const [id, value] of Object.entries(raw)) {
    if (count === MAX_DEVICE_NAMES) break;
    if (!DEVICE_ID_RE.test(id)) continue;
    const entry = typeof value === 'string' ? { name: value, at: 0 } : value;
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof entry.name !== 'string' ||
      !Number.isFinite(entry.at) ||
      entry.at < 0 ||
      entry.at > now + NAME_CLOCK_SKEW_MS
    ) {
      continue;
    }
    out[id] = { name: entry.name.trim().slice(0, MAX_DEVICE_NAME), at: entry.at };
    count++;
  }
  return out;
}

/**
 * Newest stamp wins, per device. An empty name is a stamped clear, so clearing syncs too.
 * Equal stamps fall back to comparing names, so every device settles on the same one
 * whichever order it read the files in.
 */
export function mergeDeviceNames(local, incoming) {
  const names = { ...local };
  let changed = false;
  for (const [id, theirs] of Object.entries(incoming)) {
    const mine = names[id];
    if (!mine || theirs.at > mine.at || (theirs.at === mine.at && theirs.name > mine.name)) {
      names[id] = theirs;
      changed = true;
    }
  }
  return { names, changed };
}

/**
 * Chrome gives session restore and Reopen closed tab the same 'reload' transition as F5,
 * and the API offers nothing to tell them apart. None of them is a new visit to a page,
 * and restore alone re-adds every open tab on each browser start, so none is archived.
 */
export function isReload(visit) {
  return visit?.transition === 'reload';
}

/** isLocal is absent before Chrome 115; treat that as local, as every visit was. */
export function visitDevice(visit, deviceId) {
  return visit?.isLocal === false ? CHROME_SYNC_DEVICE : deviceId;
}

/**
 * First 16 hex chars (8 bytes) of SHA-256(url). Collision odds across even a few
 * million URLs are negligible, and short keys keep the composite visit id compact.
 */
export async function urlHash(url) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
  const bytes = new Uint8Array(digest, 0, 8);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hostOf(url) {
  try {
    const hostname = new URL(url).hostname;
    // A trailing-dot FQDN (https://bank.example./x) is a real, navigable URL, but it
    // would otherwise never match a blocklist pattern for "bank.example", so strip it here
    // so every consumer (capture, blocklist matching, the page rollup) sees one host.
    return hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  } catch {
    return '';
  }
}

/** Chrome's own pages, the extension's own pages, and data: URLs are never archived. */
export function isArchivable(url) {
  if (!url) return false;
  try {
    return ARCHIVABLE_SCHEMES.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

export function visitId(hash, visitTime) {
  return `${hash}:${visitTime}`;
}

/**
 * Chrome reports visit times as floats with a sub-millisecond fraction. Rounding is
 * mandatory, not cosmetic: the rounded value is half of the dedupe key, so an
 * unrounded read of the same visit would land in a second row.
 */
export function normaliseTime(visitTime) {
  return Math.round(visitTime);
}

export async function makeRecord({ url, title, visitTime, transition, deviceId }) {
  const time = normaliseTime(visitTime);
  const hash = await urlHash(url);
  return {
    id: visitId(hash, time),
    urlHash: hash,
    url,
    title: title || '',
    host: hostOf(url),
    visitTime: time,
    transition: transition || 'link',
    deviceId,
  };
}

/** Shape check for records arriving from another device's shard file. */
export function isValidRecord(rec) {
  return (
    typeof rec === 'object' &&
    rec !== null &&
    typeof rec.id === 'string' &&
    typeof rec.url === 'string' &&
    isArchivable(rec.url) &&
    typeof rec.urlHash === 'string' &&
    typeof rec.title === 'string' &&
    rec.title.length <= 500 &&
    typeof rec.host === 'string' &&
    Number.isInteger(rec.visitTime) &&
    rec.id === visitId(rec.urlHash, rec.visitTime)
  );
}

/**
 * Confirms urlHash was actually derived from url. isValidRecord alone only checks that
 * a record's own fields are internally consistent (id matches urlHash+visitTime); a
 * shard line can still claim any hash for any URL, which would land it in the wrong
 * page's rollup and make it invisible to blocklist purge (which scans by URL). Async,
 * so it is checked separately from isValidRecord at the actual import boundary rather
 * than folded into that widely-used synchronous check.
 */
export async function urlHashMatches(rec) {
  return rec.urlHash === (await urlHash(rec.url));
}

/** Strip local-only fields before a record is written to a shard file. */
export function forExport(rec) {
  const { localSeq, ...rest } = rec;
  return rest;
}
