// Mount-aware API base. Standalone this app is served at "/" so the derived
// path is empty and every `${API}/tracks`-style call stays exactly as today;
// under the hub gateway the same file is served at /grabby/ (front) or
// /l/<slug>/grabby/, so it becomes "/grabby" / "/l/<slug>/grabby" and the
// gateway rewrites that prefix off before proxying. Routes are bare either
// way, so no "/api" suffix here; derivation (not hardcoding) keeps both.
const API = (() => {
  try {
    return new URL(".", document.baseURI).pathname.replace(/\/$/, "");
  } catch {
    return ""; // not reachable in a browser; keeps the page usable
  }
})();
let grabbyToken = localStorage.getItem('grabbyToken') || '';

// --- Helpers ---

function fmtDuration(s) {
  if (!s || s === 0) return '--:--';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

function fmtSize(b) {
  if (!b || b === 0) return '--';
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtUploadDate(d) {
  if (!d || d.length < 8) return '';
  const y = d.slice(0, 4), mo = d.slice(4, 6), dy = d.slice(6, 8);
  return `${y}-${mo}-${dy}`;
}

function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...opts.headers };
  if (grabbyToken) headers['X-Grabby-Token'] = grabbyToken;
  return fetch(`${API}${path}`, {
    headers,
    ...opts,
  }).then(r => {
    if (!r.ok) return r.text().then(t => { throw new Error(t); });
    return r.json();
  });
}

// --- Search ---

const searchForm = document.getElementById('search-form');
const searchInput = document.getElementById('search-input');
const searchBtn = document.getElementById('search-btn');
const searchResults = document.getElementById('search-results');

searchForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = searchInput.value.trim();
  if (!q) return;

  searchBtn.disabled = true;
  searchBtn.textContent = 'Searching...';
  searchInput.value = '';
  searchResults.innerHTML = '<div class="empty-msg"><span class="spinner"></span> Searching...</div>';

  try {
    const results = await api('/search', {
      method: 'POST',
      body: JSON.stringify({ query: q, limit: 15 }),
    });

    if (!results.length) {
      searchResults.innerHTML = '<div class="empty-msg">No results found</div>';
      return;
    }

    searchResults.innerHTML = `<div class="search-query">Results for: <strong>${esc(q)}</strong></div>` + results.map(r => {
      r._query = q;
      return `
      <div class="result-card">
        <img class="thumb" src="${esc(r.thumbnail)}" alt="" loading="lazy">
        <div class="info">
          <a class="title yt-link" href="${escAttr(r.url)}" target="_blank" rel="noopener">${esc(r.title)}</a>
          <div class="meta">${esc(r.uploader)} &middot; ${fmtDuration(r.duration)}</div>
        </div>
        <div class="actions">
          <button class="btn btn-primary btn-queue"
            data-id="${escAttr(r.id)}"
            data-title="${escAttr(r.title)}"
            data-url="${escAttr(r.url)}"
            data-search-query="${escAttr(r._query)}"
            data-artist="${escAttr(r.uploader)}">
            Queue
          </button>
        </div>
      </div>`;
    }).join('');
  } catch (err) {
    searchResults.innerHTML = `<div class="empty-msg" style="color:#d44">${esc(err.message)}</div>`;
  } finally {
    searchBtn.disabled = false;
    searchBtn.textContent = 'Search';
  }
});

function esc(s) {
  if (!s) return '';
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

function escAttr(s) {
  if (!s) return '';
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// --- Queue ---

async function queueTrack(id, title, url, searchQuery, artist) {
  try {
    const res = await api('/queue', {
      method: 'POST',
      body: JSON.stringify({ video_id: id, title, url, search_query: searchQuery, artist }),
    });
    if (res.status === 'skipped') {
      searchResults.innerHTML = '<div class="empty-msg" style="color:#fa3">Skipped — already queued or downloaded!</div>';
      return;
    }
    searchResults.innerHTML = '<div class="empty-msg">Queued! Refreshing...</div>';
    refreshJobs();
    refreshStats();
  } catch (err) {
    alert('Queue failed: ' + err.message);
  }
}

async function retrySearch(jid, query) {
  searchResults.innerHTML = `<div class="empty-msg"><span class="spinner"></span> Re-searching: "${esc(query)}"...</div>`;
  searchInput.value = query;
  try {
    const results = await api(`/jobs/${jid}/retry`, { method: 'POST' });
    if (!results.length) {
      searchResults.innerHTML = `<div class="empty-msg" style="color:#fa3">No results found for: ${esc(query)}</div>`;
      return;
    }
    searchResults.innerHTML = `<div class="search-query">Results for: <strong>${esc(query)}</strong></div>` + results.map(r => {
      r._query = query;
      return `
      <div class="result-card">
        <img class="thumb" src="${esc(r.thumbnail)}" alt="" loading="lazy">
        <div class="info">
          <a class="title yt-link" href="${escAttr(r.url)}" target="_blank" rel="noopener">${esc(r.title)}</a>
          <div class="meta">${esc(r.uploader)} &middot; ${fmtDuration(r.duration)}</div>
        </div>
        <div class="actions">
          <button class="btn btn-primary btn-queue"
            data-id="${escAttr(r.id)}"
            data-title="${escAttr(r.title)}"
            data-url="${escAttr(r.url)}"
            data-search-query="${escAttr(r._query)}"
            data-artist="${escAttr(r.uploader)}">
            Queue
          </button>
        </div>
      </div>`;
    }).join('');
  } catch (err) {
    searchResults.innerHTML = `<div class="empty-msg" style="color:#d44">${esc(err.message)}</div>`;
  }
}

async function refreshJobs() {
  try {
    const jobs = await api('/jobs');
    const jobList = document.getElementById('job-list');

    if (!jobs.length) {
      jobList.innerHTML = '<div class="empty-msg">Queue is empty</div>';
      return;
    }
    jobList.innerHTML = jobs.map(j => {
      const displayTitle = j.title || j.video_id || '(no title)';
      const artistLine = j.artist ? `<div class="job-artist">${esc(j.artist)}</div>` : '';
      // A 'reset' job replaces an EXISTING track's audio with its original
      // YouTube upload. Unlabelled it reads exactly like a fresh download, and
      // a failed one needs its OWN retry: "Search Again" would re-run a
      // search, not put the source audio back.
      const isReset = j.kind === 'reset';
      const kindLine = isReset
        ? '<div class="job-artist">back to YouTube audio</div>' : '';
      return `
      <div class="job-card">
        <span class="status status-${j.status}">${j.status}</span>
        <div class="job-info">
          <div class="job-title">${esc(displayTitle)}</div>
          ${artistLine}
          ${kindLine}
          ${j.error ? `<div class="job-error">${esc(j.error.substring(0, 120))}</div>` : ''}
          ${j.output_file ? `<div class="job-error" style="color:#44d46b">Done: ${esc(j.video_id)}</div>` : ''}
        </div>
        ${j.status === 'completed' && j.video_id ? `
          <button class="btn btn-play btn-play-track"
            data-video-id="${escAttr(j.video_id)}"
            data-title="${escAttr(j.title)}">Play</button>
        ` : ''}
        ${j.status === 'failed' && isReset ? `
          <button class="btn btn-secondary btn-reset-retry"
            data-video-id="${escAttr(j.video_id)}">Retry reset</button>
        ` : ''}
        ${j.status === 'failed' && !isReset && j.query ? `
          <button class="btn btn-secondary btn-retry-search"
            data-jid="${j.id}"
            data-query="${escAttr(j.query)}">Search Again</button>
        ` : ''}
        ${j.status === 'failed' && !isReset && j.title ? `
          <button class="btn btn-secondary btn-retry-title"
            data-jid="${j.id}"
            data-query="${escAttr(j.artist ? j.artist + ' ' + j.title : j.title)}">Search by Title</button>
        ` : ''}
      </div>`;
    }).join('');
  } catch (err) {
    console.error('Refresh jobs failed:', err);
  }
}

// --- Tracks ---

const sortSelect = document.getElementById('sort-select');

async function refreshTracks() {
  try {
    const sort = sortSelect.value;
    const tracks = await api(`/tracks?sort_by=${sort}&reverse=true`);
    const trackList = document.getElementById('track-list');
    if (editingTracks.size) return;  // don't repaint over in-progress typing

    if (!tracks.length) {
      trackList.innerHTML = '<div class="empty-msg">No tracks yet. Search and queue something!</div>';
      return;
    }

    trackList.innerHTML = tracks.map(t => `
      <div class="track-card" id="track-${esc(t.videoId)}">
        <input type="checkbox" class="track-select"
          data-video-id="${escAttr(t.videoId)}" data-tuned="${t.tuned ? 'true' : ''}" ${selectedTracks.has(t.videoId) ? 'checked' : ''}>
        <div class="track-info">
          <div class="track-title">${esc(t.title)}${t.tuned ? ' <span class="tuned-badge" title="Audio replaced via tunester">tuned</span>' : ''}</div>
          <div class="track-meta">
            ${esc(t.author)} &middot; ${fmtDuration(t.duration)}
          </div>
        </div>
        <div class="actions">
          <button class="btn btn-play btn-play-track"
            data-video-id="${escAttr(t.videoId)}"
            data-title="${escAttr(t.title)}">Play</button>
          <a class="btn btn-secondary btn-yt-track"
            href="https://www.youtube.com/watch?v=${encodeURIComponent(t.videoId)}"
            target="_blank" rel="noopener"
            title="Open the original YouTube video">YT</a>
          <a class="btn btn-secondary" href="${API}/audio/${encodeURIComponent(t.videoId)}" download>DL</a>
          <button class="btn btn-secondary btn-edit-track"
            data-video-id="${escAttr(t.videoId)}"
            data-title="${escAttr(t.title)}"
            data-artist="${escAttr(t.author)}"
            data-tuned="${t.tuned ? 'true' : ''}">Edit</button>
          <button class="btn btn-danger btn-delete-track"
            data-video-id="${escAttr(t.videoId)}"
            data-title="${escAttr(t.title)}">Del</button>
        </div>
      </div>
    `).join('');
  } catch (err) {
    console.error('Refresh tracks failed:', err);
  }
}

sortSelect.addEventListener('change', refreshTracks);

// --- Tunester (run selected tracks through the tunester pipeline) ---

const selectedTracks = new Set();
let tunesterActive = false;
let tunesterPolling = false;
let queueClearing = false;    // holds every read off while a clear is in flight
let panelGen = 0;             // bumped by a clear, so a stale answer is dropped
let tunesterNextPoll = 0;     // epoch ms of the next /tracks/tunester read
let tunesterRowsHtml = '';    // last panel body drawn, so a poll can skip it
// How often the panel re-reads /tracks/tunester, chosen by what the last
// answer said. The read costs one in-memory dict snapshot on the backend, so
// a fast tick is cheap - and it is the DEADLINE (not a per-request timer) that
// makes a raised rate safe: a throttled hidden tab clamps the tick, it cannot
// skip a read that is already overdue.
const POLL_FAST = 2000;   // a batch is live (its row moves every 5 s at most)
const POLL_IDLE = 10000;  // nothing running here: still learn of a batch elsewhere
const POLL_DOWN = 30000;  // GrabbyTube itself is not answering

const tunesterBtn = document.getElementById('tunester-btn');
const tunesterStatus = document.getElementById('tunester-status');
const clearQueueBtn = document.getElementById('clear-queue-btn');
const resetSourceBtn = document.getElementById('reset-source-btn');
const clearTunedSelectedBtn = document.getElementById('clear-tuned-selected-btn');

// The one hook every selection change calls. Each library action that works on
// the checked cards is gated by the selection and carries its count in its own
// label, so a press can never act on nothing and the operator always sees how
// many tracks a click will touch. The tunester button stays locked while a
// batch is live: a run in flight is what the retune queue is for.
function updateSelectionBtns() {
  const n = selectedTracks.size;
  if (tunesterBtn) {
    tunesterBtn.disabled = !n || tunesterActive;
    tunesterBtn.textContent = n
      ? `Run via tunester (${n})` : 'Run via tunester';
  }
  if (clearTunedSelectedBtn) {
    clearTunedSelectedBtn.disabled = !n || tunesterActive;
    clearTunedSelectedBtn.textContent = n
      ? `Clear Tuned (${n})` : 'Clear Tuned (selected)';
  }
  if (resetSourceBtn) {
    // Deliberately NOT gated on tunesterActive: a reset is its own job kind in
    // the worker's own queue, and wanting the YouTube audio back for one track
    // is exactly what someone mid-retune may want.
    resetSourceBtn.disabled = !n;
    resetSourceBtn.textContent = n
      ? `Back to YouTube audio (${n})` : 'Back to YouTube audio';
  }
}

// The clear button mirrors the list it empties: enabled only while the
// progress panel has rows, and its label carries the row count.
function updateQueueBtn(rows) {
  if (!clearQueueBtn) return;
  clearQueueBtn.disabled = !rows || queueClearing;
  clearQueueBtn.textContent = rows ? 'Clear Queue (' + rows + ')' : 'Clear Queue';
}

// When the next /tracks/tunester read is due, in epoch ms. A deadline the tick
// re-reads, not a self-rearming setTimeout chain: a chain lives or dies with
// one browser-owned timer, and a hidden tab gets its timers clamped (1/s, then
// about 1/min), so a chain armed while visible dies on its first clamped wake
// and the panel stays frozen for the rest of the batch. A missed tick only
// delays a deadline - the next tick finds it overdue and reads at once.
function setTunesterNextPoll(ms) {
  tunesterNextPoll = Date.now() + ms;
}

function renderTunesterStatus(tracks) {
  if (!tunesterStatus) return;
  // A poll that changed nothing must not rewrite the panel: innerHTML wipes
  // scroll position and any text the operator is selecting, and with polls now
  // running continuously that would mean a flinging list every two seconds.
  const rows = tracks.map(t => {
    const cls = { done: 'done', fixup: 'fixup', error: 'error', running: 'running' }[t.status] || '';
    return `<div class="tunester-row ${cls}">${esc(t.name || t.video_id)} &mdash; ${esc(t.message || t.status)}</div>`;
  }).join('');
  if (rows !== tunesterRowsHtml) {
    tunesterRowsHtml = rows;
    tunesterStatus.hidden = !rows;
    tunesterStatus.innerHTML = rows;
  }
  updateQueueBtn(tracks.length);
}

document.addEventListener('change', (e) => {
  if (!e.target.classList.contains('track-select')) return;
  const vid = e.target.dataset.videoId;
  if (e.target.checked) selectedTracks.add(vid);
  else selectedTracks.delete(vid);
  updateSelectionBtns();
});

// Replace the current selection with every track card (optionally filtered)
// rendered in the library list.
function selectTracks(match) {
  selectedTracks.clear();
  document.querySelectorAll('.track-select').forEach(b => {
    const on = match ? match(b) : true;
    b.checked = on;
    if (on) selectedTracks.add(b.dataset.videoId);
  });
  updateSelectionBtns();
}

const selectAllBtn = document.getElementById('select-all-btn');
const selectUntunedBtn = document.getElementById('select-untuned-btn');
if (selectAllBtn) selectAllBtn.addEventListener('click', () => selectTracks());
if (selectUntunedBtn)
  selectUntunedBtn.addEventListener('click', () => selectTracks(b => !b.dataset.tuned));

// Strip the tuned flag - from the checked tracks, or from the whole library.
// Only the bookkeeping goes: the MP3s keep whatever tunester delivered, so a
// cleared track becomes a "Select UnTuned" candidate again. The scoped press is
// what keeps a handful of mis-flagged tracks from wiping the flag every other
// track earned.
async function clearTunedFlags(btn, ids, label) {
  btn.disabled = true;
  btn.textContent = 'Clearing...';
  try {
    const res = await api('/tracks/clear-tuned', {
      method: 'POST',
      body: JSON.stringify(ids ? { video_ids: ids } : null),
    });
    await refreshTracks();
    btn.textContent = (res && res.cleared)
      ? `Cleared ${res.cleared}` : label;
  } catch (err) {
    alert('Clear tuned failed: ' + err.message);
    btn.textContent = label;
  }
  // restore the button's own static text; the selection hook decides whether it
  // is clickable, and refreshTracks() kept the checks, so the scoped button has
  // to come back enabled carrying the same count.
  setTimeout(() => { btn.textContent = label; updateSelectionBtns(); }, 3000);
}

const clearTunedBtn = document.getElementById('clear-tuned-btn');
if (clearTunedBtn) {
  clearTunedBtn.addEventListener('click', async () => {
    const msg = 'Remove the tuned flag from ALL tracks?\n\n' +
      'The audio files are not touched - tunester deliveries stay in place. ' +
      'Every track just becomes eligible for "Select UnTuned" again.';
    if (!confirm(msg)) return;
    await clearTunedFlags(clearTunedBtn, null, 'Clear Tuned (all)');
  });
}
if (clearTunedSelectedBtn) {
  clearTunedSelectedBtn.addEventListener('click', async () => {
    const ids = [...selectedTracks];
    if (!ids.length) return;
    if (!confirm(`Remove the tuned flag from the ${ids.length} selected track(s)?\n\n` +
      'The audio files are not touched - tunester deliveries stay in place. ' +
      'Every cleared track just becomes eligible for "Select UnTuned" again.'))
      return;
    await clearTunedFlags(clearTunedSelectedBtn, ids, `Clear Tuned (${ids.length})`);
  });
}

// Empty the tunester progress list: cancels the batch (tracks tunester has
// not been asked about yet are never sent) and clears the panel. MP3s and
// fixups the run already applied stay applied.
if (clearQueueBtn) {
  clearQueueBtn.addEventListener('click', async () => {
    const rows = tunesterStatus
      ? tunesterStatus.querySelectorAll('.tunester-row').length : 0;
    const msg = tunesterActive
      ? 'Cancel the running tunester batch and empty the list?\n\n' +
        rows + ' track(s) are listed. Tracks tunester has not started yet ' +
        'will not be sent; MP3s and fixups already applied stay applied.'
      : 'Empty the tunester list (' + rows + ' track(s))?\n\n' +
        'Nothing is running - this just clears the results list.';
    if (!confirm(msg)) return;
    panelGen++;            // invalidates any read already in flight
    queueClearing = true;  // the clear owns the panel until it lands
    updateQueueBtn(rows);
    clearQueueBtn.textContent = 'Clearing...';
    try {
      const res = await api('/tracks/tunester/clear', { method: 'POST' });
      tunesterActive = false;
      renderTunesterStatus((res && res.tracks) || []);
      updateSelectionBtns();
      if (res && res.cancelled_run) refreshTracks();  // partial results landed
    } catch (err) {
      alert('Clear queue failed: ' + err.message);
      updateQueueBtn(rows);
    } finally {
      queueClearing = false;
      // Reads were suppressed for the clear's whole duration (up to tunester's
      // timeout, or at once on a bad token) and the panel already shows the
      // clear's own answer, so resume at the idle rate instead of on a deadline
      // left over from the batch that was just cleared.
      setTunesterNextPoll(POLL_IDLE);
    }
  });
}

if (tunesterBtn) {
  tunesterBtn.addEventListener('click', async () => {
    const ids = [...selectedTracks];
    if (!ids.length) return;
    if (!confirm('Run ' + ids.length + ' track(s) through tunester?\n\n' +
      'Each track is re-fetched as a verified uncensored studio MP3 ' +
      'and its artist/title are fixed up. This can take a while per track.')) return;
    tunesterActive = true;
    updateSelectionBtns();
    renderTunesterStatus(ids.map(id => ({ video_id: id, name: id, status: 'queued', message: 'queued' })));
    try {
      await api('/tracks/tunester', { method: 'POST', body: JSON.stringify({ video_ids: ids }) });
      pollTunesterStatus();
    } catch (err) {
      alert('Tunester run failed: ' + err.message);
      tunesterActive = false;
      // The optimistic rows above belong to a run that never started, so the
      // server's list (the batch that refused us, or the last finished one)
      // replaces them - otherwise the panel keeps phantom "queued" entries the
      // backend knows nothing about until the next reload.
      api('/tracks/tunester')
        .then(st => {
          renderTunesterStatus(st.tracks);
          if (st.active) { tunesterActive = true; pollTunesterStatus(); }
        })
        .catch(e => { console.error('Tunester status load failed:', e); renderTunesterStatus([]); });
      updateSelectionBtns();
    }
  });
}

// Put the checked tracks' ORIGINAL YouTube audio back. The inverse of a
// tunester run: where the tuner replaced the file with a verified studio rip,
// this re-fetches the upload the track was built from. Each pick becomes a job
// of kind 'reset' in the worker's own queue, so the Jobs panel (which already
// refreshes on its own 5 s tick) shows its progress and a failure costs nothing
// - a reset stages beside the track's file and only takes its name once probed.
async function resetTracksToSource(ids) {
  if (!ids.length) return;
  try {
    const res = await api('/tracks/reset-source', {
      method: 'POST',
      body: JSON.stringify({ video_ids: ids }),
    });
    const skipped = (res && res.skipped) || [];
    alert(`Reset queued for ${res.queued} track(s); watch the Jobs panel.` +
      (skipped.length
        ? `\n${skipped.length} could not be queued (unknown, or already resetting).`
        : ''));
    refreshJobs();
    refreshStats();
  } catch (err) {
    alert('Reset to source failed: ' + err.message);
  }
}

if (resetSourceBtn) {
  resetSourceBtn.addEventListener('click', async () => {
    const ids = [...selectedTracks];
    if (!ids.length) return;
    if (!confirm(`Replace the ${ids.length} selected track(s) with their original ` +
      'YouTube audio?\n\n' +
      'This is the INVERSE of a tunester run: the verified studio MP3 is ' +
      'replaced by the YouTube upload the track was first built from ' +
      '(kept master if one is stored, otherwise a fresh download). ' +
      'The job appears in the Jobs panel and nothing is lost if it fails.'))
      return;
    await resetTracksToSource(ids);
  });
}

function pollTunesterStatus() {
  if (tunesterPolling || queueClearing) return;  // the clear owns the panel
  tunesterPolling = true;
  // The generation is taken BEFORE the request: a clear that happens while
  // this read is in flight makes its answer stale, and dropping it is what
  // keeps cleared rows from being painted back over the empty panel.
  const gen = panelGen;
  api('/tracks/tunester').then(st => {
    tunesterPolling = false;  // always, or a dropped answer would stop polling
    // Either drop reason still re-arms: leaving the deadline in the past would
    // make the tick read every second instead of at the rate above.
    if (queueClearing || gen !== panelGen) { setTunesterNextPoll(POLL_IDLE); return; }
    setTunesterNextPoll(st.active ? POLL_FAST : POLL_IDLE);
    renderTunesterStatus(st.tracks);
    if (st.active) {
      // A batch this tab never started (another window on the same partition,
      // or a process restart that resumed the saved queue) becomes this tab's
      // active batch here: the button locks, the panel moves, no reload needed.
      tunesterActive = true;
      updateSelectionBtns();
      return;
    }
    if (tunesterActive) {
      tunesterActive = false;
      updateSelectionBtns();
      refreshTracks();  // titles/authors may have changed
    }
  }).catch(err => {
    tunesterPolling = false;
    // No alert: this read is background traffic and the panel keeps its
    // last-known rows, so a blip must not interrupt the operator. Back off,
    // else a stopped GrabbyTube is asked 30x/min for nothing.
    console.error('Tunester status failed:', err);
    setTunesterNextPoll(POLL_DOWN);
  });
}

// The tick that owns this panel's clock (see setTunesterNextPoll): it reads
// whenever the deadline is past, so page load starts the first read and every
// later read happens at the rate the last answer asked for.
setInterval(() => {
  if (Date.now() < tunesterNextPoll) return;
  pollTunesterStatus();
}, 1000);

// --- Event delegation ---

document.addEventListener('click', async (e) => {
  // Clear jobs button
  const clearBtn = e.target.closest('#clear-jobs-btn');
  if (clearBtn) {
    e.preventDefault();
    try {
      const res = await api('/jobs', { method: 'DELETE' });
      refreshJobs();
      refreshStats();
    } catch (err) {
      alert('Clear failed: ' + err.message);
    }
    return;
  }

  // Clear completed button
  const clearCompletedBtn = e.target.closest('#clear-completed-btn');
  if (clearCompletedBtn) {
    e.preventDefault();
    try {
      const res = await api('/jobs?status=completed', { method: 'DELETE' });
      refreshJobs();
      refreshStats();
    } catch (err) {
      alert('Clear failed: ' + err.message);
    }
    return;
  }

  // Clear all button
  const clearAllBtn = e.target.closest('#clear-all-btn');
  if (clearAllBtn) {
    e.preventDefault();
    if (!confirm('Clear ALL jobs (including queued/running)?')) return;
    try {
      const res = await api('/jobs/all', { method: 'DELETE' });
      refreshJobs();
      refreshStats();
    } catch (err) {
      alert('Clear failed: ' + err.message);
    }
    return;
  }

  // Queue button (search results)
  const queueBtn = e.target.closest('.btn-queue');
  if (queueBtn) {
    e.preventDefault();
    queueTrack(queueBtn.dataset.id, queueBtn.dataset.title, queueBtn.dataset.url, queueBtn.dataset.searchQuery, queueBtn.dataset.artist);
    return;
  }

  // Search Again button (failed jobs - uses original query)
  const retryBtn = e.target.closest('.btn-retry-search');
  if (retryBtn) {
    e.preventDefault();
    retrySearch(retryBtn.dataset.jid, retryBtn.dataset.query);
    return;
  }

  // Search by Title button (failed jobs - uses artist + title)
  const retryTitleBtn = e.target.closest('.btn-retry-title');
  if (retryTitleBtn) {
    e.preventDefault();
    retrySearch(retryTitleBtn.dataset.jid, retryTitleBtn.dataset.query);
    return;
  }

  // Play button (jobs and tracks)
  const playBtn = e.target.closest('.btn-play-track');
  if (playBtn) {
    e.preventDefault();
    playTrack(playBtn.dataset.videoId, playBtn.dataset.title);
    return;
  }

  // Retry reset button (failed 'reset' jobs) - re-queues the same track.
  // The search retries above are the wrong verb here: a failed reset is not a
  // failed search, the audio just would not come back down.
  const resetRetryBtn = e.target.closest('.btn-reset-retry');
  if (resetRetryBtn) {
    e.preventDefault();
    await resetTracksToSource([resetRetryBtn.dataset.videoId]);
    return;
  }

  // Edit button (tracks) - inline artist/title override
  const editBtn = e.target.closest('.btn-edit-track');
  if (editBtn) {
    e.preventDefault();
    startTrackEdit(editBtn.dataset.videoId, editBtn.dataset.artist,
      editBtn.dataset.title, editBtn.dataset.tuned === 'true');
    return;
  }

  // Delete button (tracks)
  const delBtn = e.target.closest('.btn-delete-track');
  if (delBtn) {
    e.preventDefault();
    await deleteTrack(delBtn.dataset.videoId, delBtn.dataset.title);
    return;
  }
});

// --- Playlist Queue ---

const playlistForm = document.getElementById('playlist-form');
const playlistInput = document.getElementById('playlist-input');
const playlistBtn = document.getElementById('playlist-btn');
const playlistStatus = document.getElementById('playlist-status');

playlistForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = playlistInput.value.trim();
  if (!url) return;

  playlistBtn.disabled = true;
  playlistBtn.textContent = 'Fetching...';
  playlistStatus.textContent = '';

  try {
    const result = await api('/queue/playlist', {
      method: 'POST',
      body: JSON.stringify({ url }),
    });
    playlistStatus.textContent = `${result.queued} queued, ${result.skipped} skipped (already exists) out of ${result.total} videos.`;
    if (result.queued > 0) {
      playlistInput.value = '';
    }
    refreshJobs();
    refreshStats();
  } catch (err) {
    playlistStatus.textContent = 'Playlist failed: ' + err.message;
  } finally {
    playlistBtn.disabled = false;
    playlistBtn.textContent = 'Queue Playlist';
  }
});

// --- Batch Queue ---

const batchInput = document.getElementById('batch-input');
const batchBtn = document.getElementById('batch-btn');
const batchStatus = document.getElementById('batch-status');

batchBtn.addEventListener('click', async () => {
  const text = batchInput.value.trim();
  if (!text) return;

  batchBtn.disabled = true;
  batchBtn.textContent = 'Enqueuing...';
  batchStatus.textContent = '';

  try {
    const result = await api('/queue/batch', {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    batchStatus.textContent = `${result.queued} queued, ${result.skipped} skipped (already exists).`;
    if (result.queued > 0) {
      batchInput.value = '';
    }
    refreshJobs();
    refreshStats();
  } catch (err) {
    batchStatus.textContent = 'Batch failed: ' + err.message;
  } finally {
    batchBtn.disabled = false;
    batchBtn.textContent = 'Enqueue All';
  }
});

// --- Manual artist/title override ---

// videoIds with an open editor: refreshTracks() skips its repaint while this
// is non-empty, otherwise the 5s poll would wipe mid-typing.
const editingTracks = new Set();

function startTrackEdit(videoId, artist, title, tuned) {
  const card = document.getElementById('track-' + videoId);
  if (!card || editingTracks.has(videoId)) return;
  editingTracks.add(videoId);
  card.innerHTML = `
    <input type="checkbox" class="track-select"
      data-video-id="${escAttr(videoId)}" data-tuned="${tuned ? 'true' : ''}" ${selectedTracks.has(videoId) ? 'checked' : ''}>
    <form class="track-edit" data-video-id="${escAttr(videoId)}">
      <label>Song title
        <input type="text" class="edit-title" value="${escAttr(title)}" maxlength="300" required></label>
      <label>Artist
        <input type="text" class="edit-artist" value="${escAttr(artist)}" maxlength="300"></label>
      <span class="edit-buttons">
        <button type="submit" class="btn btn-primary btn-save-edit">Save</button>
        <button type="button" class="btn btn-secondary btn-cancel-edit">Cancel</button>
      </span>
    </form>
    ${tuned ? '<span class="tuned-badge">tuned</span>' : ''}
  `;
  const titleInput = card.querySelector('.edit-title');
  titleInput.focus();
  titleInput.setSelectionRange(titleInput.value.length, titleInput.value.length);
}

function cancelTrackEdit(videoId) {
  editingTracks.delete(videoId);
  refreshTracks();
}

async function saveTrackEdit(videoId, artist, title) {
  title = title.trim();
  artist = artist.trim();
  if (!title) return;
  // Hold the 5s repaint off: on success the editor is replaced with the saved
  // values, on failure it stays open with whatever was typed (Cancel to leave).
  editingTracks.add(videoId);
  const card = document.getElementById('track-' + videoId);
  const saveBtn = card && card.querySelector('.btn-save-edit');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving...'; }
  try {
    await api('/tracks/' + encodeURIComponent(videoId) + '/meta', {
      method: 'POST',
      body: JSON.stringify({ artist, title }),
    });
    editingTracks.delete(videoId);  // close first, else the guard eats repaint
    refreshTracks();
    refreshStats();
  } catch (err) {
    // Editor stays open with whatever was typed, so the save can be retried
    // (token fixed in Settings) or cancelled.
    alert('Save failed: ' + err.message);
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save'; }
  }
}

// Cancel button / Escape key.
document.addEventListener('click', (e) => {
  const cancelBtn = e.target.closest('.btn-cancel-edit');
  if (!cancelBtn) return;
  e.preventDefault();
  cancelTrackEdit(cancelBtn.closest('.track-edit').dataset.videoId);
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !editingTracks.size) return;
  const form = document.activeElement && document.activeElement.closest('.track-edit');
  if (form) cancelTrackEdit(form.dataset.videoId);
});

// Enter in either field (and the Save button) submits the edit form.
document.addEventListener('submit', (e) => {
  const form = e.target.closest('.track-edit');
  if (!form) return;
  e.preventDefault();
  const saveBtn = form.querySelector('.btn-save-edit');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving...'; }
  saveTrackEdit(form.dataset.videoId,
    form.querySelector('.edit-artist').value,
    form.querySelector('.edit-title').value);
});

// --- Delete ---

async function deleteTrack(video_id, title) {
  if (!confirm('Delete \'' + title + '\'?')) return;
  try {
    await api('/tracks/' + encodeURIComponent(video_id), { method: 'DELETE' });
    const card = document.getElementById('track-' + video_id);
    if (card) card.remove();
    refreshStats();
  } catch (err) {
    alert('Delete failed: ' + err.message);
  }
}

// --- Player ---

const player = document.getElementById('player');
const playerTitle = document.getElementById('player-title');

function playTrack(videoId, title) {
  player.src = `${API}/audio/${encodeURIComponent(videoId)}`;
  playerTitle.textContent = title || videoId;
  player.play();
}

// --- Stats ---

async function refreshStats() {
  try {
    const [count, jobs] = await Promise.all([
      api('/tracks/count'),
      api('/jobs'),
    ]);
    document.getElementById('track-count').textContent = `${count.count} tracks`;
    const queued = jobs.filter(j => j.status === 'queued' || j.status === 'running');
    document.getElementById('queue-count').textContent = `${queued.length} active`;
  } catch (err) {
    // silent
  }
}

// --- Settings ---

const userAgentInput = document.getElementById('user-agent-input');
const userAgentSaveBtn = document.getElementById('user-agent-save-btn');
const userAgentStatus = document.getElementById('user-agent-status');

async function loadUserAgent() {
    try {
        const res = await fetch(`${API}/settings/user-agent`);
        if (res.ok) {
            const data = await res.json();
            if (userAgentInput) userAgentInput.value = data.user_agent;
        }
    } catch (err) {
        console.error('Failed to load user agent:', err);
    }
}

async function loadCookiesStatus() {
    try {
        const res = await fetch(`${API}/cookies/status`);
        if (res.ok) {
            const data = await res.json();
            if (cookiesStatus) {
                cookiesStatus.textContent = data.has_cookies ? 'Cookies loaded.' : 'No cookies.';
            }
        }
    } catch (err) {
        console.error('Failed to load cookies status:', err);
    }
}

if (userAgentSaveBtn) {
    userAgentSaveBtn.addEventListener('click', async () => {
        const ua = userAgentInput.value.trim();
        if (!ua) {
            userAgentStatus.textContent = 'User agent cannot be empty.';
            return;
        }
        userAgentSaveBtn.disabled = true;
        userAgentSaveBtn.textContent = 'Saving...';
        try {
            const res = await fetch(`${API}/settings/user-agent`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ user_agent: ua }),
            });
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            userAgentStatus.textContent = 'Saved.';
            setTimeout(() => { userAgentStatus.textContent = ''; }, 2000);
        } catch (err) {
            userAgentStatus.textContent = 'Save failed: ' + err.message;
        } finally {
            userAgentSaveBtn.disabled = false;
            userAgentSaveBtn.textContent = 'Save';
        }
    });
}

// --- Cookies Upload ---

const cookiesFile = document.getElementById('cookies-file');
const cookiesUploadBtn = document.getElementById('cookies-upload-btn');
const cookiesClearBtn = document.getElementById('cookies-clear-btn');
const cookiesStatus = document.getElementById('cookies-status');

if (cookiesUploadBtn) {
    cookiesUploadBtn.addEventListener('click', async () => {
        if (!cookiesFile.files.length) {
            cookiesStatus.textContent = 'Select a .txt file first.';
            return;
        }
        cookiesUploadBtn.disabled = true;
        cookiesUploadBtn.textContent = 'Uploading...';
        try {
            const formData = new FormData();
            formData.append('file', cookiesFile.files[0]);
            const res = await fetch(`${API}/cookies`, {
                method: 'POST',
                body: formData,
            });
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            cookiesStatus.textContent = data.message || 'Cookies uploaded.';
            cookiesFile.value = '';
        } catch (err) {
            cookiesStatus.textContent = 'Upload failed: ' + err.message;
        } finally {
            cookiesUploadBtn.disabled = false;
            cookiesUploadBtn.textContent = 'Upload';
        }
    });
}

// --- API Token ---

const apiTokenInput = document.getElementById('api-token-input');
const apiTokenSaveBtn = document.getElementById('api-token-save-btn');
const apiTokenStatus = document.getElementById('api-token-status');

if (apiTokenInput) apiTokenInput.value = grabbyToken;
if (apiTokenSaveBtn) {
    apiTokenSaveBtn.addEventListener('click', () => {
        grabbyToken = apiTokenInput.value.trim();
        if (grabbyToken) {
            localStorage.setItem('grabbyToken', grabbyToken);
        } else {
            localStorage.removeItem('grabbyToken');
        }
        apiTokenStatus.textContent = grabbyToken ? 'Saved.' : 'Cleared.';
        setTimeout(() => { apiTokenStatus.textContent = ''; }, 2000);
    });
}

if (cookiesClearBtn) {
    cookiesClearBtn.addEventListener('click', async () => {
        try {
            const res = await fetch(`${API}/cookies`, { method: 'DELETE' });
            if (!res.ok) throw new Error(await res.text());
            cookiesStatus.textContent = 'Cookies cleared.';
        } catch (err) {
            cookiesStatus.textContent = 'Clear failed: ' + err.message;
        }
    });
}

// Load settings on startup
loadUserAgent();
loadCookiesStatus();

// --- Tester ---

const testCommand = document.getElementById('test-command');
const testRunBtn = document.getElementById('test-run-btn');
const testOutput = document.getElementById('test-output');

if (testRunBtn) {
    testRunBtn.addEventListener('click', async () => {
        const cmd = testCommand.value.trim();
        if (!cmd) {
            testOutput.value = 'Enter a command first.';
            return;
        }
        testRunBtn.disabled = true;
        testRunBtn.textContent = 'Running...';
        testOutput.value = 'Running...';
        try {
            const res = await fetch(`${API}/test/run`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ command: cmd }),
            });
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            testOutput.value = `[Command: ${data.command}]\n[Exit: ${data.exit_code}]\n${data.output}`;
        } catch (err) {
            testOutput.value = 'Error: ' + err.message;
        } finally {
            testRunBtn.disabled = false;
            testRunBtn.textContent = 'Run';
        }
    });
}

// --- Poll ---

function poll() {
  refreshJobs();
  refreshTracks();
  refreshStats();
}

// No tunester read here: the queue panel ticks on its own (pollTunesterStatus)
// at a rate that follows whether a batch is live.

// --- Duplicates ---

const duplicatesModal = document.getElementById('duplicates-modal');
const duplicatesList = document.getElementById('duplicates-list');
const duplicatesSummary = document.getElementById('duplicates-summary');
const deleteSelectedBtn = document.getElementById('delete-selected-btn');

document.getElementById('find-duplicates-btn').addEventListener('click', loadDuplicates);
document.getElementById('close-duplicates-btn').addEventListener('click', () => {
  duplicatesModal.classList.remove('open');
});
duplicatesModal.addEventListener('click', (e) => {
  if (e.target === duplicatesModal) duplicatesModal.classList.remove('open');
});
deleteSelectedBtn.addEventListener('click', deleteSelectedDuplicates);

// Cleaned titles textarea
const cleanedTitlesText = document.getElementById('cleaned-titles-text');
document.getElementById('copy-cleaned-btn').addEventListener('click', () => {
  cleanedTitlesText.select();
  navigator.clipboard.writeText(cleanedTitlesText.value).then(() => {
    const btn = document.getElementById('copy-cleaned-btn');
    btn.textContent = 'Copied!';
    setTimeout(() => btn.textContent = 'Copy', 1500);
  });
});

async function loadCleanedTitles() {
  try {
    const titles = await api('/tracks/cleaned-titles');
    cleanedTitlesText.value = titles.join('\n');
  } catch (err) {
    console.error('Failed to load cleaned titles:', err);
  }
}

async function loadDuplicates() {
  duplicatesModal.classList.add('open');
  duplicatesList.innerHTML = '<div class="empty-msg"><span class="spinner"></span> Scanning...</div>';
  deleteSelectedBtn.disabled = true;
  duplicatesSummary.textContent = '';
  try {
    const res = await api('/tracks/duplicates');
    renderDuplicates(res.groups);
  } catch (err) {
    duplicatesList.innerHTML = `<div class="empty-msg" style="color:#d44">${esc(err.message)}</div>`;
  }
}

function renderDuplicates(groups) {
  if (!groups || !groups.length) {
    duplicatesList.innerHTML = '<div class="empty-msg">No duplicates found.</div>';
    deleteSelectedBtn.disabled = true;
    duplicatesSummary.textContent = '';
    return;
  }

  let html = '';
  groups.forEach((g, gi) => {
    html += `<div class="dup-group"><div class="dup-group-header"><strong>${esc(g.key)}</strong> <span class="dup-count">${g.count} items</span></div>`;
    g.tracks.forEach(t => {
      html += `
      <label class="dup-item">
        <input type="checkbox" class="dup-checkbox" data-video-id="${escAttr(t.videoId)}">
        <span class="dup-item-title">${esc(t.title)}</span>
        <span class="dup-item-meta">${esc(t.author)} · ${fmtDuration(t.duration)} · ${esc(t.createdAt ? t.createdAt.slice(0, 10) : '')}</span>
      </label>`;
    });
    html += '</div>';
  });

  duplicatesList.innerHTML = html;
  updateDeleteButton();

  // Delegate checkbox changes
  duplicatesList.querySelectorAll('.dup-checkbox').forEach(cb => {
    cb.addEventListener('change', updateDeleteButton);
  });
}

function updateDeleteButton() {
  const checked = duplicatesList.querySelectorAll('.dup-checkbox:checked');
  deleteSelectedBtn.disabled = checked.length === 0;
  duplicatesSummary.textContent = checked.length ? `${checked.length} selected` : '';
}

async function deleteSelectedDuplicates() {
  const checked = duplicatesList.querySelectorAll('.dup-checkbox:checked');
  const ids = Array.from(checked).map(cb => cb.dataset.videoId);
  if (!ids.length) return;
  if (!confirm(`Delete ${ids.length} duplicate(s)?`)) return;

  deleteSelectedBtn.disabled = true;
  deleteSelectedBtn.textContent = 'Deleting...';
  try {
    const res = await api('/tracks/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ video_ids: ids }),
    });
    // Remove deleted items from the modal
    ids.forEach(vid => {
      const cb = duplicatesList.querySelector(`[data-video-id="${vid}"]`);
      if (cb) cb.closest('.dup-item').remove();
    });
    // Remove empty groups
    duplicatesList.querySelectorAll('.dup-group').forEach(group => {
      if (!group.querySelector('.dup-item')) group.remove();
    });
    if (!duplicatesList.querySelector('.dup-group')) {
      duplicatesList.innerHTML = '<div class="empty-msg">No duplicates found.</div>';
    }
    updateDeleteButton();
    refreshStats();
    refreshTracks();
  } catch (err) {
    alert('Delete failed: ' + err.message);
  } finally {
    deleteSelectedBtn.textContent = 'Delete Selected';
  }
}

// Initial load
poll();
loadCleanedTitles();
// What paints a batch that survived a reload or a GrabbyTube restart; the 1s
// tick then keeps the panel live on its own deadline.
pollTunesterStatus();
// Refresh every 5 seconds
setInterval(poll, 5000);