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
  dedupeMinutes: document.getElementById('dedupeMinutes'),
  saveRules:     document.getElementById('saveRules'),
  rulesSaved:    document.getElementById('rulesSaved'),
  maxScrolls:    document.getElementById('maxScrolls'),
  scrollDelay:   document.getElementById('scrollDelay'),
  recencyValue:  document.getElementById('recencyValue'),
  recencyUnit:   document.getElementById('recencyUnit'),
};

// --- tiny helpers to use storage with promises (works in all MV3 builds) ---
const getSync = (keys) => new Promise(res => chrome.storage.sync.get(keys, res));
const setSync = (obj)  => new Promise(res => chrome.storage.sync.set(obj, res));

function recencyMinutes(value, unit){
  value = Number(value)||0;
  switch(unit){
    case 'hours': return value * 60;
    case 'days': return value * 1440; // 24*60
    case 'weeks': return value * 10080; // 7*24*60
    case 'months': return value * 43200; // 30*24*60 approx
    default: return value; // treat as minutes already
  }
}

// --- load UI from storage on open ---
async function loadAll() {
  const {
    apiKey = '', apiSecret = '', lfmSession,
    dryRun = true,
    dedupeMinutes = 10,
    maxScrolls = 30,
    scrollDelay = 1200,
    recencyWindowMinutes = 14*1440, // legacy / fallback total minutes
    recencyValue: storedRecencyValue,
    recencyUnit: storedRecencyUnit
  } = await getSync([
    'apiKey','apiSecret','lfmSession',
    'dryRun','dedupeMinutes','maxScrolls','scrollDelay','recencyWindowMinutes','recencyValue','recencyUnit'
  ]);

  // Derive display value/unit. If new granular fields missing (first upgrade), infer from minutes.
  let recencyValue = storedRecencyValue;
  let recencyUnit = storedRecencyUnit;
  if ((recencyValue == null || recencyUnit == null) && recencyWindowMinutes) {
    // Prefer days if >= 1 day, else hours.
    if (recencyWindowMinutes % 1440 === 0) {
      recencyUnit = 'days';
      recencyValue = recencyWindowMinutes / 1440;
    } else if (recencyWindowMinutes % 60 === 0) {
      recencyUnit = 'hours';
      recencyValue = recencyWindowMinutes / 60;
    } else {
      recencyUnit = 'hours';
      recencyValue = Math.round(recencyWindowMinutes / 60);
    }
  }
  if (recencyValue == null) recencyValue = 14;
  if (!recencyUnit) recencyUnit = 'days';

  // creds
  apiKeyEl.value = apiKey;
  apiSecretEl.value = apiSecret;
  statusEl.textContent = lfmSession?.name ? `Connected as ${lfmSession.name}` : '';

  // rules
  if (els.dryRun)        els.dryRun.checked = !!dryRun;
  if (els.dedupeMinutes) els.dedupeMinutes.value = dedupeMinutes;
  if (els.maxScrolls)   els.maxScrolls.value = maxScrolls;
  if (els.scrollDelay)  els.scrollDelay.value = scrollDelay;
  if (els.recencyValue) els.recencyValue.value = recencyValue;
  if (els.recencyUnit)  els.recencyUnit.value = recencyUnit;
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
  const rv = Number(els.recencyValue?.value || 0);
  const ru = els.recencyUnit?.value || 'days';
  const minutes = recencyMinutes(rv, ru);
  await setSync({
    dryRun:        !!els.dryRun?.checked,
    dedupeMinutes: Number(els.dedupeMinutes?.value || 10),
    maxScrolls:   Number(els.maxScrolls?.value || 30),
    scrollDelay:  Number(els.scrollDelay?.value || 1200),
    recencyWindowMinutes: minutes,
    recencyValue: rv,
    recencyUnit: ru,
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
