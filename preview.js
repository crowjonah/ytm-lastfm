(function(){
  const list = document.getElementById('previewList');
  const pushBtn = document.getElementById('pushPreview');
  const statusEl = document.getElementById('status');
  const onlyWithAlbumEl = document.getElementById('onlyWithAlbum');
  const showMissingOnlyEl = document.getElementById('showMissingOnly');
  let items = [];

  function fmtDay(ts){
    const d = new Date((Number(ts)||0)*1000);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth()+1).padStart(2,'0');
    const dd = String(d.getUTCDate()).padStart(2,'0');
    return `${y}-${m}-${dd}`;
  }

  function createLinks(it){
    const wrap = document.createElement('div');
    wrap.className = 'note';
    (async ()=>{
      const local = await new Promise(res => chrome.storage.local.get(['lfmSession'], res));
      const sync = await new Promise(res => chrome.storage.sync.get(['lfmSession'], res));
      const user = (local?.lfmSession || sync?.lfmSession || null)?.name;
      const dayStr = fmtDay(it.timestamp);
      if (user) {
        const libUrl = `https://www.last.fm/user/${encodeURIComponent(user)}/library?from=${dayStr}&to=${dayStr}`;
        const a = document.createElement('a');
        a.href = libUrl; a.textContent = 'Open library day'; a.target = '_blank'; a.rel = 'noopener noreferrer';
        wrap.appendChild(document.createTextNode(' — '));
        wrap.appendChild(a);
      }
      const trackUrl = `https://www.last.fm/search/tracks?q=${encodeURIComponent(`${it.artist} ${it.title}`)}`;
      const a2 = document.createElement('a');
      a2.href = trackUrl; a2.textContent = 'Search track'; a2.target = '_blank'; a2.rel = 'noopener noreferrer';
      wrap.appendChild(document.createTextNode(' · '));
      wrap.appendChild(a2);
    })();
    return wrap;
  }

  function ensureDefaults(){
    items.forEach(it => {
      if (it._include == null) it._include = !!it.album; // default include when album exists
      if (!it.albumArtist) it.albumArtist = it.artist; // default albumArtist to main artist
    });
  }

  function makeItemRow(it, idx){
    const li = document.createElement('li');
    const head = document.createElement('div');
    head.textContent = `${it.artist} — ${it.title}`;
    li.appendChild(head);
    if (it._upgradeCandidate) {
      const status = document.createElement('div');
      status.className = 'note';
      status.style.color = '#b33';
      status.textContent = 'Upgrade candidate (existing scrobble lacks album)';
      li.appendChild(status);
    }
    const controls = document.createElement('div');
    controls.className = 'note';
    // Include checkbox
    const includeLbl = document.createElement('label');
    const includeCb = document.createElement('input');
    includeCb.type = 'checkbox';
    includeCb.checked = !!it._include;
    includeCb.addEventListener('change', async () => {
      it._include = includeCb.checked;
      await saveBatch();
      updateStatus();
    });
    includeLbl.appendChild(includeCb);
    includeLbl.appendChild(document.createTextNode(' Include'));
    controls.appendChild(includeLbl);
    // Album input
    const albumLbl = document.createElement('label');
    albumLbl.style.marginLeft = '1rem';
    albumLbl.textContent = ' Album: ';
    const albumInput = document.createElement('input');
    albumInput.type = 'text';
    albumInput.size = 28;
    albumInput.value = it.album || '';
    albumInput.placeholder = 'Enter album title';
    albumInput.addEventListener('input', async () => {
      it.album = albumInput.value.trim() || undefined;
      if (it.album && !it.albumArtist) it.albumArtist = it.artist;
      // If user provided album, auto-include
      if (it.album && !it._include) { it._include = true; includeCb.checked = true; }
      await saveBatch();
      updateStatus();
    });
    albumLbl.appendChild(albumInput);
    controls.appendChild(albumLbl);
    // Album artist input
    const aaLbl = document.createElement('label');
    aaLbl.style.marginLeft = '1rem';
    aaLbl.textContent = ' Album artist: ';
    const aaInput = document.createElement('input');
    aaInput.type = 'text';
    aaInput.size = 24;
    aaInput.value = it.albumArtist || it.artist || '';
    aaInput.placeholder = 'Defaults to main artist';
    aaInput.addEventListener('input', async () => {
      it.albumArtist = aaInput.value.trim() || it.artist;
      await saveBatch();
    });
    aaLbl.appendChild(aaInput);
    controls.appendChild(aaLbl);
    li.appendChild(controls);
    li.appendChild(createLinks(it));
    return li;
  }

  function updateStatus(){
    const total = items.length;
    const included = items.filter(i => i._include).length;
    const withAlbum = items.filter(i => i.album).length;
    statusEl.textContent = `Items: ${total} • Included: ${included} • With album: ${withAlbum}`;
  }

  async function saveBatch(){
    await new Promise(res => chrome.storage.local.set({ lastPreviewBatch: { items, createdAt: Date.now() } }, res));
  }

  async function loadBatch(){
    const { lastPreviewBatch } = await new Promise(res => chrome.storage.local.get(['lastPreviewBatch'], res));
    items = Array.isArray(lastPreviewBatch?.items) ? lastPreviewBatch.items : [];
    ensureDefaults();
  }

  async function render(){
    await loadBatch();
    list.innerHTML = '';
    if (!items.length) { statusEl.textContent = 'No preview available. Run a dry scan first.'; return; }
    const showMissingOnly = !!showMissingOnlyEl?.checked;
    const filtered = showMissingOnly ? items.filter(i => !i.album) : items;
    filtered.slice(0, 1000).forEach((it, idx) => {
      list.appendChild(makeItemRow(it, idx));
    });
    updateStatus();
  }

  pushBtn.addEventListener('click', async () => {
    pushBtn.disabled = true;
    statusEl.textContent = 'Preparing items...';
    await loadBatch();
    const onlyWithAlbum = !!onlyWithAlbumEl?.checked;
    const toSend = items.filter(i => i._include && (!onlyWithAlbum || !!i.album));
    if (!toSend.length) {
      statusEl.textContent = 'Nothing to push (check Include or add album).';
      pushBtn.disabled = false;
      return;
    }
    await new Promise(res => chrome.storage.local.set({ lastPreviewBatch: { items: toSend, createdAt: Date.now() } }, res));
    statusEl.textContent = `Pushing ${toSend.length} item(s)...`;
    const res = await chrome.runtime.sendMessage({ type: 'PUSH_PREVIEW' });
    statusEl.textContent = res?.msg || 'Done';
    pushBtn.disabled = false;
    await render();
  });

  onlyWithAlbumEl?.addEventListener('change', () => updateStatus());
  showMissingOnlyEl?.addEventListener('change', () => { render(); });

  render();
})();
