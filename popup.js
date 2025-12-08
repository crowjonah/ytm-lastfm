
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
};
const previewBlock = document.getElementById('previewBlock');
const previewList = document.getElementById('previewList');
const pushPreviewBtn = document.getElementById('pushPreview');
let scanning = false;
let currentTabId = null;

scanBtn.onclick = async () => {
  if (scanning) return;
  scanBtn.disabled = true;
  cancelBtn.disabled = false;
  resultEl.textContent = 'Scanning...';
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
  try {
    scraped = await chrome.tabs.sendMessage(tab.id, {
      type: 'SCRAPE',
      debug: true,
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
    debug: true,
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
      li.textContent = `${it.artist} — ${it.title}${it.album ? ' ['+it.album+']' : ''}`;
      previewList.appendChild(li);
    });
  } else {
    previewBlock.style.display = 'none';
    previewList.innerHTML = '';
  }
  scanBtn.disabled = false;
  cancelBtn.disabled = true;
  scanning = false;
};

cancelBtn.onclick = async () => {
  if (!scanning || !currentTabId) return;
  chrome.tabs.sendMessage(currentTabId, { type: 'CANCEL_SCAN' });
  resultEl.textContent = 'Scan cancelled.';
  scanBtn.disabled = false;
  cancelBtn.disabled = true;
  scanning = false;
};

// --- storage helpers ---
const getSync = (keys) => new Promise(res => chrome.storage.sync.get(keys, res));
const setSync = (obj)  => new Promise(res => chrome.storage.sync.set(obj, res));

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

// Load existing rules into popup controls
async function loadRules(){
  const {
    dryRun = true,
    dedupeMinutes = 10,
    recencyWindowMinutes = 14*1440,
    recencyValue: storedRecencyValue,
    recencyUnit: storedRecencyUnit,
    recencyStartEpochSec,
    recencyEndEpochSec
  } = await getSync(['dryRun','dedupeMinutes','recencyWindowMinutes','recencyValue','recencyUnit','recencyStartEpochSec','recencyEndEpochSec']);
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
  els.dedupeMinutes.value = dedupeMinutes;
  els.recencyValue.value = recencyValue;
  els.recencyUnit.value = recencyUnit;
  // Load start/end if present
  if (recencyStartEpochSec) {
    const d = new Date(recencyStartEpochSec * 1000);
    els.recencyStart.value = new Date(d - d.getTimezoneOffset()*60000).toISOString().slice(0,16);
  }
  if (recencyEndEpochSec) {
    const d = new Date(recencyEndEpochSec * 1000);
    els.recencyEnd.value = new Date(d - d.getTimezoneOffset()*60000).toISOString().slice(0,16);
  }
}

// Save rules from popup
els.saveRules?.addEventListener('click', async () => {
  const rv = Number(els.recencyValue?.value || 0);
  const ru = els.recencyUnit?.value || 'days';
  const minutes = recencyMinutes(rv, ru);
  await setSync({
    dryRun:        !!els.dryRun?.checked,
    dedupeMinutes: Number(els.dedupeMinutes?.value || 10),
    recencyWindowMinutes: minutes,
    recencyValue: rv,
    recencyUnit: ru,
    recencyStartEpochSec: (function(){
      const v = els.recencyStart?.value;
      if (!v) return undefined;
      const dt = new Date(v);
      return Math.floor(dt.getTime()/1000);
    })(),
    recencyEndEpochSec: (function(){
      const v = els.recencyEnd?.value;
      if (!v) return undefined;
      const dt = new Date(v);
      return Math.floor(dt.getTime()/1000);
    })(),
  });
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

// init
loadRules();
