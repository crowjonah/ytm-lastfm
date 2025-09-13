// --- DOM ----
// Credentials
const apiKeyEl     = document.getElementById('apiKey');
const apiSecretEl  = document.getElementById('apiSecret');
const statusEl     = document.getElementById('status');
const saveCredsBtn = document.getElementById('save');
const connectBtn   = document.getElementById('connect');

// Rules / filters (add these inputs to options.html if you don't have them yet)
const els = {
  dryRun:        document.getElementById('dryRun'),
  includeRegex:  document.getElementById('includeRegex'),
  excludeRegex:  document.getElementById('excludeRegex'),
  dedupeMinutes: document.getElementById('dedupeMinutes'),
  recentLimit:   document.getElementById('recentLimit'),
  saveRules:     document.getElementById('saveRules'),
  rulesSaved:    document.getElementById('rulesSaved'),
};

// --- tiny helpers to use storage with promises (works in all MV3 builds) ---
const getSync = (keys) => new Promise(res => chrome.storage.sync.get(keys, res));
const setSync = (obj)  => new Promise(res => chrome.storage.sync.set(obj, res));

// --- load UI from storage on open ---
async function loadAll() {
  const {
    apiKey = '', apiSecret = '', lfmSession,
    dryRun = true,
    includeRegex = '',
    excludeRegex = 'chrome|web|mac|windows|linux',
    dedupeMinutes = 10,
    recentLimit = 200,
  } = await getSync([
    'apiKey','apiSecret','lfmSession',
    'dryRun','includeRegex','excludeRegex','dedupeMinutes','recentLimit'
  ]);

  // creds
  apiKeyEl.value = apiKey;
  apiSecretEl.value = apiSecret;
  statusEl.textContent = lfmSession?.name ? `Connected as ${lfmSession.name}` : '';

  // rules
  if (els.dryRun)        els.dryRun.checked = !!dryRun;
  if (els.includeRegex)  els.includeRegex.value = includeRegex;
  if (els.excludeRegex)  els.excludeRegex.value = excludeRegex;
  if (els.dedupeMinutes) els.dedupeMinutes.value = dedupeMinutes;
  if (els.recentLimit)   els.recentLimit.value = recentLimit;
}

// --- save credentials ---
saveCredsBtn?.addEventListener('click', async () => {
  await setSync({
    apiKey: apiKeyEl.value.trim(),
    apiSecret: apiSecretEl.value.trim(),
  });
  statusEl.textContent = 'Saved.';
});

// --- save rules ---
els.saveRules?.addEventListener('click', async () => {
  await setSync({
    dryRun:        !!els.dryRun?.checked,
    includeRegex:  (els.includeRegex?.value || '').trim(),
    excludeRegex:  (els.excludeRegex?.value || '').trim(),
    dedupeMinutes: Number(els.dedupeMinutes?.value || 10),
    recentLimit:   Number(els.recentLimit?.value || 200),
  });
  if (els.rulesSaved) {
    els.rulesSaved.textContent = 'Saved ✓';
    setTimeout(() => (els.rulesSaved.textContent = ''), 1200);
  }
});

// --- Last.fm connect flow ---
connectBtn?.addEventListener('click', async () => {
  const { apiKey, apiSecret } = await getSync(['apiKey','apiSecret']);
  if (!apiKey || !apiSecret) return alert('Save API key/secret first.');

  // 1) get token
  const tokenRes = await fetch(
    `https://ws.audioscrobbler.com/2.0/?method=auth.gettoken&api_key=${apiKey}&format=json`
  );
  const token = (await tokenRes.json()).token;
  if (!token) return alert('Could not get token');

  // 2) user approves in a new tab
  chrome.tabs.create({ url: `https://www.last.fm/api/auth/?api_key=${apiKey}&token=${token}` });

  // 3) poll for session
  const sig = makeSig({ method:'auth.getSession', api_key: apiKey, token }, apiSecret);

  const poll = async () => {
    const url = `https://ws.audioscrobbler.com/2.0/?method=auth.getSession&api_key=${apiKey}&token=${token}&api_sig=${sig}&format=json`;
    const r = await fetch(url);
    const j = await r.json();
    if (j.session?.key) {
      await setSync({ lfmSession: j.session });
      statusEl.textContent = `Connected as ${j.session.name}`;
      alert('Last.fm connected!');
    } else {
      setTimeout(poll, 2000);
    }
  };
  poll();
});

// --- Last.fm api_sig helper (MD5 over sorted params + secret) ---
function makeSig(params, secret) {
  const s = Object.keys(params).sort().map(k => k + params[k]).join('') + secret;
  return md5(s);
}

// Minimal MD5 via CryptoJS (add script to options.html)
function md5(s){ return CryptoJS.MD5(s).toString(); }

// init
loadAll();
