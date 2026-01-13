// Scan cancellation state
let scanCancelled = false;
/* content.js — cards-only scrape (no dialogs) */

const delay = (ms) => new Promise(r => setTimeout(r, ms));
const DEFAULT_SCROLL_DELAY = 3000; // fixed (no longer user-configurable)
// Emit progress messages to the extension (popup listens and updates the UI)
function emitProgress(payload){
  try { chrome.runtime.sendMessage({ type: 'SCRAPE_PROGRESS', ...payload }); } catch(e){}
}
const DEFAULT_MAX_SCROLLS = 60; // reasonable upper bound to load enough cards
const BOUNDARY_SCROLL_SLOP_MINUTES = 10; // small overlap so boundary edge items are included
// Default recency window: 14 days (in minutes)
const DEFAULT_RECENCY_WINDOW_MINUTES = 14 * 24 * 60;
// Performance caps to avoid too many background fetches per page
const DEFAULT_MAX_META_FETCHES = 12; // limit artist/title repair fetches
const DEFAULT_MAX_ALBUM_ENRICH = 8;  // limit album-only enrichment fetches

/** Robustly find “YouTube Music” activity rows */
function findCards() {
  const aria = Array.from(
    document.querySelectorAll('[role="listitem"][aria-label*="YouTube Music" i]')
  );
  if (aria.length) return aria;

  // Fallback: any container that clearly contains “YouTube Music”
  const cands = Array.from(document.querySelectorAll('c-wiz,[data-log-entry],c-wiz[role]'))
    .filter(el => /YouTube Music/i.test(el.textContent || ''));
  return Array.from(new Set(cands));
}

// --- Artist quality helpers (shared between extraction + post-metadata cleanup) ---
const ARTIST_BLACKLIST = new Set([
  'release','topic','release - topic','youtube','youtube music','details','unknown','official music video'
]);
const norm = s => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
function isArtistBlacklisted(s) {
  if (!s) return true;
  const n = norm(s);
  if (!n) return true;
  if (ARTIST_BLACKLIST.has(n)) return true;
  if (/^(release|topic|official|music|audio|vevo)$/i.test(n)) return true;
  if (n.length <= 2) return true; // very short / noise
  return false;
}
function cleanArtist(a) {
  return (a || '').replace(/\s*-\s*Topic$/i, '').trim();
}
function salvageTopicChannel(a){
  if(!a) return '';
  const m = a.match(/^(.*)\s*-\s*Topic$/i);
  if(m){
    const left = m[1].trim();
    if(left && !isArtistBlacklisted(left) && left.toLowerCase() !== 'release') return left; // salvage
  }
  return '';
}

/** Extract title + artist from the visible card text/links (card-only heuristics) */
function extractTitleArtist(card) {
  let title = '';
  let artist = '';
  let channelText = '';

  // Common pattern: “Watched <a>Title</a>” preceding the title anchor
  const watched = Array.from(card.querySelectorAll('div,span'))
    .find(el => /\bWatched\b/i.test(el.textContent || ''));
  const titleA = watched?.querySelector('a');
  if (titleA) title = (titleA.textContent || '').trim();

  // First non-details anchor differing from title often is channel/artist
  if (!artist) {
    const links = Array.from(card.querySelectorAll('a'));
    const pick = links.find(a => {
      const t = (a.textContent || '').trim();
      if (!t) return false;
      const tl = t.toLowerCase();
      return tl !== (title || '').toLowerCase() && tl !== 'details';
    });
    if (pick) {
      channelText = pick.textContent || '';
      artist = channelText.trim();
    }
  }
  artist = cleanArtist(artist);

  // Prefer explicit channel/user links if current artist is missing/blacklisted
  if (!artist || isArtistBlacklisted(artist)) {
    const links = Array.from(card.querySelectorAll('a[href]'));
    const channelLink = links.find(a => /\/(channel|c|user)\//i.test(a.getAttribute('href') || '')
      && (a.textContent || '').trim()
      && norm(a.textContent) !== norm(title));
    if (channelLink) {
      channelText = channelLink.textContent || channelText;
      artist = cleanArtist(channelLink.textContent || '');
    }
  }

  // If still missing/blacklisted, scan text lines for a plausible artist line
  if (!artist || isArtistBlacklisted(artist)) {
    const lines = (card.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
    for (const ln of lines) {
      if (/Watched/i.test(ln)) continue;
      if (/Details/i.test(ln)) continue;
      if (/\d{1,2}:\d{2}/.test(ln)) continue; // time code
      if (/ago$/.test(ln)) continue; // relative time
      const cleaned = ln.replace(/\s+[-·•]\s+.*/, '').trim();
      if (!cleaned) continue;
      if (!title || norm(cleaned) !== norm(title)) {
        if (/[a-zA-Z]/.test(cleaned) && cleaned.length > 2) {
          artist = cleanArtist(cleaned);
          break;
        }
      }
    }
  }

  // Fallback pattern: a line with a separator that might be Title - Artist or Title · Artist
  if ((!title || !artist) && card.innerText) {
    const textLines = (card.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
    const line = textLines.find(l => /·|•|-/.test(l)) || '';
    if (line) {
      const sep = line.includes('·') ? '·' : (line.includes('•') ? '•' : '-');
      const parts = line.split(sep).map(s => s.trim()).filter(Boolean);
      if (parts.length === 2) {
        const [a, b] = parts;
        if (!title) title = a;
        if (!artist) artist = cleanArtist(b);
      }
    }
  }

  // Salvage artist from channel naming pattern “Artist - Topic” if that yields something non-generic
  if ((!artist || isArtistBlacklisted(artist)) && channelText) {
    const salv = salvageTopicChannel(channelText);
    if (salv) artist = salv;
  }

  if (isArtistBlacklisted(artist) || norm(artist) === norm(title)) artist = '';
  return { title, artist };
}

// Ask background to fetch video metadata for a given URL (returns {title, artist} or null)
function fetchVideoMetadataFromBg(url) {
  return new Promise(res => {
    try {
      chrome.runtime.sendMessage({ type: 'FETCH_VIDEO_METADATA', url }, (resp) => {
        if (!resp || !resp.ok) return res(null);
        return res(resp.meta || null);
      });
    } catch (e) { res(null); }
  });
}

/** Parse a timestamp that appears on the card line (Today/Yesterday/Date at HH:MM [AM/PM]) */
function parseCardTimestamp(card) {
  // Use the closest ancestor with data-date for the date
  let dateStr = null;
  let dateEl = card.closest('[data-date]');
  if (dateEl) dateStr = dateEl.getAttribute('data-date');
  let year, month, day;
  if (dateStr && /^\d{8}$/.test(dateStr)) {
    year = parseInt(dateStr.slice(0,4), 10);
    month = parseInt(dateStr.slice(4,6), 10) - 1; // JS months are 0-based
    day = parseInt(dateStr.slice(6,8), 10);
  } else {
    // Fallback: today
    let now = new Date();
    year = now.getFullYear();
    month = now.getMonth();
    day = now.getDate();
  }

  // Parse time from card text
  const txt = (card.innerText || '').replace(/\s+/g, ' ');
  let m = txt.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (!m) return 0;
  let hh = parseInt(m[1], 10);
  let mm = parseInt(m[2], 10);
  let ampm = (m[3] || '').toUpperCase();
  if (ampm === 'PM' && hh < 12) hh += 12;
  if (ampm === 'AM' && hh === 12) hh = 0;

  // Build local Date, then get UTC timestamp
  const localDate = new Date(year, month, day, hh, mm, 0, 0); // local time
  const ts = localDate.getTime() / 1000; // UTC epoch seconds
  if (window.DEBUG_YTM_SCRAPER) {
    console.log('[YT Activity] Using data-date:', dateStr, 'and time:', `${hh}:${mm} ${ampm}`,'for card:', card.innerText?.slice(0,120), '-> timestamp:', ts, 'local:', localDate.toString());
  }
  return Number.isFinite(ts) ? ts : 0;
}


/** Auto-scroll the page to load all cards (adaptive: stop when oldest card < oldestAllowedSec) */
async function autoScrollToLoadAllCards({ maxScrolls = DEFAULT_MAX_SCROLLS, scrollDelay = DEFAULT_SCROLL_DELAY, debug = true, oldestAllowedSec = 0 } = {}) {
  let lastCount = 0;
  let scrolls = 0;
  scanCancelled = false;
  let oldestSeen = Infinity;
  let earlyStopReason = '';
  while (scrolls < maxScrolls) {
    if (scanCancelled) {
      earlyStopReason = 'cancelled';
      if (debug) console.debug('[YT Activity] Scan cancelled during autoScroll.');
      break;
    }
    const cards = findCards();
    // compute min timestamp among currently visible cards (approx order newest->older vertically)
    let newestBatchOldestTs = Infinity;
    for (const c of cards.slice(-40)) { // sample last 40 for speed
      const ts = parseCardTimestamp(c);
      if (ts && ts < newestBatchOldestTs) newestBatchOldestTs = ts;
    }
    if (newestBatchOldestTs < oldestSeen) oldestSeen = newestBatchOldestTs;
    if (debug) console.debug(`[YT Activity] Scroll #${scrolls+1}: cards=${cards.length} oldestSeenTs=${oldestSeen} oldestAllowedSec=${oldestAllowedSec}`);
    emitProgress({ phase: 'scroll', cardsLoaded: cards.length, scrollIndex: scrolls, oldestSeen, oldestAllowedSec });
    // Stop early if we have at least one card and the oldest we can see is already older than window
    if (cards.length && oldestAllowedSec && oldestSeen !== Infinity && oldestSeen < oldestAllowedSec) {
      earlyStopReason = 'oldestExceeded';
      if (debug) console.debug('[YT Activity] Adaptive stop: oldestSeen below oldestAllowedSec.');
      break;
    }
    if (cards.length > lastCount) {
      lastCount = cards.length;
      window.scrollTo(0, document.body.scrollHeight);
      await delay(scrollDelay);
      scrolls++;
      continue;
    }
    earlyStopReason = 'noNewCards';
    if (debug) console.debug('[YT Activity] No new cards after scroll, stopping.');
    break;
  }
  if (!earlyStopReason && scrolls >= maxScrolls) earlyStopReason = 'capReached';
  window.scrollTo(0, 0); // Return to top
  return { scrollsPerformed: scrolls, oldestSeen, oldestAllowedSec, earlyStopReason, scrollDelayMs: scrollDelay, scrollCap: maxScrolls };
}

/** Main: harvest visible cards, with auto-scroll */
async function parsePage(onlyVisible = true, debug = true) {
  // Only recencyWindowMinutes is configurable now
  const { recencyWindowMinutes = DEFAULT_RECENCY_WINDOW_MINUTES, enableAlbumEnrichment = true, maxMetaFetches = DEFAULT_MAX_META_FETCHES, maxAlbumEnrich = DEFAULT_MAX_ALBUM_ENRICH, lastBoundaryEpochSec = 0 } = await new Promise(res => {
    if (chrome?.storage?.sync) {
      chrome.storage.sync.get({ recencyWindowMinutes: DEFAULT_RECENCY_WINDOW_MINUTES, enableAlbumEnrichment: true, maxMetaFetches: DEFAULT_MAX_META_FETCHES, maxAlbumEnrich: DEFAULT_MAX_ALBUM_ENRICH, lastBoundaryEpochSec: 0 }, res);
    } else {
      res({ recencyWindowMinutes: DEFAULT_RECENCY_WINDOW_MINUTES, enableAlbumEnrichment: true, maxMetaFetches: DEFAULT_MAX_META_FETCHES, maxAlbumEnrich: DEFAULT_MAX_ALBUM_ENRICH, lastBoundaryEpochSec: 0 });
    }
  });
  // Determine oldest allowed timestamp before scrolling so auto-scroll can stop early
  let nowSec = Date.now()/1000;
  let oldestAllowed = nowSec - recencyWindowMinutes * 60;
  if (lastBoundaryEpochSec && Number.isFinite(lastBoundaryEpochSec)) {
    const boundaryWithSlop = Number(lastBoundaryEpochSec) - BOUNDARY_SCROLL_SLOP_MINUTES * 60;
    oldestAllowed = Math.max(oldestAllowed, boundaryWithSlop);
  }
  scanCancelled = false;
  const scrollStats = await autoScrollToLoadAllCards({ maxScrolls: DEFAULT_MAX_SCROLLS, scrollDelay: DEFAULT_SCROLL_DELAY, debug, oldestAllowedSec: oldestAllowed });
  if (scanCancelled) {
    if (debug) console.debug('[YT Activity] Scan cancelled during parsePage.');
    return [];
  }
  const cards = findCards();
  if (debug) console.debug('[YT Activity] cards found:', cards.length, cards);
  emitProgress({ phase: 'parse-start', totalCards: cards.length });

  const items = [];
  let metaFetches = 0;
  let metaImproved = 0;
  let albumEnrichFetches = 0;
  // Added counters + skip diagnostics (ensure they exist after earlier refactors)
  let kept = 0;
  let skipNoArtist = 0;
  let skipNoTitle = 0;
  let skipNoTimestamp = 0;
  const skippedSamples = [];
  // refresh nowSec (cheap) before iterating; oldestAllowed already defined
  nowSec = Date.now()/1000;
  let processed = 0;
  for (const card of cards) {
    if (scanCancelled) {
      if (debug) console.debug('[YT Activity] Scan cancelled during card parse.');
      break;
    }
    const { title, artist } = extractTitleArtist(card);
    let finalTitle = title;
    let finalArtist = artist;
    let finalAlbum = '';
    let lastMeta = null; // track last fetched metadata for skip diagnostics
    // If artist is missing or looks bad, try fetching video page metadata
    if ((!finalArtist || isArtistBlacklisted(finalArtist)) && metaFetches < maxMetaFetches) {
      // find link to watch page
      const a = card.querySelector('a[href]');
      const href = a ? a.href : null;
      if (href) {
        // ask bg for parsed metadata, with an internal timeout
        const metaPromise = fetchVideoMetadataFromBg(href);
        const meta = await Promise.race([
          metaPromise,
          new Promise(r => setTimeout(() => r(null), 800))
        ]);
        if (meta && (meta.artist || meta.title)) {
          metaFetches++;
          lastMeta = meta;
          if (!finalTitle && meta.title) finalTitle = meta.title;
          if (meta.realArtist && (!finalArtist || isArtistBlacklisted(finalArtist))) {
            if (debug) console.debug('[YT Activity] Using refined realArtist from metadata:', meta.realArtist);
            finalArtist = meta.realArtist;
          } else if (meta.artist) {
            finalArtist = meta.artist;
          }
          if (!finalAlbum && meta.album) {
            finalAlbum = meta.album;
          }
          // Re-sanitize artist after metadata fetch
          const before = finalArtist;
          finalArtist = cleanArtist(finalArtist);
          if (isArtistBlacklisted(finalArtist) || norm(finalArtist) === norm(finalTitle)) finalArtist = '';
          if (debug) console.debug('[YT Activity] Metadata fetch result:', meta, 'href:', href, 'after clean artist=', finalArtist || '(cleared)');
          if (before && finalArtist && norm(before) !== norm(finalArtist)) metaImproved++;
        }
      }
    }
          // Secondary heuristic: derive artist from common "Artist - Title" patterns if still missing/blacklisted
          if ((!finalArtist || isArtistBlacklisted(finalArtist)) && finalTitle) {
            // Pattern: "Artist - Track" or "Artist – Track" where current title actually contains a separator and maybe the card scraped only part
            const sepMatch = finalTitle.match(/^(.*?)\s[-–—:]\s(.{3,})$/);
            if (sepMatch) {
              const candidateArtist = cleanArtist(sepMatch[1]);
              const candidateTitle = sepMatch[2].trim();
              if (candidateArtist && !isArtistBlacklisted(candidateArtist) && candidateTitle.length > 2 && candidateTitle.length < 300) {
                if (debug) console.debug('[YT Activity] Heuristic artist-from-title applied:', { beforeTitle: finalTitle, newArtist: candidateArtist, newTitle: candidateTitle });
                // Only overwrite if we previously lacked an artist or it was blacklisted
                finalArtist = candidateArtist;
                // If what we thought was title actually included artist, replace with the right-hand side
                finalTitle = candidateTitle;
              }
            }
            // Pattern: "Title (feat. Artist)" does not help for main artist generally; skip.
          }
    const timestamp = parseCardTimestamp(card);

    processed++;
    if (processed % 20 === 0) emitProgress({ phase: 'parse', processed, totalCards: cards.length });
    if (debug) {
      console.log('[YT Activity] CARD:', {
        title, artist, timestamp, preview: (card.innerText || '').slice(0, 160)
      });
    }

    const preview = (card.innerText || '').slice(0, 180).replace(/\s+/g,' ').trim();
    // If we have title+artist, try a quick metadata fetch to enrich album if missing
    if (enableAlbumEnrichment && finalTitle && finalArtist && !finalAlbum && albumEnrichFetches < maxAlbumEnrich) {
      const a = card.querySelector('a[href]');
      const href = a ? a.href : null;
      if (href) {
        const meta = await Promise.race([
          fetchVideoMetadataFromBg(href),
          new Promise(r => setTimeout(() => r(null), 700))
        ]);
        if (meta && meta.album && !finalAlbum) { finalAlbum = meta.album; albumEnrichFetches++; }
      }
    }

    if (finalTitle && finalArtist && timestamp) {
      const albumArtist = finalArtist; // default to main artist
      items.push({ title: finalTitle, artist: finalArtist, timestamp, album: finalAlbum || undefined, albumArtist });
      kept++;
    } else if (debug) {
      let reason = '';
      if (!finalTitle) { reason = 'no-title'; skipNoTitle++; }
      else if (!finalArtist) { reason = 'no-artist'; skipNoArtist++; }
      else if (!timestamp) { reason = 'no-timestamp'; skipNoTimestamp++; }
      else { reason = 'unknown-skip'; }
      if (skippedSamples.length < 12) {
        skippedSamples.push({ reason, title: finalTitle, artist: finalArtist, album: finalAlbum, rawTitle: title, rawArtist: artist, meta: lastMeta, timestamp, preview });
      }
      console.debug('[YT Activity] SKIP', reason, { finalTitle, finalArtist, rawTitle: title, rawArtist: artist, timestamp, meta: lastMeta, preview });
    }
  }
  if (debug) console.debug('[YT Activity] Parsed items count:', items.length,
    'metadata fetches:', metaFetches,
    'album enrich fetches:', albumEnrichFetches,
    'improved artists:', metaImproved,
    'skips:', { noArtist: skipNoArtist, noTitle: skipNoTitle, noTimestamp: skipNoTimestamp },
    'recencyWindowMinutes:', recencyWindowMinutes,
    'scrollStats:', scrollStats);
  if (debug && skippedSamples.length) console.debug('[YT Activity] Skipped sample details:', skippedSamples);
  emitProgress({ phase: 'done', itemsCount: items.length });
  // Persist the last scrape items so the popup can recover if it was closed mid-run
  try {
    await new Promise(r => chrome.storage.local.set({ lastScrapeItems: { items, createdAt: Date.now() } }, r));
  } catch(e) { /* ignore */ }
  return items;
}

/** (Optional) put "YouTube Music" in the My Activity search */
function setSearchFilter(filterText = 'YouTube Music') {
  const input = document.querySelector('input[aria-label*="Search box" i], input[type="search"]');
  if (input) {
    input.focus();
    input.value = filterText;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }
}

/** RPC from popup */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === 'SCRAPE') {
      scanCancelled = false;
      const items = await parsePage(undefined, !!msg.debug);
      console.log('[YT Activity] items parsed:', items);
      sendResponse({ ok: true, items });
    } else if (msg.type === 'SET_FILTER') {
      setSearchFilter(msg.filterText || 'YouTube Music');
      sendResponse({ ok: true });
    } else if (msg.type === 'CANCEL_SCAN') {
      scanCancelled = true;
      emitProgress({ phase: 'cancelled' });
      sendResponse({ ok: true });
    }
  })();
  return true;
});

// --- Last.fm library duplicate highlighter ---
(function(){
  try {
    const href = location.href;
    if (!/https:\/\/www\.last\.fm\/user\/[^/]+\/library/i.test(href)) return;
    // Pull the last preview batch (dry-run) and highlight matching rows in the library.
    chrome.storage.local.get(['lastPreviewBatch'], ({ lastPreviewBatch }) => {
      const items = lastPreviewBatch?.items || [];
      if (!Array.isArray(items) || !items.length) return;
      const toNorm = (s)=> (s||'').toLowerCase().replace(/\s+/g,' ').trim();
      const fuzzy = (a,b)=>{
        if(!a||!b) return false; a=toNorm(a); b=toNorm(b);
        if(a===b) return true; if(a.includes(b)||b.includes(a)) return true;
        return false;
      };
      const byDay = items.reduce((m,it)=>{ const d=new Date(it.timestamp*1000); const y=d.getUTCFullYear(); const mo=String(d.getUTCMonth()+1).padStart(2,'0'); const da=String(d.getUTCDate()).padStart(2,'0'); const key=`${y}-${mo}-${da}`; (m[key] ||= []).push(it); return m; },{});
      const rows = Array.from(document.querySelectorAll('tr.chartlist-row'));
      rows.forEach(row => {
        const artistEl = row.querySelector('td.chartlist-artist a, td.chartlist-artist');
        const titleEl  = row.querySelector('td.chartlist-name a, td.chartlist-name');
        const timeEl   = row.querySelector('td.chartlist-timestamp, td.chartlist-date');
        const artist = (artistEl?.textContent||'').trim();
        const title  = (titleEl?.textContent||'').trim();
        const dateTxt = (timeEl?.textContent||'').trim();
        // Parse a day key from the date text (e.g., "5 Dec 9:18am" -> YYYY-MM-DD via row header date)
        // We fallback to the page's from/to query when available.
        let dayKey = null;
        const mUrl = location.search.match(/(?:\?|&)from=(\d{4}-\d{2}-\d{2}).*?(?:&|$)/);
        const mUrl2 = location.search.match(/(?:\?|&)to=(\d{4}-\d{2}-\d{2}).*?(?:&|$)/);
        if (mUrl && mUrl[1]) dayKey = mUrl[1];
        // If only single-day view, to= equals from; we still use from.
        // If no query bounds, try to extract the table header date
        if (!dayKey) {
          const header = document.querySelector('.page-section .page-section-title, h2, h3');
          const ht = (header?.textContent||'').trim();
          const dm = ht.match(/(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{4})/);
          if (dm) {
            const y = dm[3];
            const monMap = {Jan:'01',Feb:'02',Mar:'03',Apr:'04',May:'05',Jun:'06',Jul:'07',Aug:'08',Sep:'09',Oct:'10',Nov:'11',Dec:'12'};
            const mon = monMap[dm[2]] || null;
            const dd = String(dm[1]).padStart(2,'0');
            if (mon) dayKey = `${y}-${mon}-${dd}`;
          }
        }
        const candidates = dayKey ? (byDay[dayKey]||[]) : items;
        const match = candidates.find(it => fuzzy(it.artist, artist) && fuzzy(it.title, title));
        if (match) {
          row.style.outline = '2px solid #ff6f61';
          row.style.background = 'rgba(255, 111, 97, 0.12)';
          const badge = document.createElement('span');
          badge.textContent = match._upgradeCandidate ? 'Scrobble duplicate (upgrade candidate)' : 'Scrobble duplicate';
          badge.style.fontSize = '.85em';
          badge.style.color = '#b33';
          badge.style.marginLeft = '.5rem';
          const nameCell = row.querySelector('td.chartlist-name');
          if (nameCell) nameCell.appendChild(badge);
        }
      });
    });
  } catch(e){ /* noop */ }
})();
