// --- Simple Levenshtein distance for fuzzy matching ---
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const v0 = Array(b.length + 1).fill(0);
  const v1 = Array(b.length + 1).fill(0);
  for (let i = 0; i <= b.length; i++) v0[i] = i;
  for (let i = 0; i < a.length; i++) {
    v1[0] = i + 1;
    for (let j = 0; j < b.length; j++) {
      const cost = a[i] === b[j] ? 0 : 1;
      v1[j + 1] = Math.min(v1[j] + 1, v0[j + 1] + 1, v0[j] + cost);
    }
    for (let j = 0; j <= b.length; j++) v0[j] = v1[j];
  }
  return v1[b.length];
}

// --- Fuzzy match for artist/title ---
function fuzzyMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;
  if (levenshtein(a, b) <= 2) return true;
  return false;
}

// --- Web Scrobbler-inspired sanitization for deduplication ---
function sanitizeTrackInfo({ artist, title }) {
  // Remove ' - Topic' from artist
  let a = (artist || '').replace(/\s*-\s*Topic$/i, '').trim();
  let t = (title || '').trim();
  // Remove extra whitespace, normalize dashes
  a = a.replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ');
  t = t.replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ');
  // Remove trailing/leading punctuation
  a = a.replace(/^[\s\-:–—•·]+|[\s\-:–—•·]+$/g, '');
  t = t.replace(/^[\s\-:–—•·]+|[\s\-:–—•·]+$/g, '');
  // Lowercase for dedupe
  return { artist: a.toLowerCase(), title: t.toLowerCase() };
}

importScripts('crypto-js.min.js');

const LFM_ROOT = 'https://ws.audioscrobbler.com/2.0/';
const RECENT_FETCH_LIMIT = 200;
const DEDUPE_WINDOW_MINUTES = 5;
const DEFAULT_RECENCY_WINDOW_MINUTES = 14 * 24 * 60;
// Extra lookback for Last.fm recent fetch used solely for deduplication.
const DEDUPE_ADDITIONAL_LOOKBACK_MINUTES = 24 * 60;

let DEBUG_ENABLED = false;

function setDebugEnabled(enabled) {
  DEBUG_ENABLED = !!enabled;
}

function logDebug(...args) {
  if (!DEBUG_ENABLED) return;
  console.debug(...args);
}

function getSync(keysOrDefaults) {
  return new Promise((resolve) => {
    chrome.storage.sync.get(keysOrDefaults, resolve);
  });
}

function getLocal(keysOrDefaults) {
  return new Promise((resolve) => {
    chrome.storage.local.get(keysOrDefaults, resolve);
  });
}

// Initialize runtime debug flag from persisted settings.
getSync({ debugLogging: false }).then(({ debugLogging }) => {
  setDebugEnabled(debugLogging);
}).catch(() => {
  setDebugEnabled(false);
});

// Normalize artist/title for Last.fm lookups (strip common noise)
function normalizeForLookup(s) {
  let x = (s || '').trim();
  // Remove bracketed/parenthetical suffixes often unrelated to album matching.
  x = x.replace(/\s*\[[^\]]*\]\s*$/g, '');
  x = x.replace(/\s*\([^)]*\)\s*$/g, '');
  // Remove common video/edition tags.
  x = x.replace(/\b(official\s*video|official\s*audio|music\s*video|lyrics?)\b/ig, '').trim();
  // Collapse spaces and normalize dashes.
  x = x.replace(/[\u2013\u2014]/g, '-').replace(/\s+-\s+/g, ' - ').replace(/\s+/g, ' ').trim();
  // Remove trailing punctuation.
  x = x.replace(/[\s\-:–—•·]+$/g, '').trim();
  return x;
}

async function getCreds() {
  const [sync, local] = await Promise.all([
    getSync(['apiKey', 'apiSecret', 'lfmSession']),
    getLocal(['apiSecret', 'lfmSession'])
  ]);

  return {
    apiKey: sync.apiKey || '',
    apiSecret: local.apiSecret || sync.apiSecret || '',
    lfmSession: local.lfmSession || sync.lfmSession || null,
  };
}

function md5(s) { return CryptoJS.MD5(s).toString(); }

async function fetchRecent(limit = RECENT_FETCH_LIMIT, sinceEpochSec = 0) {
  const { apiKey, lfmSession } = await getCreds();
  if (!lfmSession?.name || !apiKey) return [];

  const params = new URLSearchParams({
    method: 'user.getRecentTracks',
    user: lfmSession.name,
    api_key: apiKey,
    limit: String(limit),
    format: 'json'
  });

  const r = await fetch(`${LFM_ROOT}?${params.toString()}`);
  const j = await r.json();
  const arr = j?.recenttracks?.track || [];

  return arr
    .map(t => {
      const artist = t?.artist?.['#text'] || '';
      const title = t?.name || '';
      const uts = Number(t?.date?.uts); // not present for now-playing
      const album = (t?.album && (t.album['#text'] || t.album.title || '')) || '';
      return (artist && title && Number.isFinite(uts))
        ? { artist, title, timestamp: uts, album }
        : null;
    })
    .filter(Boolean)
    .filter(it => !sinceEpochSec || it.timestamp >= sinceEpochSec);
}

function buildSig(params, secret) {
  const filtered = Object.keys(params)
    .filter(k => k !== 'format')
    .sort()
    .map(k => k + params[k])
    .join('') + secret;
  return md5(filtered);
}

function parseLastFmError(json) {
  if (!json || typeof json !== 'object') return null;
  if (json.error) {
    const msg = json.message || 'Unknown Last.fm error';
    return new Error(`Last.fm error ${json.error}: ${msg}`);
  }
  return null;
}

async function postScrobbles(batch) {
  const { apiKey, apiSecret, lfmSession } = await getCreds();
  if (!lfmSession?.key) throw new Error('Not authed to Last.fm');

  // Build multi-scrobble payload
  const params = {
    method: 'track.scrobble',
    api_key: apiKey,
    sk: lfmSession.key,
    format: 'json'
  };
  batch.forEach((it, i) => {
    params[`artist[${i}]`] = it.artist;
    params[`track[${i}]`] = it.title;
    params[`timestamp[${i}]`] = String(it.timestamp);
    if (it.album) params[`album[${i}]`] = it.album;
    if (it.albumArtist) params[`albumArtist[${i}]`] = it.albumArtist;
  });
  params.api_sig = buildSig(params, apiSecret);

  const body = new URLSearchParams(params);
  const r = await fetch(LFM_ROOT, { method: 'POST', body });
  if (!r.ok) {
    throw new Error(`Last.fm HTTP ${r.status}`);
  }
  const j = await r.json();
  const err = parseLastFmError(j);
  if (err) throw err;
  return j;
}

// Best-effort album enrichment via Last.fm track.getInfo for items missing album
// When aggressive mode is enabled, budgets are higher and we are more willing to accept compilation-like albums.
function filterAlbumChoice(title, aggressive) {
  const t = (title || '').trim();
  if (!t) return '';
  // Avoid obvious compilation/greatest hits unless aggressive mode
  const bad = /(compilation|greatest\s+hits|best\s+of|anthology|singles\s+collection)/i;
  if (!aggressive && bad.test(t)) return '';
  return t;
}

async function enrichAlbumsViaLastFM(items, maxLookups = 14, perLookupMs = 2000, overallMs = 6000, opts = { aggressive: false }) {
  const { apiKey } = await getCreds();
  if (!apiKey) return items;
  const out = [];
  const now = Date.now();
  const startAll = now;
  const LOG = DEBUG_ENABLED; // verbose debug for album enrichment
  const cacheKeys = items.map(it => {
    const a = (it.artist || '').toLowerCase().trim();
    const t = (it.title || '').toLowerCase().trim();
    return `lfm:album:${a}|${t}`;
  });
  const cached = await new Promise(r => chrome.storage.local.get(cacheKeys, r));

  let lookups = 0;
  for (const it of items) {
    // Overall watchdog: stop enrichment if we've spent too long
    if ((Date.now() - startAll) > overallMs) { if (LOG) console.debug('[AlbumEnrich] overall budget exceeded', { overallMs, elapsedMs: Date.now() - startAll }); out.push(it); continue; }
    if (it.album) { out.push(it); continue; }
    const a = normalizeForLookup((it.artist || '').trim());
    const t = normalizeForLookup((it.title || '').trim());
    if (!a || !t) { out.push(it); continue; }
    const ck = `lfm:album:${a.toLowerCase()}|${t.toLowerCase()}`;
    const cachedRec = cached[ck];
    if (cachedRec && cachedRec.album && cachedRec._ts && (now - cachedRec._ts) < 30 * 24 * 3600 * 1000) {
      out.push({ ...it, album: cachedRec.album, albumArtist: cachedRec.albumArtist || it.artist });
      continue;
    }
    if (lookups >= maxLookups) { out.push(it); continue; }
    try {
      // Attempt 1: plain getInfo
      const params1 = new URLSearchParams({ method: 'track.getInfo', api_key: apiKey, artist: a, track: t, format: 'json' });
      if (LOG) console.debug('[AlbumEnrich][getInfo#1][start]', { artist: a, track: t });
      const tStart1 = Date.now();
      const p1 = fetch(`${LFM_ROOT}?${params1.toString()}`).then(r => (r.ok ? r.json() : null));
      let j = await Promise.race([p1, new Promise(res => setTimeout(() => res(null), perLookupMs))]);
      const dur1 = Date.now() - tStart1;
      let albumTitle = j?.track?.album?.title || '';
      let albumArtist = j?.track?.album?.artist || '';
      let correctedTitle = j?.track?.name || '';
      let correctedArtist = j?.track?.artist?.name || '';
      if (LOG) console.debug('[AlbumEnrich][getInfo#1][end]', { durationMs: dur1, timedOut: !j, album: albumTitle || '', correctedArtist: correctedArtist || '', correctedTitle: correctedTitle || '' });
      // Attempt 2: autocorrect if not found
      if (!albumTitle) {
        const params2 = new URLSearchParams({ method: 'track.getInfo', api_key: apiKey, artist: a, track: t, autocorrect: '1', format: 'json' });
        if (LOG) console.debug('[AlbumEnrich][getInfo#2][start]', { artist: a, track: t, autocorrect: true });
        const tStart2 = Date.now();
        const p2 = fetch(`${LFM_ROOT}?${params2.toString()}`).then(r => (r.ok ? r.json() : null));
        j = await Promise.race([p2, new Promise(res => setTimeout(() => res(null), perLookupMs))]);
        const dur2 = Date.now() - tStart2;
        albumTitle = j?.track?.album?.title || '';
        albumArtist = j?.track?.album?.artist || '';
        correctedTitle = j?.track?.name || correctedTitle;
        correctedArtist = j?.track?.artist?.name || correctedArtist;
        if (LOG) console.debug('[AlbumEnrich][getInfo#2][end]', { durationMs: dur2, timedOut: !j, album: albumTitle || '', correctedArtist: correctedArtist || '', correctedTitle: correctedTitle || '' });
      }
      // Attempt 3: remove " - " split artist/title ambiguity – if title looked like "Artist - Track" use right-part as track
      if (!albumTitle && /\s-\s/.test(t)) {
        const parts = t.split(/\s-\s/).map(s => s.trim());
        if (parts.length >= 2) {
          const t2 = parts.slice(-1)[0];
          const params3 = new URLSearchParams({ method: 'track.getInfo', api_key: apiKey, artist: a, track: t2, autocorrect: '1', format: 'json' });
          if (LOG) console.debug('[AlbumEnrich][getInfo#3][start]', { artist: a, track: t2, autocorrect: true });
          const tStart3 = Date.now();
          const p3 = fetch(`${LFM_ROOT}?${params3.toString()}`).then(r => (r.ok ? r.json() : null));
          j = await Promise.race([p3, new Promise(res => setTimeout(() => res(null), perLookupMs))]);
          const dur3 = Date.now() - tStart3;
          albumTitle = j?.track?.album?.title || '';
          albumArtist = j?.track?.album?.artist || '';
          correctedTitle = j?.track?.name || correctedTitle;
          correctedArtist = j?.track?.artist?.name || correctedArtist;
          if (LOG) console.debug('[AlbumEnrich][getInfo#3][end]', { durationMs: dur3, timedOut: !j, album: albumTitle || '', correctedArtist: correctedArtist || '', correctedTitle: correctedTitle || '' });
        }
      }
      // Attempt 4: use track.search to find a better artist/title combo (handles collaborations like "R.A.P. Ferreira & Kenny Segal")
      // Run search whenever album is still missing, even if getInfo returned corrected artist/title.
      if (!albumTitle) {
        // Prefer corrected fields for search if available
        const searchArtist = normalizeForLookup(correctedArtist || a);
        const searchTrack = normalizeForLookup(correctedTitle || t);
        const paramsS = new URLSearchParams({ method: 'track.search', api_key: apiKey, track: searchTrack, artist: searchArtist, limit: '5', format: 'json' });
        if (LOG) console.debug('[AlbumEnrich][search][start]', { artist: searchArtist, track: searchTrack });
        const tStartS = Date.now();
        const pS = fetch(`${LFM_ROOT}?${paramsS.toString()}`).then(r => (r.ok ? r.json() : null));
        const s = await Promise.race([pS, new Promise(res => setTimeout(() => res(null), Math.max(perLookupMs, 2200)))]);
        const durS = Date.now() - tStartS;
        const matches = Array.isArray(s?.results?.trackmatches?.track) ? s.results.trackmatches.track : [];
        if (LOG) console.debug('[AlbumEnrich][search][end]', { durationMs: durS, timedOut: !s, candidateCount: matches.length, sample: matches.slice(0, 3).map(x => ({ artist: x.artist, name: x.name })) });
        if (matches.length) {
          // Iterate candidates, preferring collaborations (&/feat.) first
          const ordered = [...matches].sort((x, y) => {
            const rx = /&|feat\.?/i.test(x.artist || '') ? 0 : 1;
            const ry = /&|feat\.?/i.test(y.artist || '') ? 0 : 1;
            return rx - ry;
          });
          for (const cand of ordered.slice(0, 5)) {
            const aBest = normalizeForLookup(cand.artist || searchArtist);
            const tBest = normalizeForLookup(cand.name || searchTrack);
            // Prefer MBID when present to avoid ambiguity
            const mbid = (cand.mbid || '').trim();
            let j4 = null; let dur4 = 0;
            if (mbid) {
              const params4mb = new URLSearchParams({ method: 'track.getInfo', api_key: apiKey, mbid, format: 'json' });
              if (LOG) console.debug('[AlbumEnrich][getInfo#4-from-search-mbid][start]', { mbid });
              const tStart4mb = Date.now();
              const p4mb = fetch(`${LFM_ROOT}?${params4mb.toString()}`).then(r => (r.ok ? r.json() : null));
              j4 = await Promise.race([p4mb, new Promise(res => setTimeout(() => res(null), perLookupMs))]);
              dur4 = Date.now() - tStart4mb;
              const alb4m = j4?.track?.album?.title || '';
              const albArt4m = j4?.track?.album?.artist || '';
              const corrTitle4m = j4?.track?.name || '';
              const corrArtist4m = j4?.track?.artist?.name || '';
              if (LOG) console.debug('[AlbumEnrich][getInfo#4-from-search-mbid][end]', { durationMs: dur4, timedOut: !j4, album: alb4m || '', correctedArtist: corrArtist4m || '', correctedTitle: corrTitle4m || '' });
              if (alb4m || corrTitle4m || corrArtist4m) {
                albumTitle = albumTitle || alb4m;
                albumArtist = albumArtist || albArt4m;
                correctedTitle = correctedTitle || corrTitle4m;
                correctedArtist = correctedArtist || corrArtist4m;
                break;
              }
            }
            const params4 = new URLSearchParams({ method: 'track.getInfo', api_key: apiKey, artist: aBest, track: tBest, autocorrect: '1', format: 'json' });
            if (LOG) console.debug('[AlbumEnrich][getInfo#4-from-search][start]', { artist: aBest, track: tBest });
            const tStart4 = Date.now();
            const p4 = fetch(`${LFM_ROOT}?${params4.toString()}`).then(r => (r.ok ? r.json() : null));
            j4 = await Promise.race([p4, new Promise(res => setTimeout(() => res(null), perLookupMs))]);
            dur4 = Date.now() - tStart4;
            const alb4 = j4?.track?.album?.title || '';
            const albArt4 = j4?.track?.album?.artist || '';
            const corrTitle4 = j4?.track?.name || '';
            const corrArtist4 = j4?.track?.artist?.name || '';
            if (LOG) console.debug('[AlbumEnrich][getInfo#4-from-search][end]', { durationMs: dur4, timedOut: !j4, album: alb4 || '', correctedArtist: corrArtist4 || '', correctedTitle: corrTitle4 || '' });
            if (alb4 || corrTitle4 || corrArtist4) {
              albumTitle = albumTitle || alb4;
              albumArtist = albumArtist || albArt4;
              correctedTitle = correctedTitle || corrTitle4;
              correctedArtist = correctedArtist || corrArtist4;
              break; // stop after first useful hit
            }
          }
          // If we still have no album after trying candidates, try artist.getTopTracks and match by title (helps canonical collab credits)
          if (!albumTitle) {
            const topParams = new URLSearchParams({ method: 'artist.getTopTracks', api_key: apiKey, artist: searchArtist, limit: '10', format: 'json' });
            if (LOG) console.debug('[AlbumEnrich][artistTopTracks][start]', { artist: searchArtist });
            const pTop = fetch(`${LFM_ROOT}?${topParams.toString()}`).then(r => (r.ok ? r.json() : null));
            const jTop = await Promise.race([pTop, new Promise(res => setTimeout(() => res(null), Math.max(perLookupMs, 2200)))]);
            const topTracks = Array.isArray(jTop?.toptracks?.track) ? jTop.toptracks.track : [];
            if (LOG) console.debug('[AlbumEnrich][artistTopTracks][end]', { timedOut: !jTop, count: topTracks.length });
            // Fuzzy match by normalized title
            const normTitle = normalizeForLookup(searchTrack).toLowerCase();
            const bestTop = topTracks.find(tt => {
              const name = normalizeForLookup(tt?.name || '').toLowerCase();
              return name === normTitle || fuzzyMatch(name, normTitle);
            });
            if (bestTop) {
              const aTop = normalizeForLookup(bestTop?.artist?.name || searchArtist);
              const tTop = normalizeForLookup(bestTop?.name || searchTrack);
              const params4c = new URLSearchParams({ method: 'track.getInfo', api_key: apiKey, artist: aTop, track: tTop, autocorrect: '1', format: 'json' });
              if (LOG) console.debug('[AlbumEnrich][getInfo#4c-from-topTracks][start]', { artist: aTop, track: tTop });
              const p4c = fetch(`${LFM_ROOT}?${params4c.toString()}`).then(r => (r.ok ? r.json() : null));
              const j4c = await Promise.race([p4c, new Promise(res => setTimeout(() => res(null), perLookupMs))]);
              const alb4c = j4c?.track?.album?.title || '';
              const albArt4c = j4c?.track?.album?.artist || '';
              const corrTitle4c = j4c?.track?.name || '';
              const corrArtist4c = j4c?.track?.artist?.name || '';
              if (LOG) console.debug('[AlbumEnrich][getInfo#4c-from-topTracks][end]', { album: alb4c || '', correctedArtist: corrArtist4c || '', correctedTitle: corrTitle4c || '' });
              if (alb4c || corrTitle4c || corrArtist4c) {
                albumTitle = albumTitle || alb4c;
                albumArtist = albumArtist || albArt4c;
                correctedTitle = correctedTitle || corrTitle4c;
                correctedArtist = correctedArtist || corrArtist4c;
              }
            }
          }
        } else {
          if (LOG) console.debug('[AlbumEnrich][search][no-candidates]', { artist: searchArtist, track: searchTrack });
          // Fallback: try search by track only if album still missing
          if (!albumTitle) {
            const paramsS2 = new URLSearchParams({ method: 'track.search', api_key: apiKey, track: searchTrack, limit: '5', format: 'json' });
            if (LOG) console.debug('[AlbumEnrich][search-track-only][start]', { track: searchTrack });
            const pS2 = fetch(`${LFM_ROOT}?${paramsS2.toString()}`).then(r => (r.ok ? r.json() : null));
            const s2 = await Promise.race([pS2, new Promise(res => setTimeout(() => res(null), Math.max(perLookupMs, 2200)))]);
            const matches2 = Array.isArray(s2?.results?.trackmatches?.track) ? s2.results.trackmatches.track : [];
            if (LOG) console.debug('[AlbumEnrich][search-track-only][end]', { timedOut: !s2, candidateCount: matches2.length, sample: matches2.slice(0, 3).map(x => ({ artist: x.artist, name: x.name })) });
            for (const cand of matches2.slice(0, 5)) {
              const aBest = normalizeForLookup(cand.artist || searchArtist);
              const tBest = normalizeForLookup(cand.name || searchTrack);
              const params4b = new URLSearchParams({ method: 'track.getInfo', api_key: apiKey, artist: aBest, track: tBest, autocorrect: '1', format: 'json' });
              if (LOG) console.debug('[AlbumEnrich][getInfo#4b-from-search][start]', { artist: aBest, track: tBest });
              const p4b = fetch(`${LFM_ROOT}?${params4b.toString()}`).then(r => (r.ok ? r.json() : null));
              const j4b = await Promise.race([p4b, new Promise(res => setTimeout(() => res(null), perLookupMs))]);
              const alb4b = j4b?.track?.album?.title || '';
              const albArt4b = j4b?.track?.album?.artist || '';
              const corrTitle4b = j4b?.track?.name || '';
              const corrArtist4b = j4b?.track?.artist?.name || '';
              if (LOG) console.debug('[AlbumEnrich][getInfo#4b-from-search][end]', { album: alb4b || '', correctedArtist: corrArtist4b || '', correctedTitle: corrTitle4b || '' });
              if (alb4b || corrTitle4b || corrArtist4b) {
                albumTitle = albumTitle || alb4b;
                albumArtist = albumArtist || albArt4b;
                correctedTitle = correctedTitle || corrTitle4b;
                correctedArtist = correctedArtist || corrArtist4b;
                break;
              }
            }
          }
        }
      }
      // Apply simple album selection filter based on aggressive mode
      albumTitle = filterAlbumChoice(albumTitle, !!opts.aggressive);
      if (albumTitle || correctedTitle || correctedArtist) {
        const baseArtist = correctedArtist || it.artist;
        const baseTitle = correctedTitle || it.title;
        const enriched = { ...it, artist: baseArtist, title: baseTitle, album: albumTitle || it.album, albumArtist: albumArtist || baseArtist };
        out.push(enriched);
        if (LOG) console.debug('[AlbumEnrich][hit]', { artist: baseArtist, title: baseTitle, album: enriched.album || '', albumArtist: enriched.albumArtist || '' });
        // store cache
        await new Promise(res => chrome.storage.local.set({ [ck]: { album: albumTitle || '', albumArtist: enriched.albumArtist, correctedArtist: baseArtist, correctedTitle: baseTitle, _ts: now } }, res));
      } else {
        out.push(it);
        if (LOG) console.debug('[AlbumEnrich][miss]', { artist: a, title: t });
      }
      lookups++;
    } catch (e) {
      out.push(it);
      if (LOG) console.debug('[AlbumEnrich][error]', { artist: a, title: t, message: String(e?.message || e) });
    }
  }
  return out;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeRange({ recencyStartEpochSec, recencyEndEpochSec, recencyWindowMinutes, existingBoundary, nowSec }) {
  let start = Number(recencyStartEpochSec);
  let end = Number(recencyEndEpochSec);

  const hasStart = Number.isFinite(start) && start > 0;
  const hasEnd = Number.isFinite(end) && end > 0;

  if (hasStart) {
    if (!hasEnd) end = nowSec;
  } else {
    start = existingBoundary || (nowSec - recencyWindowMinutes * 60);
    if (!hasEnd) end = nowSec;
  }

  if (end > nowSec) end = nowSec;
  if (start > end) [start, end] = [end, start];
  if (start < 0) start = 0;

  return { rangeStartSec: start, rangeEndSec: end };
}

async function getScrobbleSettings() {
  const defaults = {
    dedupeMinutes: DEDUPE_WINDOW_MINUTES,
    recencyWindowMinutes: DEFAULT_RECENCY_WINDOW_MINUTES,
    recencyStartEpochSec: undefined,
    recencyEndEpochSec: undefined,
    allowUpgradeMissingAlbum: false,
    aggressiveAlbumLookup: false,
    lastBoundaryEpochSec: 0,
    lastFetchedRecentEpochSec: 0,
    lastPushedEpochSec: 0,
    dryRun: true,
    debugLogging: false,
  };
  const raw = await getSync(Object.keys(defaults));
  const merged = { ...defaults, ...raw };
  return {
    ...merged,
    dedupeMinutes: clampNumber(merged.dedupeMinutes, 0, 1440, DEDUPE_WINDOW_MINUTES),
    recencyWindowMinutes: clampNumber(merged.recencyWindowMinutes, 0, 365 * 24 * 60, DEFAULT_RECENCY_WINDOW_MINUTES),
    lastBoundaryEpochSec: clampNumber(merged.lastBoundaryEpochSec, 0, Number.MAX_SAFE_INTEGER, 0),
    lastFetchedRecentEpochSec: clampNumber(merged.lastFetchedRecentEpochSec, 0, Number.MAX_SAFE_INTEGER, 0),
    lastPushedEpochSec: clampNumber(merged.lastPushedEpochSec, 0, Number.MAX_SAFE_INTEGER, 0),
  };
}

async function prepareScrobbleBatch(incoming, settings) {
  const TRACKS_PER_HOUR = 15;
  const BUFFER = 1.3;
  const nowSec = Math.floor(Date.now() / 1000);
  const existingBoundary = Math.max(
    Number(settings.lastBoundaryEpochSec) || 0,
    Number(settings.lastFetchedRecentEpochSec) || 0,
    Number(settings.lastPushedEpochSec) || 0
  );
  const { rangeStartSec, rangeEndSec } = normalizeRange({
    recencyStartEpochSec: settings.recencyStartEpochSec,
    recencyEndEpochSec: settings.recencyEndEpochSec,
    recencyWindowMinutes: settings.recencyWindowMinutes,
    existingBoundary,
    nowSec,
  });

  const effectiveDedupWindowMinutes = ((rangeEndSec - rangeStartSec) / 60) + DEDUPE_ADDITIONAL_LOOKBACK_MINUTES;
  const computedRecentLimit = Math.min(1000, Math.max(50, Math.round((effectiveDedupWindowMinutes / 60) * TRACKS_PER_HOUR * BUFFER)));
  const sinceEpochSec = rangeStartSec - DEDUPE_ADDITIONAL_LOOKBACK_MINUTES * 60;
  const recent = await fetchRecent(computedRecentLimit, sinceEpochSec);

  logDebug('[Scrobble] Fetched recent scrobbles:', recent.length, {
    usedLimit: computedRecentLimit,
    rangeStartSec,
    rangeEndSec,
    dedupeAdditionalLookbackMinutes: DEDUPE_ADDITIONAL_LOOKBACK_MINUTES,
    effectiveDedupWindowMinutes,
  });

  try {
    const maxRecentTs = recent.length ? Math.max(...recent.map(r => r.timestamp || 0)) : 0;
    if (maxRecentTs) {
      const newBoundary = Math.max(existingBoundary || 0, maxRecentTs);
      await new Promise(res => chrome.storage.sync.set({ lastFetchedRecentEpochSec: maxRecentTs, lastBoundaryEpochSec: newBoundary }, res));
    }
  } catch (e) { /* ignore */ }

  const idx = recent.reduce((m, r) => {
    const { artist, title } = sanitizeTrackInfo(r);
    const k = `${artist}|${title}`;
    (m[k] ||= []).push({ ts: r.timestamp, album: r.album || '' });
    return m;
  }, {});
  const windowSec = settings.dedupeMinutes * 60;

  const toPostTagged = [];
  const toPostBase = incoming.filter(it => {
    const normIt = sanitizeTrackInfo(it);
    if (!(it.timestamp >= rangeStartSec && it.timestamp <= rangeEndSec)) return false;
    let found = false;
    let upgradeCandidate = false;
    for (const [k, timestamps] of Object.entries(idx)) {
      const [recentArtist, recentTitle] = k.split('|');
      if (fuzzyMatch(normIt.artist, recentArtist) && fuzzyMatch(normIt.title, recentTitle)) {
        for (const rec of timestamps) {
          if (Math.abs(rec.ts - it.timestamp) <= windowSec) {
            found = true;
            if (!rec.album && it.album) upgradeCandidate = true;
            break;
          }
        }
      }
    }
    if (!found) {
      toPostTagged.push({ ...it, _upgradeCandidate: false });
      return true;
    }
    if (found && upgradeCandidate && settings.allowUpgradeMissingAlbum) {
      toPostTagged.push({ ...it, _upgradeCandidate: true });
      return true;
    }
    return false;
  });

  const aggressive = !!settings.aggressiveAlbumLookup;
  const perLookupMs = aggressive ? 3500 : 2000;
  const maxLookups = Math.max(1, toPostBase.length);
  const minOverall = aggressive ? 15000 : 6000;
  const capOverall = aggressive ? 60000 : 30000;
  const overallMs = Math.min(capOverall, Math.max(minOverall, Math.round(perLookupMs * maxLookups * 1.2)));
  const toPost = (await enrichAlbumsViaLastFM(
    toPostBase,
    maxLookups,
    perLookupMs,
    overallMs,
    { aggressive }
  )).map(en => {
    const tag = toPostTagged.find(t => t.timestamp === en.timestamp && sanitizeTrackInfo(t).artist === sanitizeTrackInfo(en).artist && sanitizeTrackInfo(t).title === sanitizeTrackInfo(en).title);
    return tag ? { ...en, _upgradeCandidate: !!tag._upgradeCandidate } : { ...en };
  });

  logDebug('[Scrobble] After deduplication + album enrich, toPost:', toPost.length, toPost);

  return { toPost, rangeStartSec, rangeEndSec, computedRecentLimit, existingBoundary };
}

async function runScrobbleFlow({ incoming, debug, forceDryRun }) {
  const settings = await getScrobbleSettings();
  setDebugEnabled(!!debug || !!settings.debugLogging);

  logDebug('[Scrobble] Received batch:', incoming.length, 'items');
  const { toPost, rangeStartSec, rangeEndSec, computedRecentLimit, existingBoundary } = await prepareScrobbleBatch(incoming, settings);

  if (debug) {
    logDebug('[Scrobble] incoming:', incoming.length,
      'toPost:', toPost.length,
      'rangeStartSec:', rangeStartSec,
      'rangeEndSec:', rangeEndSec,
      'computedRecentLimit:', computedRecentLimit);
  }
  if (!toPost.length) {
    return { ok: true, msg: 'Nothing new to scrobble (all dupes).' };
  }

  const dryRun = !!settings.dryRun || !!forceDryRun;
  logDebug('[Scrobble] dryRun value:', dryRun);
  if (dryRun) {
    await new Promise(r => chrome.storage.local.set({ lastPreviewBatch: { items: toPost, createdAt: Date.now() } }, r));
    return { ok: true, msg: `Preview: ${toPost.length} new plays.`, preview: toPost };
  }

  const chunkSize = 50;
  const allResults = [];
  for (let i = 0; i < toPost.length; i += chunkSize) {
    const chunk = toPost.slice(i, i + chunkSize);
    const result = await postScrobbles(chunk);
    allResults.push(result);
    logDebug(`[Scrobble] POST result for chunk ${i / chunkSize + 1}:`, result);
  }

  try {
    const maxPostedTs = toPost.length ? Math.max(...toPost.map(r => r.timestamp || 0)) : 0;
    if (maxPostedTs) {
      const newBoundary = Math.max(existingBoundary || 0, maxPostedTs);
      await new Promise(res => chrome.storage.sync.set({ lastPushedEpochSec: maxPostedTs, lastBoundaryEpochSec: newBoundary }, res));
    }
  } catch (e) { /* ignore */ }

  return { ok: true, msg: `Scrobbled ${toPost.length} plays in ${Math.ceil(toPost.length / chunkSize)} batches.`, results: allResults };
}

// Handle popup → background request
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    // Handle on-demand fetch of video metadata (watch page) for noisy My Activity cards
    if (msg.type === 'FETCH_VIDEO_METADATA') {
      try {
        const url = msg.url;
        logDebug('[VideoMeta][start]', { url });
        const forceRefresh = !!msg.forceRefresh;
        // extract a canonical video id (v= or youtu.be or /shorts/)
        const vid = (function (u) {
          try {
            const parsed = new URL(u, 'https://www.youtube.com');
            // v= param
            const v = parsed.searchParams.get('v');
            if (v) return v;
            // youtu.be short url
            if (/youtu\.be\//i.test(u)) {
              const m = u.match(/youtu\.be\/([A-Za-z0-9_-]{6,})/i);
              if (m) return m[1];
            }
            // /shorts/ID
            const m2 = parsed.pathname.match(/\/shorts\/([A-Za-z0-9_-]{6,})/);
            if (m2) return m2[1];
            return null;
          } catch (e) { return null; }
        })(url);

        // Helper to build canonical watch URL (avoid music. subdomain for consistent HTML + CORS)
        function canonicalWatchUrl(videoId, originalUrl) {
          if (!videoId) return originalUrl || url;
          return `https://www.youtube.com/watch?v=${videoId}`;
        }

        const originalUrl = url;
        let primaryFetchUrl = url;
        let musicUrlForFallback = null;
        if (/^https:\/\/music\.youtube\.com\//i.test(url) && vid) {
          musicUrlForFallback = url; // remember original music domain
          primaryFetchUrl = canonicalWatchUrl(vid, url);
          logDebug('[VideoMeta] Using canonical watch URL instead of music subdomain:', primaryFetchUrl);
        } else if (vid) {
          // also prepare a music domain variant for possible second pass
          musicUrlForFallback = `https://music.youtube.com/watch?v=${vid}`;
        }

        const storageKey = vid ? `videoMeta:${vid}` : `videoMeta:url:${url}`;
        const cached = await new Promise(r => chrome.storage.local.get([storageKey], r));
        const now = Date.now();
        if (!forceRefresh && cached && cached[storageKey]) {
          const rec = cached[storageKey];
          // TTL 7 days
          if (rec._fetchedAt && (now - rec._fetchedAt) < 7 * 24 * 3600 * 1000) {
            // If cached metadata is clearly generic (e.g. 'Release - Topic' channel) and has no realArtist, treat as stale so we can attempt refinement with new heuristics.
            const cachedArtist = rec.meta?.realArtist || rec.meta?.artist || '';
            const staleGeneric = !rec.meta?.realArtist && /^(release\s*-\s*topic)$/i.test(rec.meta?.artist || '');
            if (staleGeneric) {
              logDebug('[VideoMeta] Cache hit but considered stale generic, re-fetching for refinement', { vid, artist: rec.meta?.artist });
            } else {
              logDebug('[VideoMeta] Cache hit', { vid, url: primaryFetchUrl, artist: rec.meta?.artist, realArtist: rec.meta?.realArtist, source: rec.meta?.source, refineStats: rec.meta?._refineStats });
              // Emit synthetic final/end logs for cache hits so caller sees consistent markers
              try {
                const meta = rec.meta || {};
                logDebug(`[VideoMeta][final][vid:${vid}][cache] ${meta.realArtist || meta.artist || 'UNKNOWN'} – ${meta.title || '(no-title)'}`, { title: meta.title, artist: meta.artist, realArtist: meta.realArtist, source: meta.source, stats: meta._refineStats, logTail: (meta._refineLog || []).slice(-8), ageMs: now - rec._fetchedAt, forced: false });
                logDebug('[VideoMeta][end]', { vid, url: primaryFetchUrl, cached: true });
              } catch (e) {
                console.warn('[VideoMeta] Failed cache final log', e);
              }
              sendResponse({ ok: true, meta: rec.meta, source: 'cache' });
              return;
            }
          }
        }

        // Fetch the watch page HTML (with fallback if needed)
        let html;
        let fetchTried = [];
        async function tryFetch(u) {
          fetchTried.push(u);
          const r = await fetch(u, { credentials: 'omit' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.text();
        }
        try {
          html = await tryFetch(primaryFetchUrl);
        } catch (e) {
          // Fallback: if first attempt was music.* or shorts, map to canonical
          if (vid) {
            const fallback = canonicalWatchUrl(vid, primaryFetchUrl);
            if (fallback !== primaryFetchUrl) {
              logDebug('[VideoMeta] Primary fetch failed, attempting fallback:', fallback, 'error:', e.message);
              try {
                html = await tryFetch(fallback);
              } catch (e2) {
                console.warn('[VideoMeta] Fallback fetch also failed:', e2.message, 'attempts:', fetchTried);
                throw e2; // propagate
              }
            } else {
              throw e; // nothing else to try
            }
          } else {
            throw e; // no video id for fallback
          }
        }

        let meta = null;
        const refineLog = [];
        const refineStats = { genericChannel: false, tried: 0, accepted: false };

        // Small helper reused across passes
        function attemptRefineFromHtml(htmlSource, passLabel = 'pass1') {
          const startRefine = Date.now();
          // 1) ytInitialPlayerResponse
          try {
            const ytrMatch = htmlSource.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\})\s*;/s);
            if (ytrMatch) {
              const ytr = JSON.parse(ytrMatch[1]);
              const vd = ytr.videoDetails || {};
              const micro = ytr.microformat && ytr.microformat.playerMicroformatRenderer ? ytr.microformat.playerMicroformatRenderer : {};
              const title = vd.title || micro.title || '';
              const author = vd.author || micro.ownerChannelName || '';
              const shortDesc = Array.isArray(vd.shortDescription) ? vd.shortDescription.join('\n') : (vd.shortDescription || '');
              meta = { title: String(title).trim(), artist: String(author || '').trim(), source: 'ytInitialPlayerResponse' };
              // Generic channel detection & salvage of left side before '- Topic'
              function isGenericChannelName(name) {
                if (!name) return true;
                const n = name.toLowerCase().trim();
                if (n === 'release' || n === 'topic' || n === 'various artists') return true;
                return false;
              }
              const topicMatch = meta.artist.match(/^(.*)\s*-\s*Topic$/i);
              if (topicMatch) {
                const left = topicMatch[1].trim();
                if (left && !isGenericChannelName(left)) {
                  meta.realArtist = left;
                  refineLog.push('channelLeftSalvage:' + left);
                  refineStats.accepted = true;
                } else {
                  refineStats.genericChannel = true;
                }
              } else if (isGenericChannelName(meta.artist)) {
                refineStats.genericChannel = true;
              }
              // Attempt deeper refinement if still generic or not yet accepted
              const generic = /^(release|various artists|topic)$/i;
              function deriveRealArtistFromText(txt) {
                if (!txt) return null;
                const lines = txt.split(/\r|\n/).map(s => s.trim()).filter(Boolean).slice(0, 25);
                for (const line of lines) {
                  refineStats.tried++;
                  // 1) Pattern: ARTIST – TITLE or TITLE – ARTIST (we try to identify which side matches existing meta.title)
                  const delimMatch = line.match(/^(.{2,150}?)\s[-–—·•|]\s(.{2,150})$/);
                  if (delimMatch) {
                    const a = delimMatch[1].trim();
                    const b = delimMatch[2].trim();
                    const mt = meta.title.toLowerCase();
                    if (b.toLowerCase() === mt) {
                      if (!isGenericChannelName(a.toLowerCase())) { refineLog.push('delimLineArtistLeft:' + line); return a; }
                    } else if (a.toLowerCase() === mt) {
                      if (!isGenericChannelName(b.toLowerCase())) { refineLog.push('delimLineArtistRight:' + line); return b; }
                    }
                  }
                  // 1b) Dot / bullet separated pattern: TITLE · ARTIST  or  ARTIST · TITLE
                  const dotMatch = line.match(/^(.{2,120}?)\s*[·•]\s*(.{2,120})$/);
                  if (dotMatch) {
                    const left = dotMatch[1].trim();
                    const right = dotMatch[2].trim();
                    const mt = meta.title.toLowerCase();
                    if (left.toLowerCase() === mt && !isGenericChannelName(right.toLowerCase())) { refineLog.push('dotLineArtistRight:' + line); return right; }
                    if (right.toLowerCase() === mt && !isGenericChannelName(left.toLowerCase())) { refineLog.push('dotLineArtistLeft:' + line); return left; }
                  }
                  // 2) "TITLE by ARTIST" pattern
                  const byMatch = line.match(/^(.{2,150}?)\s+by\s+(.{2,120})$/i);
                  if (byMatch) {
                    const t = byMatch[1].trim();
                    const a2 = byMatch[2].trim();
                    if (t.toLowerCase() === meta.title.toLowerCase() && !isGenericChannelName(a2.toLowerCase())) { refineLog.push('byPattern:' + line); return a2; }
                  }
                  // 3) Provided to YouTube block: look for phrase and previous line as title, next line as artist
                  if (/Provided to YouTube by/i.test(line)) {
                    const idx = lines.indexOf(line);
                    const prev = lines[idx - 1];
                    const next = lines[idx + 1];
                    const next2 = lines[idx + 2];
                    if (prev && prev.toLowerCase() === meta.title.toLowerCase() && next && !isGenericChannelName(next.toLowerCase())) { refineLog.push('providedBlockNext:' + next); return next; }
                    // Variant: next line is combined "TITLE · ARTIST"
                    if (next && /[·•]/.test(next) && next.toLowerCase().includes(meta.title.toLowerCase())) {
                      const parts = next.split(/[·•]/).map(s => s.trim()).filter(Boolean);
                      if (parts.length === 2) {
                        const [p1, p2] = parts;
                        if (p1.toLowerCase() === meta.title.toLowerCase() && !isGenericChannelName(p2.toLowerCase())) { refineLog.push('providedDotPattern:' + next); return p2; }
                        if (p2.toLowerCase() === meta.title.toLowerCase() && !isGenericChannelName(p1.toLowerCase())) { refineLog.push('providedDotPattern:' + next); return p1; }
                      }
                    }
                    // Variant: Provided line, then track line, then artist line (original logic below already), but also support if artist appears two lines below when next line is title only.
                    if (!next || next.toLowerCase() !== meta.title.toLowerCase()) {
                      if (next && next2 && next2.length < 120 && !isGenericChannelName(next2.toLowerCase()) && next.toLowerCase() === meta.title.toLowerCase()) {
                        refineLog.push('providedBlockNext2:' + next2); return next2;
                      }
                    }
                  }
                }
                return null; // no match
              }
              if (!meta.realArtist && meta && (generic.test(meta.artist) || refineStats.genericChannel)) {
                const refined = deriveRealArtistFromText(shortDesc) || deriveRealArtistFromText(micro.description || '');
                if (refined && !generic.test(refined)) {
                  meta.realArtist = refined.trim();
                  refineLog.push('refinedFromDesc:' + meta.realArtist);
                  refineStats.accepted = true;
                  logDebug('[VideoMeta] Refined real artist from description:', meta.realArtist, 'orig:', meta.artist, 'vid:', vid);
                } else {
                  refineLog.push('noRefinement');
                }
              }

              // Derive album from description/microformat if present
              if (!meta.album) {
                const descText = [shortDesc, micro.description || ''].join('\n');
                // Patterns: "Album • NAME" or "Album: NAME" or "Album – NAME"
                const mAlb = descText.match(/\bAlbum\s*[•:\-–—]\s*([^\n\r]{2,120})/i);
                if (mAlb) {
                  meta.album = mAlb[1].trim();
                  refineLog.push('albumFromDesc:' + meta.album);
                }
              }
            }
          } catch (e) { /* ignore parse errors */ }
          // 2) JSON-LD (now also if meta exists but still generic w/out realArtist)
          const isGenericArtist = (a) => {
            if (!a) return true;
            const n = a.trim().toLowerCase();
            if (/^(release|topic|various artists)$/.test(n)) return true;
            if (/^(release\s*-\s*topic)$/.test(n)) return true; // special generic channel case
            return false;
          };
          if (!meta || (meta && isGenericArtist(meta.artist) && !meta.realArtist)) {
            const ldMatches = Array.from(htmlSource.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi));
            for (const m of ldMatches) {
              try {
                const obj = JSON.parse(m[1]);
                if (obj['@type'] === 'MusicRecording' || obj['@type'] === 'MusicVideo') {
                  const title = obj.name || obj.headline || '';
                  const artist = (obj.byArtist && (obj.byArtist.name || obj.byArtist)) || (obj.author && (obj.author.name || obj.author)) || '';
                  const album = (obj.inAlbum && (obj.inAlbum.name || obj.inAlbum)) || (obj.partOfAlbum && (obj.partOfAlbum.name || obj.partOfAlbum)) || '';
                  if (title || artist) {
                    if (!meta) meta = { title: String(title).trim(), artist: String(artist).trim(), source: 'json-ld' };
                    else if (isGenericArtist(meta.artist) && artist) {
                      meta.realArtist = String(artist).trim();
                      refineLog.push('jsonLdRefine:' + meta.realArtist + ':' + passLabel);
                      refineStats.accepted = true;
                    }
                    if (album && !meta.album) {
                      meta.album = String(album).trim();
                      refineLog.push('jsonLdAlbum:' + meta.album + ':' + passLabel);
                    }
                    break;
                  }
                }
              } catch (e) { /* ignore */ }
            }
            const dur = Date.now() - startRefine;
            if (meta) {
              logDebug(`[VideoMeta][refine-pass:${passLabel}][vid:${vid}]`, { artist: meta.artist, realArtist: meta.realArtist, source: meta.source, refineStats, partialLog: refineLog.slice(-5), durationMs: dur });
            } else {
              logDebug(`[VideoMeta][refine-pass:${passLabel}][vid:${vid}] no meta`, { durationMs: dur });
            }
          }
          // 3) OG tags fallback (unchanged below, but we operate on possibly refined meta)
          if (!meta || (meta && meta.artist && /^(release|topic)$/i.test(meta.artist) && !meta.realArtist)) {
            const ogTitle = (htmlSource.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["']/i) || [])[1];
            const ogDesc = (htmlSource.match(/<meta[^>]+property=["']og:description["'][^>]*content=["']([^"']+)["']/i) || [])[1];
            if (ogTitle && !meta) {
              const parts = ogTitle.split(' - ').map(s => s.trim()).filter(Boolean);
              if (parts.length >= 2) {
                if (parts[0].length > parts[1].length) meta = { artist: parts[0], title: parts.slice(1).join(' - '), source: 'og' };
                else meta = { title: parts[0], artist: parts.slice(1).join(' - '), source: 'og' };
              } else {
                meta = { title: ogTitle.trim(), artist: '', source: 'og' };
              }
            } else if (!meta && ogDesc) {
              meta = { title: ogDesc.trim(), artist: '', source: 'og-desc' };
            }
            if (meta && meta.artist && /^(release|topic)$/i.test(meta.artist) && ogDesc && !meta.realArtist) {
              const ogLines = ogDesc.split(/\n|\r/).map(s => s.trim()).filter(Boolean);
              const candidate = ogLines.find(l => /\bby\b/i.test(l));
              if (candidate) {
                const m2 = candidate.match(/\bby\b\s+([^|,]{2,100})/i);
                if (m2) {
                  const candArtist = m2[1].trim();
                  if (!/topic/i.test(candArtist)) {
                    meta.realArtist = candArtist;
                    refineLog.push('ogDescByLine:' + candArtist + ':' + passLabel);
                    refineStats.accepted = true;
                  }
                }
              }
            }
          }
        }

        // Run first pass refinement
        attemptRefineFromHtml(html, 'pass1');

        // Second pass: if still generic + have musicUrlForFallback different from primary, fetch and attempt again
        if (musicUrlForFallback && (!meta || (/^(release|topic|various artists)$/i.test((meta.realArtist || meta.artist || ''))))) {
          try {
            const musicHtml = await tryFetch(musicUrlForFallback);
            logDebug('[VideoMeta] Performing second-pass (music domain) refinement', { vid, musicUrlForFallback });
            attemptRefineFromHtml(musicHtml, 'musicPass');
          } catch (e) { refineLog.push('musicFallbackFailed:' + e.message); }
        }
        // Attempt additional Provided-first pattern on combined shortDesc + micro description if still generic
        if (meta && !meta.realArtist && /^(release|topic|various artists)$/i.test(meta.artist || '')) {
          const candidateBlocks = [];
          const descBundle = [];
          // gather description sources we already parsed in attemptRefineFromHtml closure vars (vd, micro not here) -> reuse html text scanning
          const rawDescMatches = Array.from(html.matchAll(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']+)["']/gi));
          rawDescMatches.forEach(m => descBundle.push(m[1]));
          const joined = descBundle.join('\n');
          const lines = joined.split(/\r|\n/).map(s => s.trim()).filter(Boolean).slice(0, 40);
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (/Provided to YouTube by/i.test(line)) {
              // Pattern variant: Provided..., Track, Artist
              const trackLine = lines[i + 1];
              const artistLine = lines[i + 2];
              if (trackLine && artistLine && artistLine.length < 120 && !/topic/i.test(artistLine) && artistLine !== trackLine) {
                if (!meta.title || meta.title.toLowerCase() === trackLine.toLowerCase()) {
                  meta.realArtist = artistLine.trim();
                  refineLog.push('providedFirstPattern:' + artistLine);
                  refineStats.accepted = true;
                  break;
                }
              }
            }
          }
        }

        // Save to cache
        if (meta) { meta._refineLog = refineLog; meta._refineStats = refineStats; }
        if (!meta) { logDebug(`[VideoMeta][final][vid:${vid}] no-metadata`, { originalUrl, tried: fetchTried }); }
        else {
          logDebug(`[VideoMeta][final][vid:${vid}] ${meta.realArtist || meta.artist || 'UNKNOWN'} – ${meta.title}`, { title: meta.title, artist: meta.artist, realArtist: meta.realArtist, source: meta.source, stats: meta._refineStats, logTail: (meta._refineLog || []).slice(-8) });
        }
        logDebug('[VideoMeta][end]', { vid, url: originalUrl });
        await new Promise(r => chrome.storage.local.set({ [storageKey]: { _fetchedAt: now, meta } }, r));
        sendResponse({ ok: true, meta, source: 'fetch' });
        return;
      } catch (e) {
        console.warn('[VideoMeta] fetch error', e);
        sendResponse({ ok: false, msg: String(e?.message || e) });
        return;
      }
    }
    if (msg.type === 'SCROBBLE_BATCH') {
      try {
        const incoming = msg.items || [];
        console.log('[Scrobble] Received SCROBBLE_BATCH:', incoming.length, 'items:', incoming);
        // Fetch recentLimit, dedupeMinutes, recencyWindowMinutes from storage
        const { dedupeMinutes = DEDUPE_WINDOW_MINUTES, recencyWindowMinutes = DEFAULT_RECENCY_WINDOW_MINUTES, recencyStartEpochSec, recencyEndEpochSec, allowUpgradeMissingAlbum = false, aggressiveAlbumLookup = false, lastBoundaryEpochSec = 0, lastFetchedRecentEpochSec = 0, lastPushedEpochSec = 0 } = await new Promise(r => chrome.storage.sync.get({
          dedupeMinutes: DEDUPE_WINDOW_MINUTES,
          recencyWindowMinutes: DEFAULT_RECENCY_WINDOW_MINUTES,
          recencyStartEpochSec: undefined,
          recencyEndEpochSec: undefined,
          allowUpgradeMissingAlbum: false,
          aggressiveAlbumLookup: false,
          lastBoundaryEpochSec: 0,
          lastFetchedRecentEpochSec: 0,
          lastPushedEpochSec: 0,
        }, r));
        // Derive recent fetch size based on recency window (tracks/hour heuristic with buffer)
        const TRACKS_PER_HOUR = 15; // conservative estimate
        const BUFFER = 1.3; // 30% headroom
        // Determine effective time window
        const nowSec = Math.floor(Date.now() / 1000);
        const existingBoundary = Math.max(Number(lastBoundaryEpochSec) || 0, Number(lastFetchedRecentEpochSec) || 0, Number(lastPushedEpochSec) || 0);
        const rangeStartSec = Number.isFinite(recencyStartEpochSec) ? recencyStartEpochSec : (existingBoundary || (nowSec - recencyWindowMinutes * 60));
        const rangeEndSec = Number.isFinite(recencyEndEpochSec) ? recencyEndEpochSec : nowSec;
        const effectiveDedupWindowMinutes = ((rangeEndSec - rangeStartSec) / 60) + DEDUPE_ADDITIONAL_LOOKBACK_MINUTES;
        const computedRecentLimit = Math.min(1000, Math.max(50, Math.round((effectiveDedupWindowMinutes / 60) * TRACKS_PER_HOUR * BUFFER)));
        // Compute threshold & pull recent
        const sinceEpochSec = rangeStartSec - DEDUPE_ADDITIONAL_LOOKBACK_MINUTES * 60;
        const recent = await fetchRecent(computedRecentLimit, sinceEpochSec);
        console.log('[Scrobble] Fetched recent scrobbles:', recent.length, { usedLimit: computedRecentLimit, rangeStartSec, rangeEndSec, dedupeAdditionalLookbackMinutes: DEDUPE_ADDITIONAL_LOOKBACK_MINUTES, effectiveDedupWindowMinutes });
        // Update last fetched recent boundary
        try {
          const maxRecentTs = recent.length ? Math.max(...recent.map(r => r.timestamp || 0)) : 0;
          if (maxRecentTs) {
            const newBoundary = Math.max(existingBoundary || 0, maxRecentTs);
            await new Promise(res => chrome.storage.sync.set({ lastFetchedRecentEpochSec: maxRecentTs, lastBoundaryEpochSec: newBoundary }, res));
          }
        } catch (e) { /* ignore */ }
        const idx = recent.reduce((m, r) => {
          const { artist, title } = sanitizeTrackInfo(r);
          const k = `${artist}|${title}`;
          (m[k] ||= []).push({ ts: r.timestamp, album: r.album || '' });
          return m;
        }, {});
        const windowSec = dedupeMinutes * 60; // de-dupe window

        const toPostTagged = [];
        const toPostBase = incoming.filter(it => {
          const normIt = sanitizeTrackInfo(it);
          // Only include items within selected range
          if (!(it.timestamp >= rangeStartSec && it.timestamp <= rangeEndSec)) return false;
          // Fuzzy match against all recent scrobbles
          let found = false;
          let upgradeCandidate = false;
          for (const [k, timestamps] of Object.entries(idx)) {
            const [recentArtist, recentTitle] = k.split('|');
            if (
              fuzzyMatch(normIt.artist, recentArtist) &&
              fuzzyMatch(normIt.title, recentTitle)
            ) {
              for (const rec of timestamps) {
                if (Math.abs(rec.ts - it.timestamp) <= windowSec) {
                  found = true;
                  // If existing scrobble lacks album but we have album, mark as upgrade candidate
                  if (!rec.album && it.album) upgradeCandidate = true;
                  break;
                }
              }
            }
          }
          if (!found) {
            toPostTagged.push({ ...it, _upgradeCandidate: false });
            return true;
          }
          // If we found a duplicate but it's upgradeable and user allowed upgrading, keep it
          if (found && upgradeCandidate && allowUpgradeMissingAlbum) {
            toPostTagged.push({ ...it, _upgradeCandidate: true });
            return true;
          }
          return false;
        });
        // Attempt album enrichment via Last.fm for items missing album
        // Preserve upgrade flags through enrichment
        const aggressive = !!aggressiveAlbumLookup;
        // Dynamically scale enrichment budgets so a single run attempts all candidates,
        // while still respecting a sensible overall cap to avoid long blocks.
        const perLookupMs = aggressive ? 3500 : 2000;
        const maxLookups = Math.max(1, toPostBase.length);
        const minOverall = aggressive ? 15000 : 6000;
        const capOverall = aggressive ? 60000 : 30000; // hard cap per run
        const overallMs = Math.min(capOverall, Math.max(minOverall, Math.round(perLookupMs * maxLookups * 1.2)));
        const toPost = (await enrichAlbumsViaLastFM(
          toPostBase,
          maxLookups,
          perLookupMs,
          overallMs,
          { aggressive }
        )).map(en => {
          const tag = toPostTagged.find(t => t.timestamp === en.timestamp && sanitizeTrackInfo(t).artist === sanitizeTrackInfo(en).artist && sanitizeTrackInfo(t).title === sanitizeTrackInfo(en).title);
          return tag ? { ...en, _upgradeCandidate: !!tag._upgradeCandidate } : { ...en };
        });
        console.log('[Scrobble] After deduplication + album enrich, toPost:', toPost.length, toPost);
        try {
          console.table(toPost.map(i => ({
            artist: i.artist,
            title: i.title,
            album: i.album || '',
            albumArtist: i.albumArtist || '',
            ts: i.timestamp
          })));
        } catch (_) { }

        if (msg.debug) {
          console.log('[Scrobble] incoming:', incoming.length,
            'recent:', recent.length,
            'toPost:', toPost.length,
            'rangeStartSec:', rangeStartSec,
            'rangeEndSec:', rangeEndSec,
            'computedRecentLimit:', computedRecentLimit);
          if (!toPost.length) {
            sendResponse({ ok: true, msg: 'Nothing new to scrobble (all dupes).' });
            return;
          }
        }

        // Dry-run option lives in options page; honor it if you want:
        let { dryRun } = await new Promise(r => chrome.storage.sync.get({ dryRun: true }, r));
        dryRun = !!dryRun; // coerce to boolean
        console.log('[Scrobble] dryRun value:', dryRun, 'type:', typeof dryRun);
        if (dryRun || msg.forceDryRun) {
          console.log('[Scrobble] DRY RUN — would post:', toPost.map(i => `${i.artist} - ${i.title}${i.album ? ' [' + i.album + ']' : ''} @ ${new Date(i.timestamp * 1000).toISOString()}`));
          console.log('[Scrobble] DRY RUN — album summary:', toPost.filter(i => !!i.album).map(i => `${i.artist} - ${i.title} [${i.album}]`));
          // Persist the preview list so popup can "Push results" later
          await new Promise(r => chrome.storage.local.set({ lastPreviewBatch: { items: toPost, createdAt: Date.now() } }, r));
          sendResponse({ ok: true, msg: `Preview: ${toPost.length} new plays.`, preview: toPost });
          return;
        }

        // Chunk to batches of 50
        const chunkSize = 50;
        let allResults = [];
        for (let i = 0; i < toPost.length; i += chunkSize) {
          const chunk = toPost.slice(i, i + chunkSize);
          const result = await postScrobbles(chunk);
          allResults.push(result);
          console.log(`[Scrobble] POST result for chunk ${i / chunkSize + 1}:`, result);
        }
        // Update last pushed boundary
        try {
          const maxPostedTs = toPost.length ? Math.max(...toPost.map(r => r.timestamp || 0)) : 0;
          if (maxPostedTs) {
            const newBoundary = Math.max(existingBoundary || 0, maxPostedTs);
            await new Promise(res => chrome.storage.sync.set({ lastPushedEpochSec: maxPostedTs, lastBoundaryEpochSec: newBoundary }, res));
          }
        } catch (e) { /* ignore */ }
        sendResponse({ ok: true, msg: `Scrobbled ${toPost.length} plays in ${Math.ceil(toPost.length / chunkSize)} batches.`, results: allResults });
      } catch (e) {
        console.error('[Scrobble] ERROR:', e);
        sendResponse({ ok: false, msg: String(e?.message || e) });
      }
    }
    // Push previously previewed results (from dry run)
    if (msg.type === 'PUSH_PREVIEW') {
      try {
        const { lastPreviewBatch } = await new Promise(r => chrome.storage.local.get(['lastPreviewBatch'], r));
        const items = lastPreviewBatch?.items || [];
        if (!items.length) {
          sendResponse({ ok: false, msg: 'No preview results to push. Run a dry scan first.' });
          return;
        }
        const chunkSize = 50;
        let allResults = [];
        for (let i = 0; i < items.length; i += chunkSize) {
          const chunk = items.slice(i, i + chunkSize);
          const result = await postScrobbles(chunk);
          allResults.push(result);
          logDebug(`[Scrobble] PUSH_PREVIEW result for chunk ${i / chunkSize + 1}:`, result);
        }
        // Update last pushed boundary from preview
        try {
          const maxPostedTs = items.length ? Math.max(...items.map(r => r.timestamp || 0)) : 0;
          if (maxPostedTs) {
            const prev = await new Promise(r => chrome.storage.sync.get({ lastBoundaryEpochSec: 0 }, r));
            const newBoundary = Math.max(Number(prev.lastBoundaryEpochSec) || 0, maxPostedTs);
            await new Promise(res => chrome.storage.sync.set({ lastPushedEpochSec: maxPostedTs, lastBoundaryEpochSec: newBoundary }, res));
          }
        } catch (e) { /* ignore */ }
        // Clear preview after successful push
        await new Promise(r => chrome.storage.local.remove(['lastPreviewBatch'], r));
        sendResponse({ ok: true, msg: `Pushed ${items.length} plays from preview in ${Math.ceil(items.length / chunkSize)} batches.`, results: allResults });
      } catch (e) {
        console.error('[Scrobble] PUSH_PREVIEW ERROR:', e);
        sendResponse({ ok: false, msg: String(e?.message || e) });
      }
    }
    // Recover and preview the last scraped items (if popup closed mid-run)
    if (msg.type === 'SCROBBLE_LAST_SCRAPE') {
      try {
        const { lastScrapeItems } = await new Promise(r => chrome.storage.local.get(['lastScrapeItems'], r));
        const items = lastScrapeItems?.items || [];
        if (!Array.isArray(items) || !items.length) {
          sendResponse({ ok: false, msg: 'No stored scrape found. Run a scan first.' });
          return;
        }
        const incoming = items || [];
        logDebug('[Recover] Using last scraped items:', incoming.length);
        const result = await runScrobbleFlow({ incoming, debug: !!msg.debug, forceDryRun: msg.forceDryRun !== false });
        if (result?.preview) {
          await new Promise(r => chrome.storage.local.set({ lastPreviewBatch: { items: result.preview, createdAt: Date.now() } }, r));
        }
        sendResponse(result);
        return;
      } catch (e) {
        console.error('[Recover] ERROR:', e);
        sendResponse({ ok: false, msg: String(e?.message || e) });
      }
    }
  })();
  return true;
});
