// Fetch recent scrobbles from Last.fm
async function fetchRecentScrobbles(limit = 200) {
  const { apiKey, lfmSession } = await getCreds();
  const url = `https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=${lfmSession.name}&api_key=${apiKey}&format=json&limit=${limit}`;
  const res = await fetch(url);
  const j = await res.json();
  if (!j.recenttracks?.track) return [];
  return j.recenttracks.track.map(t => ({
    artist: t.artist['#text'],
    title: t.name,
    timestamp: t.date ? Number(t.date.uts) : 0
  }));
}

// Deduplicate new items against recent scrobbles
function dedupeItems(newItems, recent, dedupeMinutes = 10) {
  const windowSec = dedupeMinutes * 60;
  return newItems.filter(item => {
    return !recent.some(r =>
      r.artist.toLowerCase() === item.artist.toLowerCase() &&
      r.title.toLowerCase() === item.title.toLowerCase() &&
      Math.abs(r.timestamp - item.timestamp) <= windowSec
    );
  });
}
// Utility: MD5 sig for Last.fm
function md5(s){return CryptoJS.MD5(s).toString()}

async function getCreds() {
  const st = await chrome.storage.sync.get(['apiKey','apiSecret','lfmSession']);
  if (!st.apiKey || !st.apiSecret || !st.lfmSession?.key) throw new Error('Not connected to Last.fm.');
  return st;
}

function sign(params, secret) {
  const s = Object.keys(params).sort().map(k => k + params[k]).join('') + secret;
  return md5(s);
}

async function scrobbleBatch(batch) {
  const { apiKey, apiSecret, lfmSession } = await getCreds();
  // Build track[N], artist[N], timestamp[N]
  const params = {
    method: 'track.scrobble',
    api_key: apiKey,
    sk: lfmSession.key,
    format: 'json'
  };
  batch.forEach((item, i) => {
    params[`track[${i}]`] = item.title;
    params[`artist[${i}]`] = item.artist;
    params[`timestamp[${i}]`] = item.timestamp.toString();
  });
  params.api_sig = sign(params, apiSecret);

  const form = new URLSearchParams(params);
  const res = await fetch('https://ws.audioscrobbler.com/2.0/', {
    method: 'POST',
    headers: {'Content-Type':'application/x-www-form-urlencoded'},
    body: form
  });
  const j = await res.json();
  if (!res.ok || j.error) throw new Error(j.message || 'Scrobble failed');
  return j;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === 'SCROBBLE_BATCH') {
      const items = msg.items || [];
      if (!items.length) return sendResponse({ ok:true, msg:'No items.' });

      // Get dedupe settings from storage
      const { dedupeMinutes = 10, recentLimit = 200 } = await chrome.storage.sync.get(['dedupeMinutes','recentLimit']);
      // Fetch recent scrobbles
      let recent = [];
      try {
        recent = await fetchRecentScrobbles(recentLimit);
				console.log('[Scrobble] fetched recent:', recent);
      } catch (e) {
        console.warn('Failed to fetch recent scrobbles:', e);
      }
      // Deduplicate
      const toScrobble = dedupeItems(items, recent, dedupeMinutes);
      if (!toScrobble.length) return sendResponse({ ok:true, msg:'All items are duplicates.' });
			console.log(`[Scrobble] ${items.length} items, ${toScrobble.length} after dedupe`, toScrobble);

      // chunk into ≤50
      const chunks = [];
      for (let i=0; i<toScrobble.length; i+=50) chunks.push(toScrobble.slice(i,i+50));

      let ok = 0, err = 0;
      for (const c of chunks) {
        try { await scrobbleBatch(c); ok += c.length; }
        catch(e){ console.warn(e); err += c.length; await new Promise(r=>setTimeout(r,1200)); }
      }
      sendResponse({ ok:true, msg:`Scrobbled ${ok} items${err?`, ${err} failed`:''}.` });
    }
  })().catch(e => sendResponse({ ok:false, msg: e.message }));
  return true; // async
});
