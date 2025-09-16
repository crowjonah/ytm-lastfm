// Scan cancellation state
let scanCancelled = false;
/* content.js — cards-only scrape (no dialogs) */

const delay = (ms) => new Promise(r => setTimeout(r, ms));
const DEFAULT_SCROLL_DELAY = 3000;
const DEFAULT_MAX_SCROLLS = 30;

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

/** Extract title + artist from the visible card text/links */
function extractTitleArtist(card) {
  let title = '';
  let artist = '';

  // Common: “Watched <a>Title</a>”
  const watched = Array.from(card.querySelectorAll('div,span'))
    .find(el => /\bWatched\b/i.test(el.textContent || ''));
  const titleA = watched?.querySelector('a');
  if (titleA) title = (titleA.textContent || '').trim();

  // Next link is usually artist/channel (“Something – Topic”)
  if (!artist) {
    const links = Array.from(card.querySelectorAll('a'));
    const pick = links.find(a => {
      const t = (a.textContent || '').trim().toLowerCase();
      return t && t !== (title || '').toLowerCase() && t !== 'details';
    });
    if (pick) artist = (pick.textContent || '').trim();
  }
  // Clean up artist: remove ' - Topic' or similar suffix
  artist = artist.replace(/\s*-\s*Topic$/i, '').trim();

  // Text fallback like “Title · Artist” or “Title - Artist”
  if (!title || !artist) {
    const text = (card.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
    const line = text.find(l => /·|•|-/.test(l)) || '';
    if (line) {
      const sep = line.includes('·') ? '·' : (line.includes('•') ? '•' : '-');
      const [a, b] = line.split(sep).map(s => s.trim());
      if (a && b) {
        if (!title) title = a;
        if (!artist) artist = b;
      }
    }
  }
  return { title, artist };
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


/** Auto-scroll the page to load all cards */
async function autoScrollToLoadAllCards({ maxScrolls = DEFAULT_MAX_SCROLLS, scrollDelay = DEFAULT_SCROLL_DELAY, debug = true } = {}) {
  let lastCount = 0;
  let scrolls = 0;
  scanCancelled = false;
  while (scrolls < maxScrolls) {
    if (scanCancelled) {
      if (debug) console.debug('[YT Activity] Scan cancelled during autoScroll.');
      break;
    }
    const cards = findCards();
    if (debug) console.debug(`[YT Activity] Scroll #${scrolls+1}: found ${cards.length} cards`);
    if (cards.length > lastCount) {
      lastCount = cards.length;
      window.scrollTo(0, document.body.scrollHeight);
      await delay(scrollDelay);
      scrolls++;
    } else {
      if (debug) console.debug('[YT Activity] No new cards after scroll, stopping.');
      break;
    }
  }
  window.scrollTo(0, 0); // Return to top
}

/** Main: harvest visible cards, with auto-scroll */
async function parsePage(onlyVisible = true, debug = true) {
  // Load scroll options from Chrome storage
  const {
    maxScrolls = DEFAULT_MAX_SCROLLS,
    scrollDelay = DEFAULT_SCROLL_DELAY
  } = await new Promise(res => {
    if (chrome && chrome.storage && chrome.storage.sync) {
      chrome.storage.sync.get({ maxScrolls: DEFAULT_MAX_SCROLLS, scrollDelay: DEFAULT_SCROLL_DELAY }, res);
    } else {
      res({ maxScrolls: DEFAULT_MAX_SCROLLS, scrollDelay: DEFAULT_SCROLL_DELAY });
    }
  });
  // Auto-scroll to load all cards first
  scanCancelled = false;
  await autoScrollToLoadAllCards({ maxScrolls, scrollDelay, debug });
  if (scanCancelled) {
    if (debug) console.debug('[YT Activity] Scan cancelled during parsePage.');
    return [];
  }
  const cards = findCards();
  if (debug) console.debug('[YT Activity] cards found:', cards.length, cards);

  const items = [];
  for (const card of cards) {
    if (scanCancelled) {
      if (debug) console.debug('[YT Activity] Scan cancelled during card parse.');
      break;
    }
    const { title, artist } = extractTitleArtist(card);
    const timestamp = parseCardTimestamp(card);

    if (debug) {
      console.log('[YT Activity] CARD:', {
        title, artist, timestamp, preview: (card.innerText || '').slice(0, 160)
      });
    }

    if (title && artist && timestamp) {
      items.push({ title, artist, timestamp });
    }
  }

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
      sendResponse({ ok: true });
    }
  })();
  return true;
});
