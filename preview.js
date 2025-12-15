(function(){
  const list = document.getElementById('previewList');
  const pushBtn = document.getElementById('pushPreview');
  const statusEl = document.getElementById('status');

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
      const { lfmSession } = await new Promise(res => chrome.storage.sync.get(['lfmSession'], res));
      const user = lfmSession?.name;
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

  async function render(){
    const { lastPreviewBatch } = await new Promise(res => chrome.storage.local.get(['lastPreviewBatch'], res));
    const preview = Array.isArray(lastPreviewBatch?.items) ? lastPreviewBatch.items : [];
    list.innerHTML = '';
    if (!preview.length) { statusEl.textContent = 'No preview available. Run a dry scan first.'; return; }
    statusEl.textContent = `Items: ${preview.length}`;
    preview.slice(0, 500).forEach(it => {
      const li = document.createElement('li');
      li.textContent = `${it.artist} — ${it.title}${it.album ? ' ['+it.album+']' : ''}`;
      if (it._upgradeCandidate) {
        const status = document.createElement('div');
        status.className = 'note';
        status.style.color = '#b33';
        status.textContent = 'Upgrade candidate (existing scrobble lacks album)';
        li.appendChild(status);
      }
      li.appendChild(createLinks(it));
      list.appendChild(li);
    });
  }

  pushBtn.addEventListener('click', async () => {
    pushBtn.disabled = true;
    statusEl.textContent = 'Pushing preview results...';
    const res = await chrome.runtime.sendMessage({ type: 'PUSH_PREVIEW' });
    statusEl.textContent = res?.msg || 'Done';
    pushBtn.disabled = false;
    await render();
  });

  render();
})();
