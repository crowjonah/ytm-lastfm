
const scanBtn = document.getElementById('scan');
const cancelBtn = document.getElementById('cancel');
const resultEl = document.getElementById('result');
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
  });

  resultEl.textContent = res?.msg || `Processed ${count} item(s).`;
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
