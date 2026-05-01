
const scanBtn = document.getElementById('scan');
const cancelBtn = document.getElementById('cancel');
const resultEl = document.getElementById('result');
// Rules elements
const els = {
  dryRun:        document.getElementById('dryRun'),
  dedupeMinutes: document.getElementById('dedupeMinutes'),
  saveRules:     document.getElementById('saveRules'),
  rulesSaved:    document.getElementById('rulesSaved'),
  recencyValue:  document.getElementById('recencyValue'),
  recencyUnit:   document.getElementById('recencyUnit'),
  recencyStart:  document.getElementById('recencyStart'),
  recencyEnd:    document.getElementById('recencyEnd'),
  allowUpgradeMissingAlbum: document.getElementById('allowUpgradeMissingAlbum'),
  aggressiveAlbumLookup: document.getElementById('aggressiveAlbumLookup'),
};
const previewBlock = document.getElementById('previewBlock');
const previewList = document.getElementById('previewList');
const pushPreviewBtn = document.getElementById('pushPreview');
// Progress UI
const progressWrap = document.getElementById('progress');
const progressBar = document.getElementById('progressBar');
const progressText = document.getElementById('progressText');
// ETA tracking
let progressStartTs = 0;
let etaWindow = [];
const openPreviewTabBtn = document.getElementById('openPreviewTab');
const recoverBtn = document.getElementById('recoverLastScrape');
let scanning = false;
let currentTabId = null;

scanBtn.onclick = async () => {
  if (scanning) return;
  scanBtn.disabled = true;
  cancelBtn.disabled = false;
  resultEl.textContent = 'Scanning...';
  // Show progress UI
  if (progressWrap) progressWrap.style.display = '';
  if (progressBar) { progressBar.max = 100; progressBar.value = 0; }
  if (progressText) progressText.textContent = 'Starting…';
  progressStartTs = Date.now();
  etaWindow = [];
  scanning = true;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id;

  if (!tab || !/^https:\/\/myactivity\.google\.com/.test(tab.url || '')) {
    // Open base My Activity page
    chrome.tabs.create({ url: 'https://myactivity.google.com/myactivity' }, (newTab) => {
      setTimeout(() => {
        chrome.tabs.sendMessage(newTab.id, { type: 'SET_FILTER', filterText: 'YouTube Music' });
      }, 1200);
    });
    resultEl.textContent =
      'Opened Google My Activity in a new tab and set filter to "YouTube Music". Please run the scan there.';
    scanBtn.disabled = false;
    cancelBtn.disabled = true;
    scanning = false;
    return;
  }

  let scraped;
  const debugLogging = await getDebugFlag();
  try {
    scraped = await chrome.tabs.sendMessage(tab.id, {
      type: 'SCRAPE',
      debug: debugLogging,
      ensureFilter: true,
    });
  } catch (e) {
    alert('Could not communicate with the page. Try reloading the My Activity tab, then run again.');
    scanBtn.disabled = false;
    cancelBtn.disabled = true;
    scanning = false;
    return;
  }

  const items = scraped?.items ?? (Array.isArray(scraped) ? scraped : []);
  const count = scraped?.itemsCount ?? items.length ?? 0;

  if (!count) {
    alert('No items found on this page. Check the tab’s DevTools console for debug output.');
    scanBtn.disabled = false;
    cancelBtn.disabled = true;
    scanning = false;
    return;
  }

  const res = await chrome.runtime.sendMessage({
    type: 'SCROBBLE_BATCH',
    items,
    debug: debugLogging,
    forceDryRun: !!els.dryRun?.checked
  });

  resultEl.textContent = res?.msg || `Processed ${count} item(s).`;
  // If we received a preview, render it and show push button
  const preview = res?.preview || [];
  if (Array.isArray(preview) && preview.length) {
    previewBlock.style.display = '';
    previewList.innerHTML = '';
    preview.slice(0, 100).forEach(it => {
      const li = document.createElement('li');
      const ts = Number(it.timestamp)||0;
      const d = new Date(ts*1000);
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth()+1).padStart(2,'0');
      const dd = String(d.getUTCDate()).padStart(2,'0');
      const dayStr = `${y}-${m}-${dd}`;
      // Build best-effort link to user's library for that day
      li.textContent = `${it.artist} — ${it.title}${it.album ? ' ['+it.album+']' : ''}`;
      // Append helper links
      const links = document.createElement('div');
      links.style.fontSize = '.9em';
      links.style.color = '#555';
      (async ()=>{
        const lfmSession = await getSession();
        const user = lfmSession?.name;
        if (user) {
          const libUrl = `https://www.last.fm/user/${encodeURIComponent(user)}/library?from=${dayStr}&to=${dayStr}`;
          const a = document.createElement('a');
          a.href = libUrl;
          a.textContent = 'Open library day';
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          links.appendChild(document.createTextNode(' — '));
          links.appendChild(a);
        }
        // Track page link (may help quick context)
        const artistSlug = (it.artist||'').replace(/[\s/]+/g,' ').trim().replace(/\s+/g,'+');
        const titleSlug = (it.title||'').replace(/[\s/]+/g,' ').trim().replace(/\s+/g,'+');
        if (artistSlug && titleSlug) {
          const trackUrl = `https://www.last.fm/search/tracks?q=${encodeURIComponent(`${it.artist} ${it.title}`)}`;
          const a2 = document.createElement('a');
          a2.href = trackUrl;
          a2.textContent = 'Search track';
          a2.target = '_blank';
          a2.rel = 'noopener noreferrer';
          links.appendChild(document.createTextNode(' · '));
          links.appendChild(a2);
        }
      })();
      // Add status label
      const status = document.createElement('div');
      status.style.fontSize = '.85em';
      status.style.color = '#b33';
      if (it._upgradeCandidate) status.textContent = 'Upgrade candidate (existing scrobble lacks album)';
      li.appendChild(status);
      li.appendChild(links);
      previewList.appendChild(li);
    });
  } else {
    previewBlock.style.display = 'none';
    previewList.innerHTML = '';
  }
  scanBtn.disabled = false;
  cancelBtn.disabled = true;
  scanning = false;
  if (progressWrap) progressWrap.style.display = 'none';
  progressStartTs = 0; etaWindow = [];
};

cancelBtn.onclick = async () => {
  if (!scanning || !currentTabId) return;
  chrome.tabs.sendMessage(currentTabId, { type: 'CANCEL_SCAN' });
  resultEl.textContent = 'Scan cancelled.';
  scanBtn.disabled = false;
  cancelBtn.disabled = true;
  scanning = false;
  if (progressWrap) progressWrap.style.display = 'none';
  progressStartTs = 0; etaWindow = [];
};

// --- storage helpers ---
const getSync = (keys) => new Promise(res => chrome.storage.sync.get(keys, res));
const setSync = (obj)  => new Promise(res => chrome.storage.sync.set(obj, res));
const getLocal = (keys) => new Promise(res => chrome.storage.local.get(keys, res));

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function getDebugFlag() {
  const { debugLogging = false } = await getSync(['debugLogging']);
  return !!debugLogging;
}

async function getSession() {
  const local = await getLocal(['lfmSession']);
  if (local?.lfmSession) return local.lfmSession;
  const sync = await getSync(['lfmSession']);
  return sync?.lfmSession || null;
}

function recencyMinutes(value, unit){
  value = Number(value)||0;
  switch(unit){
    case 'hours': return value * 60;
    case 'days': return value * 1440;
    case 'weeks': return value * 10080;
    case 'months': return value * 43200;
    default: return value;
  }
}

// Load existing rules into popup controls and show scan boundary status
async function loadRules(){
  // Defensive: clear any legacy localStorage keys for recencyStart/End
  try {
    localStorage.removeItem('recencyStartEpochSec');
    localStorage.removeItem('recencyEndEpochSec');
  } catch (e) {}
  const {
    dryRun = true,
    dedupeMinutes = 10,
    recencyWindowMinutes = 14*1440,
    recencyValue: storedRecencyValue,
    recencyUnit: storedRecencyUnit,
    recencyStartEpochSec,
    recencyEndEpochSec,
    allowUpgradeMissingAlbum = false,
    aggressiveAlbumLookup = false,
    lastBoundaryEpochSec = 0,
    lastPushedEpochSec = 0
  } = await getSync(['dryRun','dedupeMinutes','recencyWindowMinutes','recencyValue','recencyUnit','recencyStartEpochSec','recencyEndEpochSec','allowUpgradeMissingAlbum','aggressiveAlbumLookup','lastBoundaryEpochSec','lastPushedEpochSec']);
  let recencyValue = storedRecencyValue;
  let recencyUnit = storedRecencyUnit;
  if ((recencyValue == null || recencyUnit == null) && recencyWindowMinutes) {
    if (recencyWindowMinutes % 1440 === 0) { recencyUnit = 'days'; recencyValue = recencyWindowMinutes / 1440; }
    else if (recencyWindowMinutes % 60 === 0) { recencyUnit = 'hours'; recencyValue = recencyWindowMinutes / 60; }
    else { recencyUnit = 'hours'; recencyValue = Math.round(recencyWindowMinutes / 60); }
  }
  if (recencyValue == null) recencyValue = 14;
  if (!recencyUnit) recencyUnit = 'days';
  els.dryRun.checked = !!dryRun;
  els.dedupeMinutes.value = clampNumber(dedupeMinutes, 0, 1440, 10);
  els.recencyValue.value = recencyValue;
  els.recencyUnit.value = recencyUnit;
  els.allowUpgradeMissingAlbum.checked = !!allowUpgradeMissingAlbum;
  els.aggressiveAlbumLookup.checked = !!aggressiveAlbumLookup;
  // Load start/end if present
  // Only populate the fields if the values are valid and not undefined/null/empty
  // Only populate the fields if the values are valid, finite, and positive, and not a string 'undefined' or null
  if (recencyStartEpochSec !== undefined && recencyStartEpochSec !== null && recencyStartEpochSec !== 'undefined' && Number.isFinite(recencyStartEpochSec) && recencyStartEpochSec > 0) {
    const d = new Date(recencyStartEpochSec * 1000);
    els.recencyStart.value = new Date(d - d.getTimezoneOffset()*60000).toISOString().slice(0,16);
  } else {
    els.recencyStart.value = '';
  }
  if (recencyEndEpochSec !== undefined && recencyEndEpochSec !== null && recencyEndEpochSec !== 'undefined' && Number.isFinite(recencyEndEpochSec) && recencyEndEpochSec > 0) {
    const d = new Date(recencyEndEpochSec * 1000);
    els.recencyEnd.value = new Date(d - d.getTimezoneOffset()*60000).toISOString().slice(0,16);
  } else {
    els.recencyEnd.value = '';
  }
  // Show scan boundary status if using most recent pushed run
  const statusDiv = document.getElementById('scanBoundaryStatus');
  if (statusDiv) {
    // Only show if no explicit start/end is set (fields are empty)
    const startEmpty = !els.recencyStart.value;
    const endEmpty = !els.recencyEnd.value;
    if (startEmpty && endEmpty && lastPushedEpochSec) {
      const dt = new Date(lastPushedEpochSec * 1000);
      const local = dt.toLocaleString();
      statusDiv.textContent = `Scanning since last successful push: ${local}`;
      statusDiv.style.display = '';
    } else {
      statusDiv.textContent = '';
      statusDiv.style.display = 'none';
    }
  }
}

// Save rules from popup
els.saveRules?.addEventListener('click', async () => {
  const rv = clampNumber(els.recencyValue?.value || 0, 0, 365, 14);
  const ru = els.recencyUnit?.value || 'days';
  const minutes = clampNumber(recencyMinutes(rv, ru), 0, 365 * 24 * 60, recencyMinutes(14, 'days'));
  // Only save start/end if the fields are non-empty and valid, otherwise REMOVE them from storage
  let recencyStartEpochSec = (() => {
    const v = els.recencyStart?.value;
    if (!v || v.trim() === '') return undefined;
    const dt = new Date(v);
    if (isNaN(dt.getTime())) return undefined;
    return Math.floor(dt.getTime()/1000);
  })();
  let recencyEndEpochSec = (() => {
    const v = els.recencyEnd?.value;
    if (!v || v.trim() === '') return undefined;
    const dt = new Date(v);
    if (isNaN(dt.getTime())) return undefined;
    return Math.floor(dt.getTime()/1000);
  })();
  if (recencyStartEpochSec && recencyEndEpochSec && recencyEndEpochSec < recencyStartEpochSec) {
    const tmp = recencyStartEpochSec;
    recencyStartEpochSec = recencyEndEpochSec;
    recencyEndEpochSec = tmp;
  }
  const saveObj = {
    dryRun:        !!els.dryRun?.checked,
    dedupeMinutes: clampNumber(els.dedupeMinutes?.value || 10, 0, 1440, 10),
    recencyWindowMinutes: minutes,
    recencyValue: rv,
    recencyUnit: ru,
    allowUpgradeMissingAlbum: !!els.allowUpgradeMissingAlbum?.checked,
    aggressiveAlbumLookup: !!els.aggressiveAlbumLookup?.checked,
  };
  // Remove start/end from storage if not set, to avoid stale values
  if (recencyStartEpochSec !== undefined) saveObj.recencyStartEpochSec = recencyStartEpochSec;
  else chrome.storage.sync.remove('recencyStartEpochSec');
  if (recencyEndEpochSec !== undefined) saveObj.recencyEndEpochSec = recencyEndEpochSec;
  else chrome.storage.sync.remove('recencyEndEpochSec');
  await setSync(saveObj);
  if (els.rulesSaved) {
    els.rulesSaved.textContent = 'Saved ✓';
    setTimeout(() => (els.rulesSaved.textContent = ''), 1200);
  }
});

// Push the preview results
pushPreviewBtn?.addEventListener('click', async () => {
  pushPreviewBtn.disabled = true;
  resultEl.textContent = 'Pushing preview results...';
  const res = await chrome.runtime.sendMessage({ type: 'PUSH_PREVIEW' });
  resultEl.textContent = res?.msg || 'Done';
  pushPreviewBtn.disabled = false;
  // Hide preview after push
  previewBlock.style.display = 'none';
  previewList.innerHTML = '';
});

// Open preview in a new tab
openPreviewTabBtn?.addEventListener('click', async () => {
  const url = chrome.runtime.getURL('preview.html');
  chrome.tabs.create({ url });
});

// Recover last scraped items into a fresh preview
recoverBtn?.addEventListener('click', async () => {
  recoverBtn.disabled = true;
  resultEl.textContent = 'Recovering last scrape…';
  try {
    const debugLogging = await getDebugFlag();
    const res = await chrome.runtime.sendMessage({ type: 'SCROBBLE_LAST_SCRAPE', debug: debugLogging, forceDryRun: !!els.dryRun?.checked });
    resultEl.textContent = res?.msg || 'Recovered.';
    const preview = res?.preview || [];
    if (Array.isArray(preview) && preview.length) {
      previewBlock.style.display = '';
      previewList.innerHTML = '';
      preview.slice(0, 100).forEach(it => {
        const li = document.createElement('li');
        const ts = Number(it.timestamp)||0;
        const d = new Date(ts*1000);
        const y = d.getUTCFullYear();
        const m = String(d.getUTCMonth()+1).padStart(2,'0');
        const dd = String(d.getUTCDate()).padStart(2,'0');
        const dayStr = `${y}-${m}-${dd}`;
        li.textContent = `${it.artist} — ${it.title}${it.album ? ' ['+it.album+']' : ''}`;
        const links = document.createElement('div');
        links.style.fontSize = '.9em';
        links.style.color = '#555';
        (async ()=>{
          const lfmSession = await getSession();
          const user = lfmSession?.name;
          if (user) {
            const libUrl = `https://www.last.fm/user/${encodeURIComponent(user)}/library?from=${dayStr}&to=${dayStr}`;
            const a = document.createElement('a');
            a.href = libUrl; a.textContent = 'Open library day'; a.target = '_blank'; a.rel = 'noopener noreferrer';
            links.appendChild(document.createTextNode(' — ')); links.appendChild(a);
          }
          const trackUrl = `https://www.last.fm/search/tracks?q=${encodeURIComponent(`${it.artist} ${it.title}`)}`;
          const a2 = document.createElement('a'); a2.href = trackUrl; a2.textContent = 'Search track'; a2.target = '_blank'; a2.rel = 'noopener noreferrer';
          links.appendChild(document.createTextNode(' · ')); links.appendChild(a2);
        })();
        const status = document.createElement('div'); status.style.fontSize = '.85em'; status.style.color = '#b33';
        if (it._upgradeCandidate) status.textContent = 'Upgrade candidate (existing scrobble lacks album)';
        li.appendChild(status);
        li.appendChild(links);
        previewList.appendChild(li);
      });
    }
  } catch (e) {
    resultEl.textContent = 'Recovery failed.';
  } finally {
    recoverBtn.disabled = false;
  }
});

// init
loadRules();

// Listen for progress ticks from the content script
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'SCRAPE_PROGRESS') return;
  if (!progressBar || !progressText) return;
  if (msg.phase === 'scroll') {
    // Unknown total; show indeterminate progress with textual counts
    progressBar.removeAttribute('max'); // indeterminate
    progressBar.value = 0;
    const sIdx = Number(msg.scrollIndex||0) + 1;
    progressText.textContent = `Loading cards… (scroll #${sIdx}, loaded: ${msg.cardsLoaded||0})`;
  } else if (msg.phase === 'parse-start') {
    const total = Number(msg.totalCards||0) || 100;
    progressBar.max = total;
    progressBar.value = 0;
    progressText.textContent = `Parsing cards… 0/${total}`;
    progressStartTs = Date.now();
    etaWindow = [];
  } else if (msg.phase === 'parse') {
    const total = Number(msg.totalCards||0) || progressBar.max || 100;
    const processed = Number(msg.processed||0);
    progressBar.max = total;
    progressBar.value = Math.min(processed, total);
    // Push sample for ETA (processed per time)
    const now = Date.now();
    etaWindow.push({ t: now, n: processed });
    // Keep last ~8 samples (~160 cards at 20-per-sample)
    if (etaWindow.length > 8) etaWindow.shift();
    let etaStr = '';
    if (etaWindow.length >= 2) {
      const first = etaWindow[0];
      const last = etaWindow[etaWindow.length-1];
      const dn = Math.max(1, last.n - first.n);
      const dt = Math.max(1, (last.t - first.t) / 1000);
      const rate = dn / dt; // cards/sec
      const remaining = Math.max(0, total - processed);
      const secLeft = rate > 0 ? Math.round(remaining / rate) : 0;
      const m = Math.floor(secLeft / 60);
      const s = secLeft % 60;
      etaStr = ` • ETA ${m}m ${String(s).padStart(2,'0')}s`;
    }
    progressText.textContent = `Parsing cards… ${processed}/${total}${etaStr}`;
  } else if (msg.phase === 'done') {
    progressBar.max = 100; progressBar.value = 100;
    const total = progressBar.max;
    const doneAt = Date.now();
    let elapsedStr = '';
    if (progressStartTs) {
      const secs = Math.round((doneAt - progressStartTs)/1000);
      const m = Math.floor(secs/60);
      const s = secs % 60;
      elapsedStr = ` • ${m}m ${String(s).padStart(2,'0')}s`;
    }
    progressText.textContent = `Parsed ${msg.itemsCount||0} item(s).${elapsedStr}`;
  } else if (msg.phase === 'cancelled') {
    progressText.textContent = 'Cancelled.';
  }
});
