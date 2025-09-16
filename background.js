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
// background.js — add these helpers
importScripts('crypto-js.min.js');

const LFM_ROOT = 'https://ws.audioscrobbler.com/2.0/';
const RECENT_FETCH_LIMIT = 200; // how many recent to fetch for dedupe
const DEDUPE_WINDOW_MINUTES = 5; // de-dupe window in minutes (default, can be overridden in options)

async function getCreds() {
  return new Promise((res) =>
    chrome.storage.sync.get(['apiKey','apiSecret','lfmSession'], res)
  );
}

function md5(s){ return CryptoJS.MD5(s).toString(); } // as you already had

async function fetchRecent(limit = RECENT_FETCH_LIMIT) {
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
  // Normalize -> { artist, title, timestamp }
  return arr
    .map(t => {
      const artist = t?.artist?.['#text'] || '';
      const title  = t?.name || '';
      const uts    = Number(t?.date?.uts); // not present for “now playing”
      return (artist && title && Number.isFinite(uts))
        ? { artist, title, timestamp: uts }
        : null;
    })
    .filter(Boolean);
}

function buildSig(params, secret) {
  const filtered = Object.keys(params)
    .filter(k => k !== 'format')
    .sort()
    .map(k => k + params[k])
    .join('') + secret;
  return md5(filtered);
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
    params[`track[${i}]`]  = it.title;
    params[`timestamp[${i}]`] = String(it.timestamp);
  });
  params.api_sig = buildSig(params, apiSecret);

  const body = new URLSearchParams(params);
  const r = await fetch(LFM_ROOT, { method: 'POST', body });
  const j = await r.json();
  return j;
}

// Handle popup → background request
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === 'SCROBBLE_BATCH') {
      try {
        const incoming = msg.items || [];
        console.log('[Scrobble] Received SCROBBLE_BATCH:', incoming.length, 'items:', incoming);
  // Fetch recentLimit and dedupeMinutes from storage
  const {
		recentLimit = RECENT_FETCH_LIMIT,
		dedupeMinutes = DEDUPE_WINDOW_MINUTES,
	 } = await new Promise(r => chrome.storage.sync.get({
		recentLimit: RECENT_FETCH_LIMIT,
		dedupeMinutes: DEDUPE_WINDOW_MINUTES
	}, r));
  // Fetch last.fm recent to dedupe
  const recent = await fetchRecent(recentLimit);
        console.log('[Scrobble] Fetched recent scrobbles:', recent.length, recent);
        const idx = recent.reduce((m, r) => {
          const { artist, title } = sanitizeTrackInfo(r);
          const k = `${artist}|${title}`;
          (m[k] ||= []).push(r.timestamp);
          return m;
        }, {});
  const windowSec = dedupeMinutes * 60; // de-dupe window

        const toPost = incoming.filter(it => {
          const normIt = sanitizeTrackInfo(it);
          // Fuzzy match against all recent scrobbles
          let found = false;
          for (const [k, timestamps] of Object.entries(idx)) {
            const [recentArtist, recentTitle] = k.split('|');
            if (
              fuzzyMatch(normIt.artist, recentArtist) &&
              fuzzyMatch(normIt.title, recentTitle)
            ) {
              if (timestamps.some(ts => Math.abs(ts - it.timestamp) <= windowSec)) {
                found = true;
                break;
              }
            }
          }
          return !found;
        });
        console.log('[Scrobble] After deduplication, toPost:', toPost.length, toPost);

        if (msg.debug) {
          console.log('[Scrobble] incoming:', incoming.length,
                      'recent:', recent.length,
                      'toPost:', toPost.length);
          if (!toPost.length) {
            sendResponse({ ok: true, msg: 'Nothing new to scrobble (all dupes).' });
            return;
          }
        }

        // Dry-run option lives in options page; honor it if you want:
        let { dryRun } = await new Promise(r => chrome.storage.sync.get({ dryRun: true }, r));
        dryRun = !!dryRun; // coerce to boolean
        console.log('[Scrobble] dryRun value:', dryRun, 'type:', typeof dryRun);
        if (dryRun) {
          console.log('[Scrobble] DRY RUN — would post:', toPost.map(i => `${i.artist} - ${i.title} @ ${new Date(i.timestamp * 1000).toISOString()}`));
          sendResponse({ ok: true, msg: `Preview: ${toPost.length} new plays.` });
          return;
        }

        // Chunk to batches of 50
        const chunkSize = 50;
        let allResults = [];
        for (let i = 0; i < toPost.length; i += chunkSize) {
          const chunk = toPost.slice(i, i + chunkSize);
          const result = await postScrobbles(chunk);
          allResults.push(result);
          console.log(`[Scrobble] POST result for chunk ${i/chunkSize+1}:`, result);
        }
        sendResponse({ ok: true, msg: `Scrobbled ${toPost.length} plays in ${Math.ceil(toPost.length/chunkSize)} batches.`, results: allResults });
      } catch (e) {
        console.error('[Scrobble] ERROR:', e);
        sendResponse({ ok: false, msg: String(e?.message || e) });
      }
    }
  })();
  return true;
});
