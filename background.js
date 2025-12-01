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
const DEFAULT_RECENCY_WINDOW_MINUTES = 14 * 24 * 60;

async function getCreds() {
  return new Promise((res) =>
    chrome.storage.sync.get(['apiKey','apiSecret','lfmSession'], res)
  );
}

function md5(s){ return CryptoJS.MD5(s).toString(); } // as you already had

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
    if (it.album) params[`album[${i}]`] = it.album;
    if (it.albumArtist) params[`albumArtist[${i}]`] = it.albumArtist;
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
    // Handle on-demand fetch of video metadata (watch page) for noisy My Activity cards
    if (msg.type === 'FETCH_VIDEO_METADATA') {
      try {
        const url = msg.url;
        console.log('[VideoMeta][start]', { url });
        const forceRefresh = !!msg.forceRefresh;
        // extract a canonical video id (v= or youtu.be or /shorts/)
        const vid = (function(u){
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
          } catch(e){ return null; }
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
          console.debug('[VideoMeta] Using canonical watch URL instead of music subdomain:', primaryFetchUrl);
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
              console.debug('[VideoMeta] Cache hit but considered stale generic, re-fetching for refinement', { vid, artist: rec.meta?.artist });
            } else {
            console.debug('[VideoMeta] Cache hit', { vid, url: primaryFetchUrl, artist: rec.meta?.artist, realArtist: rec.meta?.realArtist, source: rec.meta?.source, refineStats: rec.meta?._refineStats });
            // Emit synthetic final/end logs for cache hits so caller sees consistent markers
            try {
              const meta = rec.meta || {};
              console.log(`[VideoMeta][final][vid:${vid}][cache] ${meta.realArtist || meta.artist || 'UNKNOWN'} – ${meta.title || '(no-title)'}`, { title: meta.title, artist: meta.artist, realArtist: meta.realArtist, source: meta.source, stats: meta._refineStats, logTail: (meta._refineLog||[]).slice(-8), ageMs: now - rec._fetchedAt, forced: false });
              console.log('[VideoMeta][end]', { vid, url: primaryFetchUrl, cached: true });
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
              console.debug('[VideoMeta] Primary fetch failed, attempting fallback:', fallback, 'error:', e.message);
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
  const refineStats = { genericChannel:false, tried:0, accepted:false };

        // Small helper reused across passes
        function attemptRefineFromHtml(htmlSource, passLabel='pass1') {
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
            function isGenericChannelName(name){
              if(!name) return true;
              const n = name.toLowerCase().trim();
              if(n === 'release' || n === 'topic' || n === 'various artists') return true;
              return false;
            }
            const topicMatch = meta.artist.match(/^(.*)\s*-\s*Topic$/i);
            if(topicMatch){
              const left = topicMatch[1].trim();
              if(left && !isGenericChannelName(left)){
                meta.realArtist = left;
                refineLog.push('channelLeftSalvage:'+left);
                refineStats.accepted = true;
              } else {
                refineStats.genericChannel = true;
              }
            } else if(isGenericChannelName(meta.artist)) {
              refineStats.genericChannel = true;
            }
            // Attempt deeper refinement if still generic or not yet accepted
            const generic = /^(release|various artists|topic)$/i;
            function deriveRealArtistFromText(txt) {
              if (!txt) return null;
              const lines = txt.split(/\r|\n/).map(s=>s.trim()).filter(Boolean).slice(0,25);
              for(const line of lines){
                refineStats.tried++;
                // 1) Pattern: ARTIST – TITLE or TITLE – ARTIST (we try to identify which side matches existing meta.title)
                const delimMatch = line.match(/^(.{2,150}?)\s[-–—·•|]\s(.{2,150})$/);
                if(delimMatch){
                  const a = delimMatch[1].trim();
                  const b = delimMatch[2].trim();
                  const mt = meta.title.toLowerCase();
                  if(b.toLowerCase() === mt){
                    if(!isGenericChannelName(a.toLowerCase())){refineLog.push('delimLineArtistLeft:'+line);return a;}
                  } else if(a.toLowerCase() === mt){
                    if(!isGenericChannelName(b.toLowerCase())){refineLog.push('delimLineArtistRight:'+line);return b;}
                  }
                }
                // 1b) Dot / bullet separated pattern: TITLE · ARTIST  or  ARTIST · TITLE
                const dotMatch = line.match(/^(.{2,120}?)\s*[·•]\s*(.{2,120})$/);
                if(dotMatch){
                  const left = dotMatch[1].trim();
                  const right = dotMatch[2].trim();
                  const mt = meta.title.toLowerCase();
                  if(left.toLowerCase() === mt && !isGenericChannelName(right.toLowerCase())){ refineLog.push('dotLineArtistRight:'+line); return right; }
                  if(right.toLowerCase() === mt && !isGenericChannelName(left.toLowerCase())){ refineLog.push('dotLineArtistLeft:'+line); return left; }
                }
                // 2) "TITLE by ARTIST" pattern
                const byMatch = line.match(/^(.{2,150}?)\s+by\s+(.{2,120})$/i);
                if(byMatch){
                  const t = byMatch[1].trim();
                  const a2 = byMatch[2].trim();
                  if(t.toLowerCase() === meta.title.toLowerCase() && !isGenericChannelName(a2.toLowerCase())){refineLog.push('byPattern:'+line);return a2;}
                }
                // 3) Provided to YouTube block: look for phrase and previous line as title, next line as artist
                if(/Provided to YouTube by/i.test(line)){
                  const idx = lines.indexOf(line);
                  const prev = lines[idx-1];
                  const next = lines[idx+1];
                  const next2 = lines[idx+2];
                  if(prev && prev.toLowerCase() === meta.title.toLowerCase() && next && !isGenericChannelName(next.toLowerCase())){refineLog.push('providedBlockNext:'+next);return next;}
                  // Variant: next line is combined "TITLE · ARTIST"
                  if(next && /[·•]/.test(next) && next.toLowerCase().includes(meta.title.toLowerCase())){
                    const parts = next.split(/[·•]/).map(s=>s.trim()).filter(Boolean);
                    if(parts.length === 2){
                      const [p1,p2] = parts;
                      if(p1.toLowerCase() === meta.title.toLowerCase() && !isGenericChannelName(p2.toLowerCase())) { refineLog.push('providedDotPattern:'+next); return p2; }
                      if(p2.toLowerCase() === meta.title.toLowerCase() && !isGenericChannelName(p1.toLowerCase())) { refineLog.push('providedDotPattern:'+next); return p1; }
                    }
                  }
                  // Variant: Provided line, then track line, then artist line (original logic below already), but also support if artist appears two lines below when next line is title only.
                  if(!next || next.toLowerCase() !== meta.title.toLowerCase()){
                    if(next && next2 && next2.length < 120 && !isGenericChannelName(next2.toLowerCase()) && next.toLowerCase() === meta.title.toLowerCase()){
                      refineLog.push('providedBlockNext2:'+next2);return next2;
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
                refineLog.push('refinedFromDesc:'+meta.realArtist);
                refineStats.accepted = true;
                console.debug('[VideoMeta] Refined real artist from description:', meta.realArtist, 'orig:', meta.artist, 'vid:', vid);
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
                refineLog.push('albumFromDesc:'+meta.album);
              }
            }
          }
        } catch (e) { /* ignore parse errors */ }
        // 2) JSON-LD (now also if meta exists but still generic w/out realArtist)
        const isGenericArtist = (a)=> {
          if(!a) return true;
            const n = a.trim().toLowerCase();
            if(/^(release|topic|various artists)$/.test(n)) return true;
            if(/^(release\s*-\s*topic)$/.test(n)) return true; // special generic channel case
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
                    refineLog.push('jsonLdRefine:'+meta.realArtist+':'+passLabel);
                    refineStats.accepted = true;
                  }
                  if (album && !meta.album) {
                    meta.album = String(album).trim();
                    refineLog.push('jsonLdAlbum:'+meta.album+':'+passLabel);
                  }
                  break;
                }
              }
            } catch (e) { /* ignore */ }
          }
          const dur = Date.now() - startRefine;
          if (meta) {
            console.debug(`[VideoMeta][refine-pass:${passLabel}][vid:${vid}]`, { artist: meta.artist, realArtist: meta.realArtist, source: meta.source, refineStats, partialLog: refineLog.slice(-5), durationMs: dur });
          } else {
            console.debug(`[VideoMeta][refine-pass:${passLabel}][vid:${vid}] no meta`, { durationMs: dur });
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
            const ogLines = ogDesc.split(/\n|\r/).map(s=>s.trim()).filter(Boolean);
            const candidate = ogLines.find(l => /\bby\b/i.test(l));
            if (candidate) {
              const m2 = candidate.match(/\bby\b\s+([^|,]{2,100})/i);
              if (m2) {
                const candArtist = m2[1].trim();
                if (!/topic/i.test(candArtist)) {
                  meta.realArtist = candArtist;
                  refineLog.push('ogDescByLine:'+candArtist+':'+passLabel);
                  refineStats.accepted = true;
                }
              }
            }
          }
        }
        }

        // Run first pass refinement
        attemptRefineFromHtml(html,'pass1');

        // Second pass: if still generic + have musicUrlForFallback different from primary, fetch and attempt again
        if (musicUrlForFallback && (!meta || (/^(release|topic|various artists)$/i.test((meta.realArtist || meta.artist || ''))))) {
          try {
            const musicHtml = await tryFetch(musicUrlForFallback);
            console.debug('[VideoMeta] Performing second-pass (music domain) refinement', { vid, musicUrlForFallback });
            attemptRefineFromHtml(musicHtml,'musicPass');
          } catch(e){ refineLog.push('musicFallbackFailed:'+e.message); }
        }
        // Attempt additional Provided-first pattern on combined shortDesc + micro description if still generic
        if (meta && !meta.realArtist && /^(release|topic|various artists)$/i.test(meta.artist || '')) {
          const candidateBlocks = [];
          const descBundle = [];
          // gather description sources we already parsed in attemptRefineFromHtml closure vars (vd, micro not here) -> reuse html text scanning
          const rawDescMatches = Array.from(html.matchAll(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']+)["']/gi));
          rawDescMatches.forEach(m => descBundle.push(m[1]));
          const joined = descBundle.join('\n');
          const lines = joined.split(/\r|\n/).map(s=>s.trim()).filter(Boolean).slice(0,40);
          for(let i=0;i<lines.length;i++){
            const line = lines[i];
            if(/Provided to YouTube by/i.test(line)){
               // Pattern variant: Provided..., Track, Artist
               const trackLine = lines[i+1];
               const artistLine = lines[i+2];
               if(trackLine && artistLine && artistLine.length < 120 && !/topic/i.test(artistLine) && artistLine !== trackLine){
                  if(!meta.title || meta.title.toLowerCase() === trackLine.toLowerCase()){
                     meta.realArtist = artistLine.trim();
                     refineLog.push('providedFirstPattern:'+artistLine);
                     refineStats.accepted = true;
                     break;
                  }
               }
            }
          }
        }

        // Save to cache
        if(meta){ meta._refineLog = refineLog; meta._refineStats = refineStats; }
        if(!meta){ console.log(`[VideoMeta][final][vid:${vid}] no-metadata`, { originalUrl, tried: fetchTried }); }
        else {
          console.log(`[VideoMeta][final][vid:${vid}] ${meta.realArtist || meta.artist || 'UNKNOWN'} – ${meta.title}`, { title: meta.title, artist: meta.artist, realArtist: meta.realArtist, source: meta.source, stats: meta._refineStats, logTail: (meta._refineLog||[]).slice(-8) });
        }
        console.log('[VideoMeta][end]', { vid, url: originalUrl });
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
        const { dedupeMinutes = DEDUPE_WINDOW_MINUTES, recencyWindowMinutes = DEFAULT_RECENCY_WINDOW_MINUTES } = await new Promise(r => chrome.storage.sync.get({
          dedupeMinutes: DEDUPE_WINDOW_MINUTES,
          recencyWindowMinutes: DEFAULT_RECENCY_WINDOW_MINUTES,
        }, r));
        // Derive recent fetch size based on recency window (tracks/hour heuristic with buffer)
        const TRACKS_PER_HOUR = 15; // conservative estimate
        const BUFFER = 1.3; // 30% headroom
        const computedRecentLimit = Math.min(1000, Math.max(50, Math.round((recencyWindowMinutes/60) * TRACKS_PER_HOUR * BUFFER)));
        // Compute threshold & pull recent
        const sinceEpochSec = Math.floor(Date.now()/1000) - recencyWindowMinutes * 60;
  const recent = await fetchRecent(computedRecentLimit, sinceEpochSec);
  console.log('[Scrobble] Fetched recent scrobbles:', recent.length, { usedLimit: computedRecentLimit, recencyWindowMinutes });
        const idx = recent.reduce((m, r) => {
          const { artist, title } = sanitizeTrackInfo(r);
          const k = `${artist}|${title}`;
          (m[k] ||= []).push(r.timestamp);
          return m;
        }, {});
  const windowSec = dedupeMinutes * 60; // de-dupe window

        const toPost = incoming.filter(it => {
          const normIt = sanitizeTrackInfo(it);
          if (it.timestamp < sinceEpochSec) return false; // ignore items older than recency window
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
                      'toPost:', toPost.length,
                      'recencyWindowMinutes:', recencyWindowMinutes,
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
