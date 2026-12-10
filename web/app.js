/* driftwatch dashboard: plain browser JS, no build step, no inline handlers.
 * Wire contract: src/shared/protocol.ts (HTTP API, SSE frames, glob filter). */
(function () {
  'use strict';

  var MAX_FEED = 500;
  var FILTER_DEBOUNCE_MS = 300;
  var RETRY_MS = 3000;
  var TIME_REFRESH_MS = 15000;

  var STATUS_LABELS = {
    connecting: 'Connecting',
    live: 'Live',
    reconnecting: 'Reconnecting'
  };

  function $(id) {
    return document.getElementById(id);
  }

  var dom = {
    root: $('root-name'),
    status: $('status'),
    countCreated: $('count-created'),
    countModified: $('count-modified'),
    countDeleted: $('count-deleted'),
    filter: $('filter'),
    pause: $('pause'),
    clear: $('clear'),
    feed: $('feed'),
    feedEmpty: $('feed-empty'),
    files: $('files'),
    filesEmpty: $('files-empty'),
    fileCount: $('file-count'),
    fileBytes: $('file-bytes')
  };

  var state = {
    files: new Map(),        // path -> { size, mtime }
    lastSeenId: 0,           // newest event id already reflected (or buffered)
    paused: false,
    buffer: [],              // events received while paused
    counts: { created: 0, modified: 0, deleted: 0 },
    filter: '',
    source: null,            // current EventSource
    epoch: 0,                // bumped per connection, ignores stale sources
    retryTimer: 0,
    snapshotSeq: 0,
    renderQueued: false,
    loadError: false
  };

  /* ---------- helpers ---------- */

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function parseJson(text) {
    try {
      return JSON.parse(text);
    } catch (err) {
      return null;
    }
  }

  function formatBytes(n) {
    if (n === null || n === undefined) return '';
    if (n < 1024) return n + ' B';
    var units = ['KB', 'MB', 'GB', 'TB'];
    var v = n / 1024;
    var i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return v.toFixed(v < 10 ? 1 : 0) + ' ' + units[i];
  }

  function relTime(iso) {
    var t = Date.parse(iso);
    if (isNaN(t)) return '';
    var s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return s + 's ago';
    var m = Math.round(s / 60);
    if (m < 60) return m + 'm ago';
    var h = Math.round(m / 60);
    if (h < 48) return h + 'h ago';
    return Math.round(h / 24) + 'd ago';
  }

  // Same simple glob as globToRegExp() in src/shared/protocol.ts:
  // `*` = any chars except "/", `**` = any chars, `?` = one char.
  function globToRegExp(glob) {
    var re = '';
    for (var i = 0; i < glob.length; i++) {
      var c = glob.charAt(i);
      if (c === '*') {
        if (glob.charAt(i + 1) === '*') {
          re += '.*';
          i++;
          if (glob.charAt(i + 1) === '/') i++;
        } else {
          re += '[^/]*';
        }
      } else if (c === '?') {
        re += '[^/]';
      } else {
        re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      }
    }
    return new RegExp('^' + re + '$');
  }

  /* ---------- status ---------- */

  function setStatus(kind) {
    dom.status.className = 'status status-' + kind;
    dom.status.textContent = STATUS_LABELS[kind] || kind;
  }

  /* ---------- feed ---------- */

  function syncFeedEmpty() {
    dom.feedEmpty.hidden = dom.feed.childElementCount > 0;
  }

  function addFeedRow(ev) {
    var li = el('li', 'feed-row');
    var badge = el('span', 'badge badge-' + ev.kind, ev.kind);
    var path = el('span', 'path', ev.path);
    var size = el('span', 'size', ev.kind === 'deleted' ? 'removed' : formatBytes(ev.size));
    var when = el('time', 'when', relTime(ev.at));
    when.setAttribute('datetime', ev.at);
    when.setAttribute('data-at', ev.at);
    li.appendChild(badge);
    li.appendChild(path);
    li.appendChild(size);
    li.appendChild(when);
    dom.feed.insertBefore(li, dom.feed.firstChild);
    while (dom.feed.childElementCount > MAX_FEED) {
      dom.feed.removeChild(dom.feed.lastElementChild);
    }
    syncFeedEmpty();
  }

  function refreshTimes() {
    var times = dom.feed.getElementsByTagName('time');
    for (var i = 0; i < times.length; i++) {
      times[i].textContent = relTime(times[i].getAttribute('data-at'));
    }
  }

  function clearFeed() {
    dom.feed.textContent = '';
    syncFeedEmpty();
  }

  /* ---------- tree / list ---------- */

  function scheduleRender() {
    if (state.renderQueued) return;
    state.renderQueued = true;
    var raf = window.requestAnimationFrame || function (cb) { return setTimeout(cb, 16); };
    raf(render);
  }

  function render() {
    state.renderQueued = false;
    var re = state.filter ? globToRegExp(state.filter) : null;
    var paths = [];
    var total = 0;
    state.files.forEach(function (f, p) {
      if (re && !re.test(p)) return;
      paths.push(p);
      total += f.size;
    });
    paths.sort();

    var frag = document.createDocumentFragment();
    for (var i = 0; i < paths.length; i++) {
      var f = state.files.get(paths[i]);
      var li = el('li', 'file-row');
      li.appendChild(el('span', 'file-path', paths[i]));
      li.appendChild(el('span', 'file-size', formatBytes(f.size)));
      frag.appendChild(li);
    }
    dom.files.textContent = '';
    dom.files.appendChild(frag);

    var noun = paths.length === 1 ? 'file' : 'files';
    dom.fileCount.textContent = paths.length + ' ' + noun + (re ? ' matching filter' : '');
    dom.fileBytes.textContent = formatBytes(total);

    if (state.loadError) {
      dom.filesEmpty.textContent = 'Could not load the file list.';
      dom.filesEmpty.hidden = false;
    } else if (paths.length === 0) {
      dom.filesEmpty.textContent = re ? 'No files match this filter.' : 'No files yet.';
      dom.filesEmpty.hidden = false;
    } else {
      dom.filesEmpty.hidden = true;
    }
  }

  /* ---------- counts / pause ---------- */

  function updateCounts() {
    dom.countCreated.textContent = String(state.counts.created);
    dom.countModified.textContent = String(state.counts.modified);
    dom.countDeleted.textContent = String(state.counts.deleted);
  }

  function updatePauseButton() {
    var n = state.buffer.length;
    dom.pause.setAttribute('aria-pressed', state.paused ? 'true' : 'false');
    if (state.paused) {
      dom.pause.textContent = n > 0 ? 'Resume (' + n + ' buffered)' : 'Resume';
    } else {
      dom.pause.textContent = 'Pause';
    }
  }

  function togglePause() {
    state.paused = !state.paused;
    if (!state.paused) {
      var buffered = state.buffer;
      state.buffer = [];
      for (var i = 0; i < buffered.length; i++) {
        apply(buffered[i]);
      }
    }
    updatePauseButton();
  }

  /* ---------- event handling ---------- */

  function apply(ev) {
    if (state.counts[ev.kind] !== undefined) {
      state.counts[ev.kind]++;
    }
    if (ev.kind === 'deleted') {
      state.files.delete(ev.path);
    } else {
      state.files.set(ev.path, { size: ev.size === null ? 0 : ev.size, mtime: ev.at });
    }
    addFeedRow(ev);
    updateCounts();
    scheduleRender();
  }

  function handleEvent(ev) {
    if (typeof ev.id !== 'number' || ev.id <= state.lastSeenId) return; // duplicate or replay
    state.lastSeenId = ev.id;
    if (state.paused) {
      state.buffer.push(ev);
      updatePauseButton();
      return;
    }
    apply(ev);
  }

  /* ---------- snapshot ---------- */

  function loadSnapshot() {
    var seq = ++state.snapshotSeq;
    return fetch('/api/snapshot', { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (snap) {
        if (seq !== state.snapshotSeq) return; // a newer load superseded this one
        state.loadError = false;
        state.files = new Map();
        for (var i = 0; i < snap.files.length; i++) {
          var f = snap.files[i];
          state.files.set(f.path, { size: f.size, mtime: f.mtime });
        }
        state.lastSeenId = snap.lastEventId;
        state.buffer = state.buffer.filter(function (ev) { return ev.id > snap.lastEventId; });
        dom.root.textContent = snap.root || 'driftwatch';
        document.title = (snap.root ? snap.root + ' - ' : '') + 'driftwatch';
        updatePauseButton();
        scheduleRender();
      })
      .catch(function () {
        if (seq !== state.snapshotSeq) return;
        state.loadError = true;
        scheduleRender();
      });
  }

  /* ---------- SSE connection ---------- */

  function connect() {
    clearTimeout(state.retryTimer);
    if (state.source) {
      state.source.close();
      state.source = null;
    }
    var epoch = ++state.epoch;
    setStatus('connecting');

    var url = '/api/events';
    if (state.filter) url += '?filter=' + encodeURIComponent(state.filter);
    var es = new EventSource(url);
    state.source = es;

    es.onopen = function () {
      if (epoch !== state.epoch) return;
      setStatus('live');
    };

    es.addEventListener('hello', function (e) {
      if (epoch !== state.epoch) return;
      var info = parseJson(e.data);
      // Event ids restart at 1 when the server restarts: resync the tree.
      if (info && typeof info.lastEventId === 'number' && info.lastEventId < state.lastSeenId) {
        loadSnapshot();
      }
    });

    es.addEventListener('change', function (e) {
      if (epoch !== state.epoch) return;
      var ev = parseJson(e.data);
      if (ev) handleEvent(ev);
    });

    es.onerror = function () {
      if (epoch !== state.epoch) return;
      setStatus('reconnecting');
      // The browser retries on its own unless the connection was closed outright.
      if (es.readyState === EventSource.CLOSED) {
        state.retryTimer = setTimeout(connect, RETRY_MS);
      }
    };
  }

  /* ---------- controls ---------- */

  var filterTimer = 0;

  function applyFilter() {
    var value = dom.filter.value.trim();
    if (value === state.filter) return;
    state.filter = value;
    connect();
    loadSnapshot().then(scheduleRender);
  }

  dom.filter.addEventListener('input', function () {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(applyFilter, FILTER_DEBOUNCE_MS);
  });

  dom.pause.addEventListener('click', togglePause);
  dom.clear.addEventListener('click', clearFeed);

  /* ---------- start ---------- */

  setStatus('connecting');
  updatePauseButton();
  syncFeedEmpty();
  loadSnapshot();
  connect();
  setInterval(refreshTimes, TIME_REFRESH_MS);
})();
