document.getElementById('scan').onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab || !/^https:\/\/myactivity\.google\.com/.test(tab.url || '')) {
    alert('Open Google My Activity filtered to “YouTube Music” first.');
    return;
  }

  const onlyVisible = document.getElementById('onlyVisible').checked;

  let scraped;
  try {
    // ensureFilter makes the content script set the search box to “YouTube Music”
    scraped = await chrome.tabs.sendMessage(tab.id, {
      type: 'SCRAPE',
      onlyVisible,
      debug: true,
      ensureFilter: true,
    });
  } catch (e) {
    // Happens if the page wasn’t reloaded after installing/reloading the extension
    alert('Could not communicate with the page. Try reloading the My Activity tab, then run again.');
    return;
  }

  // Support both shapes: either an array, or {itemsCount, items}
  const items = scraped?.items ?? (Array.isArray(scraped) ? scraped : []);
  const count = scraped?.itemsCount ?? items.length ?? 0;

  if (!count) {
    alert('No items found on this page. Check the tab’s DevTools console for debug output.');
    return;
  }

  const res = await chrome.runtime.sendMessage({
    type: 'SCROBBLE_BATCH',
    items,
    debug: true,
  });

  document.getElementById('result').textContent =
    res?.msg || `Processed ${count} item(s).`;
};
