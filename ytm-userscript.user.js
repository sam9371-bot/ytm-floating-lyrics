// ==UserScript==
// @name         YT Music 即時懸浮歌詞 (Floating PiP Lyrics)
// @namespace    https://github.com/local/ytm-floating-lyrics
// @version      1.3.0
// @description  在 YouTube Music 即時顯示同步動態歌詞，支援系統級永遠置頂懸浮視窗 (Document Picture-in-Picture)、網頁內拖曳浮窗與 bridge.py 同步輸出。
// @match        https://music.youtube.com/*
// @grant        GM_xmlhttpRequest
// @connect      localhost
// @connect      127.0.0.1
// @connect      lrclib.net
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // Trusted-Types-safe DOM builder (music.youtube.com forbids raw HTML strings)
  function h(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'style' && v && typeof v === 'object') {
          Object.assign(node.style, v);
        } else if (k === 'class') {
          node.className = v;
        } else if (k === 'text') {
          node.textContent = v;
        } else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (v !== undefined && v !== null && v !== false) {
          node.setAttribute(k, v === true ? '' : String(v));
        }
      }
    }
    if (Array.isArray(children)) {
      for (const c of children) {
        if (c === null || c === undefined || c === false) continue;
        node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      }
    } else if (children !== undefined && children !== null && children !== false) {
      node.appendChild(typeof children === 'string' ? document.createTextNode(children) : children);
    }
    return node;
  }

  const LRCLIB_BASE = 'https://lrclib.net';
  const BRIDGE_URL = 'http://localhost:9876';
  const PREFS_KEY = 'ytm_pip_lyrics_prefs_v1';
  const CACHE_KEY = 'ytm_pip_lyrics_cache_v1';
  const MAX_LOCAL_CACHE = 80;

  // In-memory lyrics cache (key -> { list, candId })
  const lyricsCache = new Map();

  // Persistent compact cache (key -> single best candidate)
  function loadPersistentCache() {
    try {
      const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || '[]');
      if (Array.isArray(raw)) return raw;
    } catch {}
    return [];
  }

  function getPersistentCandidate(key) {
    const entries = loadPersistentCache();
    const hit = entries.find((e) => e && e.k === key && e.c);
    return hit ? hit.c : null;
  }

  function savePersistentCandidate(key, cand) {
    if (!key || !cand || (!cand.syncedLyrics && !cand.plainLyrics)) return;
    try {
      const compact = {
        id: cand.id,
        trackName: cand.trackName,
        artistName: cand.artistName,
        duration: cand.duration,
        syncedLyrics: cand.syncedLyrics || null,
        plainLyrics: cand.syncedLyrics ? null : (cand.plainLyrics || null),
        instrumental: Boolean(cand.instrumental),
      };
      const entries = loadPersistentCache().filter((e) => e && e.k !== key);
      entries.push({ k: key, c: compact });
      while (entries.length > MAX_LOCAL_CACHE) entries.shift();
      localStorage.setItem(CACHE_KEY, JSON.stringify(entries));
    } catch {}
  }

  function removePersistentCandidate(key) {
    try {
      const entries = loadPersistentCache().filter((e) => e && e.k !== key);
      localStorage.setItem(CACHE_KEY, JSON.stringify(entries));
    } catch {}
  }

  const state = {
    trackKey: '',
    title: '',
    artist: '',
    album: '',
    artwork: '',
    videoId: '',
    duration: 0,
    prevTrackDuration: 0,
    fetchedForDuration: 0,
    currentTime: 0,
    paused: true,
    timeSource: 'video', // 'video' | 'clock' | 'slider'
    lastDomSec: -1,
    lastDomPerf: 0,
    lastTimeAdvancePerf: 0,

    lyrics: [],
    lyricsType: 'none', // 'synced' | 'plain' | 'none'
    status: 'idle', // 'idle' | 'searching' | 'synced' | 'plain' | 'not_found' | 'error'
    rawLrc: '',
    candidates: [],
    activeCandidateId: null,
    activeIndex: -1,
    offset: 0,
    fetchSeq: 0,
    pendingSettleTimer: null,
    pendingRetryTimer: null,
    durationRescoreDoneFor: '',
    lastSearchMs: 0,
    prefetchedKey: '',

    display: 'focus', // 'single' | 'focus' | 'scroll'
    fontSize: 21,
    bridgeEnabled: true,

    pipWin: null,
    pipUI: null,
    overlayEl: null,
    overlayUI: null,
    overlayOpen: false,
    fabBtn: null,
    lastBridgePush: 0,
    lastTrackSent: '',
    boundVideo: null,
    observerBound: false,
  };

  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    if (typeof saved.display === 'string') state.display = saved.display;
    if (typeof saved.fontSize === 'number') state.fontSize = Math.max(14, Math.min(38, saved.fontSize));
    if (typeof saved.bridgeEnabled === 'boolean') state.bridgeEnabled = saved.bridgeEnabled;
  } catch {}

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({
        display: state.display,
        fontSize: state.fontSize,
        bridgeEnabled: state.bridgeEnabled,
      }));
    } catch {}
  }

  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  // ---------- LRC Parser & LRCLIB Fetcher ----------
  function parseLrc(raw) {
    if (!raw || typeof raw !== 'string') return { lines: [], type: 'none' };
    const lines = [];
    let fileOffset = 0;
    const timeTagRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    const wordTagRe = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;
    const offsetRe = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
    let hasTimestamp = false;

    for (const rawLine of raw.replace(/\r/g, '').split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const offMatch = trimmed.match(offsetRe);
      if (offMatch) {
        fileOffset = parseInt(offMatch[1], 10) / 1000;
        continue;
      }
      timeTagRe.lastIndex = 0;
      const isMetaTag = /^\[[a-z]{1,8}:.*\]$/i.test(trimmed) && !timeTagRe.test(trimmed);
      if (isMetaTag) continue;
      timeTagRe.lastIndex = 0;

      const times = [];
      let m;
      while ((m = timeTagRe.exec(trimmed)) !== null) {
        const min = parseInt(m[1], 10);
        const sec = parseInt(m[2], 10);
        const fracStr = m[3] || '0';
        times.push(min * 60 + sec + parseInt(fracStr, 10) / Math.pow(10, fracStr.length));
      }
      if (times.length > 0) {
        hasTimestamp = true;
        const text = trimmed.replace(timeTagRe, '').replace(wordTagRe, '').trim();
        for (const t of times) lines.push({ time: Math.max(0, t + fileOffset), text: text || '♪' });
      } else {
        lines.push({ time: null, text: trimmed });
      }
    }
    if (hasTimestamp) {
      return { lines: lines.filter((l) => l.time !== null).sort((a, b) => a.time - b.time), type: 'synced' };
    }
    return lines.length > 0 ? { lines, type: 'plain' } : { lines: [], type: 'none' };
  }

  function cleanText(s) {
    if (!s) return '';
    return s
      .replace(/（[^）]*(official|mv|music video|audio|lyric|lyrics|live|ver\.?|官方|歌詞|動態|完整版|高清|4k|hd)[^）]*）/gi, '')
      .replace(/\([^)]*(official|mv|music video|audio|lyric|lyrics|live|ver\.?|feat\.?|ft\.?|prod\.?|官方|歌詞|動態|完整版|高清|4k|hd)[^)]*\)/gi, '')
      .replace(/\[[^\]]*(official|mv|music video|audio|lyric|lyrics|live|ver\.?|feat\.?|ft\.?|官方|歌詞|動態|完整版|高清|4k|hd)[^\]]*\]/gi, '')
      .replace(/【[^】]*】/g, '')
      .replace(/\b(feat\.?|ft\.?)\s+.+$/i, '')
      .replace(/\s*-\s*Topic$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function makeTrackKey(title, artist) {
    const t = (title || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const a = (artist || '').trim().toLowerCase().replace(/\s+/g, ' ');
    return `${t}|${a}`;
  }

  function httpGetJson(url, timeoutMs = 2200, externalSignal = null) {
    // Prefer native fetch() for HTTP/2 multiplexing, gzip/brotli & instant AbortController!
    const tryFetch = () => new Promise((resolve, reject) => {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      let aborted = false;
      const onExtAbort = () => { aborted = true; if (ctrl) ctrl.abort(); };
      if (externalSignal) {
        if (externalSignal.aborted) return reject(new Error('Aborted'));
        externalSignal.addEventListener('abort', onExtAbort, { once: true });
      }
      const timer = setTimeout(() => { aborted = true; if (ctrl) ctrl.abort(); }, timeoutMs);
      fetch(url, {
        headers: { 'Lrclib-Client': 'YTM-Floating-Lyrics-Userscript/1.3' },
        signal: ctrl ? ctrl.signal : undefined,
        cache: 'force-cache',
      })
        .then((r) => {
          if (r.status === 404) return Promise.reject(new Error('HTTP 404'));
          if (!r.ok) return Promise.reject(new Error(`HTTP ${r.status}`));
          return r.json();
        })
        .then(resolve)
        .catch((err) => reject(aborted ? new Error('Timeout') : err))
        .finally(() => {
          clearTimeout(timer);
          if (externalSignal) externalSignal.removeEventListener('abort', onExtAbort);
        });
    });

    const tryGM = () => new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') return reject(new Error('No GM'));
      const req = GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: timeoutMs,
        headers: { 'Lrclib-Client': 'YTM-Floating-Lyrics-Userscript/1.3' },
        onload: (res) => {
          if (res.status >= 200 && res.status < 300) {
            try { resolve(JSON.parse(res.responseText)); } catch (e) { reject(e); }
          } else {
            reject(new Error(`HTTP ${res.status}`));
          }
        },
        onerror: () => reject(new Error('Network error')),
        ontimeout: () => reject(new Error('Timeout')),
      });
      if (externalSignal && req && typeof req.abort === 'function') {
        externalSignal.addEventListener('abort', () => { try { req.abort(); } catch {} }, { once: true });
      }
    });

    return tryFetch().catch((err) => {
      // Only fall back to GM_xmlhttpRequest for transport/CORS failures, not 404/abort/timeout
      const msg = err && err.message || '';
      if (msg === 'HTTP 404' || msg === 'Timeout' || msg === 'Aborted' || (externalSignal && externalSignal.aborted)) {
        throw err;
      }
      return tryGM();
    });
  }

  function scoreCandidate(cand, tt, ta, dur) {
    let score = cand.syncedLyrics ? 100 : cand.plainLyrics ? 20 : 0;
    if (cand.instrumental) score -= 50;
    const ct = (cand.trackName || '').toLowerCase();
    const ca = (cand.artistName || '').toLowerCase();
    tt = (tt || '').toLowerCase();
    ta = (ta || '').toLowerCase();
    if (tt && ct === tt) score += 45;
    else if (tt && (ct.includes(tt) || tt.includes(ct))) score += 22;
    if (ta && ca === ta) score += 35;
    else if (ta && (ca.includes(ta) || ta.includes(ca))) score += 18;
    if (dur > 0 && cand.duration > 0) {
      const diff = Math.abs(cand.duration - dur);
      if (diff <= 2) score += 45;
      else if (diff <= 5) score += 32;
      else if (diff <= 10) score += 16;
      else if (diff > 25) score -= 30;
    }
    return score;
  }

  // ---------- Authoritative Active Video + DOM Clock Reader ----------
  function parseClockSeconds(str) {
    if (!str) return null;
    const parts = str.trim().split(':').map((n) => parseInt(n, 10));
    if (parts.some((n) => !Number.isFinite(n))) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return null;
  }

  function readTimeInfoDom() {
    const node = document.querySelector('ytmusic-player-bar .time-info.ytmusic-player-bar')
      || document.querySelector('ytmusic-player-bar .time-info');
    if (!node) return null;
    const m = (node.textContent || '').match(/(\d+:\d{2}(?::\d{2})?)\s*\/\s*(\d+:\d{2}(?::\d{2})?)/);
    if (!m) return null;
    const cur = parseClockSeconds(m[1]);
    const dur = parseClockSeconds(m[2]);
    return (cur !== null && dur !== null && dur > 0) ? { cur, dur } : null;
  }

  function readSliderDom() {
    const slider = document.querySelector('ytmusic-player-bar #progress-bar');
    if (!slider) return null;
    const valAttr = slider.getAttribute('aria-valuenow');
    const maxAttr = slider.getAttribute('aria-valuemax');
    const val = Number(valAttr !== null ? valAttr : slider.value);
    const max = Number(maxAttr !== null ? maxAttr : slider.max);
    if (Number.isFinite(val) && Number.isFinite(max) && max > 0) {
      return { cur: val, dur: max };
    }
    return null;
  }

  function getVideoEl() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) return null;
    if (videos.length === 1) return videos[0];

    let best = null;
    let bestScore = -1;
    for (const v of videos) {
      let score = 0;
      if (v.closest('#movie_player')) score += 20;
      if (v.classList.contains('html5-main-video')) score += 10;
      if (Number.isFinite(v.duration) && v.duration > 0) score += 30;
      if (v.readyState >= 2) score += 15;
      if (!v.paused && !v.ended) score += 45;
      if (v.currentTime > 0) score += 10;
      if (v.src || v.currentSrc) score += 5;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function getDomPlayingHint() {
    const btn = document.querySelector('#play-pause-button');
    if (!btn) return null;
    const label = `${btn.getAttribute('title') || ''} ${btn.getAttribute('aria-label') || ''}`.toLowerCase();
    if (!label.trim()) return null;
    // When playing, button says "Pause" / "暫停" / "一時停止"
    if (label.includes('pause') || label.includes('暫停') || label.includes('停止')) return true;
    if (label.includes('play') || label.includes('播放') || label.includes('再生')) return false;
    return null;
  }

  function readLivePlayback() {
    const now = performance.now();
    const video = getVideoEl();
    const tInfo = readTimeInfoDom();
    const slider = readSliderDom();
    const domClock = tInfo || slider;

    const vValid = video && Number.isFinite(video.currentTime);
    const vCur = vValid ? video.currentTime : null;
    const vDur = (video && Number.isFinite(video.duration) && video.duration > 0) ? video.duration : 0;

    const hintPlaying = getDomPlayingHint();
    const vPaused = video ? Boolean(video.paused) : true;
    const paused = hintPlaying !== null ? !hintPlaying : vPaused;

    let cur = vCur !== null ? vCur : 0;
    let dur = vDur;
    let source = 'video';

    if (domClock) {
      const videoLooksStale = (
        vCur === null
        || Math.abs(vCur - domClock.cur) > 2.0
        || (vDur <= 0 && domClock.dur > 0)
        || (vDur > 0 && domClock.dur > 0 && Math.abs(vDur - domClock.dur) > 3)
        || (!paused && vCur === 0 && domClock.cur >= 1)
      );

      if (Math.abs(domClock.cur - state.lastDomSec) >= 0.5) {
        state.lastDomSec = domClock.cur;
        state.lastDomPerf = now;
        state.lastTimeAdvancePerf = now;
      } else if (domClock.cur < state.lastDomSec) {
        state.lastDomSec = domClock.cur;
        state.lastDomPerf = now;
      }

      if (videoLooksStale) {
        // Interpolate smoothly from whole-second DOM clock when playing
        const elapsed = (!paused && state.lastDomPerf > 0) ? Math.min(1.15, (now - state.lastDomPerf) / 1000) : 0;
        cur = Math.min(domClock.dur, domClock.cur + elapsed);
        dur = domClock.dur;
        source = tInfo ? 'clock' : 'slider';
      }
    }

    return { cur, dur, paused, source, video };
  }

  function refreshLivePlayback() {
    const p = readLivePlayback();
    state.currentTime = p.cur;
    if (p.dur > 0) state.duration = p.dur;
    state.paused = p.paused;
    state.timeSource = p.source;
    return p;
  }

  function isAdPlaying() {
    const mp = document.querySelector('#movie_player');
    if (mp && (mp.classList.contains('ad-showing') || mp.classList.contains('ad-interrupting'))) {
      return true;
    }
    return false;
  }

  function readTrackMeta() {
    const ms = navigator.mediaSession && navigator.mediaSession.metadata;
    const titleBar = document.querySelector('ytmusic-player-bar .title.ytmusic-player-bar');
    const bylineBar = document.querySelector('ytmusic-player-bar .byline.ytmusic-player-bar');
    const imgBar = document.querySelector('ytmusic-player-bar img.image');

    // Prioritize ytmusic-player-bar DOM because mediaSession.metadata can lag on SPA track changes
    const domTitle = titleBar ? titleBar.textContent.trim() : '';
    const domArtist = bylineBar ? (bylineBar.textContent || '').split('•')[0].trim() : '';

    const title = domTitle || (ms && ms.title ? ms.title.trim() : '');
    const artist = domTitle
      ? (domArtist || (ms && ms.artist ? ms.artist.trim() : ''))
      : (ms && ms.artist ? ms.artist.trim() : '');

    let album = (ms && ms.album) || '';
    if (!album && bylineBar) {
      const parts = (bylineBar.textContent || '').split('•');
      if (parts.length >= 2) album = parts[1].trim();
    }

    let artwork = '';
    if (imgBar && imgBar.src && imgBar.src.startsWith('http')) {
      artwork = imgBar.src;
    } else if (ms && ms.artwork && ms.artwork.length > 0) {
      artwork = ms.artwork[ms.artwork.length - 1].src || '';
    }

    let videoId = '';
    try {
      const u = new URL(location.href);
      videoId = u.searchParams.get('v') || '';
    } catch {}

    const pb = readLivePlayback();
    return {
      title,
      artist,
      album,
      artwork,
      videoId,
      currentTime: pb.cur,
      duration: pb.dur,
      paused: pb.paused,
      source: pb.source,
    };
  }

  // ---------- Fast Raced Lyrics Fetch (< 3s hard budget!) ----------
  async function fetchLyrics(rawTitle, rawArtist, duration, options = {}) {
    const { force = false } = options;
    const tStart = performance.now();
    const key = makeTrackKey(rawTitle, rawArtist);
    const title = cleanText(rawTitle) || rawTitle;
    const artist = cleanText(rawArtist) || rawArtist;
    if (!title) return;

    if (force) {
      lyricsCache.delete(key);
      removePersistentCandidate(key);
    }

    // 1. Instant hit from in-memory cache (< 10ms)
    if (!force && lyricsCache.has(key)) {
      const cached = lyricsCache.get(key);
      if (cached && cached.list && cached.list.length > 0) {
        const sorted = [...cached.list].sort(
          (a, b) => scoreCandidate(b, title, artist, duration) - scoreCandidate(a, title, artist, duration)
        );
        state.candidates = sorted;
        state.fetchedForDuration = duration || 0;
        const chosen = sorted.find((c) => c.id === cached.candId && (duration <= 0 || !c.duration || Math.abs(c.duration - duration) <= 5)) || sorted[0];
        state.lastSearchMs = Math.round(performance.now() - tStart);
        applyCandidate(chosen);
        return;
      }
    }

    // 2. Instant hit from persistent localStorage cache (< 20ms!)
    if (!force) {
      const persisted = getPersistentCandidate(key);
      if (persisted && (duration <= 0 || !persisted.duration || Math.abs(persisted.duration - duration) <= 6)) {
        state.candidates = [persisted];
        state.fetchedForDuration = duration || 0;
        lyricsCache.set(key, { list: [persisted], candId: persisted.id });
        state.lastSearchMs = Math.round(performance.now() - tStart);
        applyCandidate(persisted);
        return;
      }
    }

    const seq = ++state.fetchSeq;
    state.status = 'searching';
    state.fetchedForDuration = duration || 0;
    syncAllViews(false);

    // AbortController cancels slow leftover requests once a great synced hit arrives
    const raceCtrl = typeof AbortController === 'function' ? new AbortController() : null;
    const HARD_BUDGET_MS = 2700;
    const budgetTimer = setTimeout(() => { if (raceCtrl) raceCtrl.abort(); }, HARD_BUDGET_MS);

    const map = new Map();
    let appliedSynced = false;
    let appliedAny = false;
    let hadNetworkError = false;

    const addAndRank = (arr) => {
      if (!Array.isArray(arr)) return;
      for (const c of arr) {
        if (c && (c.syncedLyrics || c.plainLyrics || c.instrumental) && !map.has(c.id)) {
          map.set(c.id, c);
        }
      }
      refreshLivePlayback();
      const scoringDur = state.duration > 0 ? state.duration : duration;
      state.fetchedForDuration = scoringDur || 0;
      const list = Array.from(map.values()).sort(
        (a, b) => scoreCandidate(b, title, artist, scoringDur) - scoreCandidate(a, title, artist, scoringDur)
      );
      state.candidates = list;
      return { list, scoringDur };
    };

    const maybeApplyNow = (arr, fromExact = false) => {
      if (seq !== state.fetchSeq || state.trackKey !== key) return;
      const res = addAndRank(arr);
      if (!res || res.list.length === 0) return;
      const best = res.list[0];

      // Immediately show the first synced match (typically /api/get in ~0.5-0.8s!)
      if (best.syncedLyrics && (!appliedSynced || fromExact)) {
        const shouldSwitch = !appliedSynced || (
          fromExact && res.scoringDur > 0 && best.duration && Math.abs(best.duration - res.scoringDur) <= 4
        );
        if (shouldSwitch) {
          appliedSynced = true;
          appliedAny = true;
          state.lastSearchMs = Math.round(performance.now() - tStart);
          lyricsCache.set(key, { list: res.list, candId: best.id });
          savePersistentCandidate(key, best);
          applyCandidate(best);
          // Exact /api/get match with close duration -> abort the heavy 400KB search immediately!
          if (fromExact && raceCtrl) raceCtrl.abort();
        }
      } else if (!appliedAny && best.plainLyrics) {
        // Keep searching briefly for synced lyrics, only render plain at end if nothing better arrives
        state.candidates = res.list;
      }
    };

    // Round 1: Race the tiny /api/get (~18KB, fastest!) + structured /api/search in parallel
    const round1 = [];
    if (artist && duration > 0) {
      const p = new URLSearchParams({
        track_name: title,
        artist_name: artist,
        duration: String(Math.round(duration)),
      });
      round1.push(httpGetJson(`${LRCLIB_BASE}/api/get?${p}`, 2000, raceCtrl?.signal).then((r) => {
        if (r && r.id) maybeApplyNow([r], true);
      }).catch((e) => {
        const m = e && e.message || '';
        if (m !== 'HTTP 404' && m !== 'Aborted' && m !== 'Timeout') hadNetworkError = true;
      }));
    }

    if (artist) {
      const p = new URLSearchParams({ track_name: title, artist_name: artist });
      round1.push(httpGetJson(`${LRCLIB_BASE}/api/search?${p}`, 2400, raceCtrl?.signal).then((arr) => {
        maybeApplyNow(arr, false);
      }).catch((e) => {
        const m = e && e.message || '';
        if (m !== 'HTTP 404' && m !== 'Aborted' && m !== 'Timeout') hadNetworkError = true;
      }));
    } else {
      round1.push(httpGetJson(`${LRCLIB_BASE}/api/search?q=${encodeURIComponent(title)}`, 2400, raceCtrl?.signal).then((arr) => {
        maybeApplyNow(arr, false);
      }).catch((e) => {
        const m = e && e.message || '';
        if (m !== 'HTTP 404' && m !== 'Aborted' && m !== 'Timeout') hadNetworkError = true;
      }));
    }

    await Promise.allSettled(round1);
    clearTimeout(budgetTimer);
    if (seq !== state.fetchSeq || state.trackKey !== key) return;

    // Only run a quick single fallback query if we still have zero synced lyrics AND budget remains
    const remainingMs = HARD_BUDGET_MS - (performance.now() - tStart);
    if (!appliedSynced && artist && remainingMs >= 700) {
      try {
        const arr = await httpGetJson(`${LRCLIB_BASE}/api/search?q=${encodeURIComponent(title)}`, Math.min(1500, Math.round(remainingMs)));
        if (seq !== state.fetchSeq || state.trackKey !== key) return;
        maybeApplyNow(arr, false);
      } catch (e) {
        const m = e && e.message || '';
        if (m !== 'HTTP 404' && m !== 'Timeout') hadNetworkError = true;
      }
    }

    if (seq !== state.fetchSeq || state.trackKey !== key) return;

    // Finalize if not already applied as synced
    if (!appliedSynced) {
      const list = state.candidates;
      if (list.length > 0) {
        state.lastSearchMs = Math.round(performance.now() - tStart);
        lyricsCache.set(key, { list, candId: list[0].id });
        savePersistentCandidate(key, list[0]);
        applyCandidate(list[0]);
      } else {
        state.lyrics = [];
        state.lyricsType = 'none';
        state.rawLrc = '';
        state.activeCandidateId = null;
        state.activeIndex = -1;
        state.lastSearchMs = Math.round(performance.now() - tStart);
        state.status = hadNetworkError ? 'error' : 'not_found';
        syncAllViews(true);
      }
    } else if (state.candidates.length > 1) {
      // Refresh candidate list in cache so 換詞 works without disturbing displayed lyrics
      lyricsCache.set(key, { list: state.candidates, candId: state.activeCandidateId });
      syncAllViews(false);
    }
  }

  // Silently warm cache for the next queued song ~25s before current song ends -> 0ms track switch!
  function maybePrefetchNextTrack() {
    if (state.status !== 'synced' || state.duration <= 0) return;
    const remaining = state.duration - state.currentTime;
    if (remaining > 28 || remaining < 3) return;

    const currentItem = document.querySelector('ytmusic-player-queue-item[selected]');
    const nextItem = currentItem && currentItem.nextElementSibling;
    if (!nextItem) return;

    const tEl = nextItem.querySelector('.song-title');
    const aEl = nextItem.querySelector('.byline');
    const nextTitle = tEl ? tEl.textContent.trim() : '';
    const nextArtist = aEl ? (aEl.textContent || '').split('•')[0].trim() : '';
    if (!nextTitle) return;

    const nextKey = makeTrackKey(nextTitle, nextArtist);
    if (nextKey === state.prefetchedKey || lyricsCache.has(nextKey) || getPersistentCandidate(nextKey)) return;
    state.prefetchedKey = nextKey;

    const cleanT = cleanText(nextTitle) || nextTitle;
    const cleanA = cleanText(nextArtist) || nextArtist;
    const p = cleanA
      ? new URLSearchParams({ track_name: cleanT, artist_name: cleanA })
      : new URLSearchParams({ q: cleanT });

    httpGetJson(`${LRCLIB_BASE}/api/search?${p}`, 2500).then((arr) => {
      if (!Array.isArray(arr) || arr.length === 0) return;
      const list = arr.filter((c) => c && (c.syncedLyrics || c.plainLyrics || c.instrumental))
        .sort((a, b) => scoreCandidate(b, cleanT, cleanA, 0) - scoreCandidate(a, cleanT, cleanA, 0));
      if (list.length > 0) {
        lyricsCache.set(nextKey, { list, candId: list[0].id });
        savePersistentCandidate(nextKey, list[0]);
      }
    }).catch(() => {});
  }

  function applyCandidate(cand) {
    if (!cand) return;
    state.activeCandidateId = cand.id;
    state.offset = 0;
    state.activeIndex = -1;

    if (cand.syncedLyrics) {
      state.rawLrc = cand.syncedLyrics;
      const p = parseLrc(cand.syncedLyrics);
      state.lyrics = p.lines;
      state.lyricsType = p.type;
      state.status = p.type === 'synced' ? 'synced' : 'plain';
    } else if (cand.plainLyrics) {
      state.rawLrc = cand.plainLyrics;
      const p = parseLrc(cand.plainLyrics);
      state.lyrics = p.lines;
      state.lyricsType = 'plain';
      state.status = 'plain';
    } else {
      state.rawLrc = '[00:00.00] ♪ 純音樂 / Instrumental ♪';
      state.lyrics = [{ time: 0, text: '♪ 純音樂 / Instrumental ♪' }];
      state.lyricsType = 'synced';
      state.status = 'synced';
    }

    const existing = lyricsCache.get(state.trackKey);
    if (existing) existing.candId = cand.id;
    savePersistentCandidate(state.trackKey, cand);

    // Force immediate clock refresh right when lyrics arrive
    state.lastDomSec = -1;
    refreshLivePlayback();
    state.lastTrackSent = '';
    syncAllViews(true);
    pushToBridge(true);
  }

  function cycleCandidate() {
    if (state.candidates.length <= 1) return;
    const idx = state.candidates.findIndex((c) => c.id === state.activeCandidateId);
    const next = state.candidates[(idx + 1) % state.candidates.length];
    applyCandidate(next);
  }

  function forceResyncCurrentTrack() {
    const meta = readTrackMeta();
    if (!meta.title) return;
    state.trackKey = makeTrackKey(meta.title, meta.artist);
    state.title = meta.title;
    state.artist = meta.artist;
    state.album = meta.album;
    state.artwork = meta.artwork || state.artwork;
    state.videoId = meta.videoId;
    state.currentTime = meta.currentTime;
    state.duration = meta.duration;
    state.paused = meta.paused;
    state.timeSource = meta.source;
    state.durationRescoreDoneFor = '';
    state.lastDomSec = -1;
    fetchLyrics(meta.title, meta.artist, meta.duration, { force: true });
  }

  function seekYtm(sec) {
    const video = getVideoEl();
    if (!video || !Number.isFinite(sec)) return;
    const max = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : sec;
    video.currentTime = Math.max(0, Math.min(max, sec));
    state.currentTime = video.currentTime;
    state.lastDomSec = Math.floor(video.currentTime);
    state.lastDomPerf = performance.now();
    syncAllViews(false);
  }

  function togglePlayYtm() {
    const btn = document.querySelector('#play-pause-button');
    if (btn) btn.click();
    else {
      const v = getVideoEl();
      if (v) v.paused ? v.play() : v.pause();
    }
  }

  // ---------- Bridge Sync ----------
  function pushToBridge(force = false) {
    if (!state.bridgeEnabled || typeof GM_xmlhttpRequest !== 'function' || !state.title) return;
    const now = Date.now();
    if (!force && now - state.lastBridgePush < 450) return;
    state.lastBridgePush = now;

    const sendLyrics = state.lastTrackSent !== `${state.trackKey}|${state.activeCandidateId}`;
    const payload = {
      title: state.title,
      artist: state.artist,
      album: state.album,
      artwork: state.artwork,
      videoId: state.videoId,
      duration: state.duration,
      currentTime: state.currentTime,
      paused: state.paused,
      lyrics: sendLyrics ? (state.rawLrc || '') : undefined,
    };
    if (sendLyrics) state.lastTrackSent = `${state.trackKey}|${state.activeCandidateId}`;

    GM_xmlhttpRequest({
      method: 'POST',
      url: `${BRIDGE_URL}/update`,
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify(payload),
      timeout: 1200,
      onload: (res) => {
        if (res.status >= 200 && res.status < 300 && res.responseText) {
          try {
            const j = JSON.parse(res.responseText);
            if (Array.isArray(j.commands)) {
              for (const cmd of j.commands) {
                if (!cmd || !cmd.type) continue;
                if (cmd.type === 'toggle') togglePlayYtm();
                else if (cmd.type === 'seek' && typeof cmd.time === 'number') seekYtm(cmd.time);
                else if (cmd.type === 'prev') {
                  const b = document.querySelector('.previous-button.ytmusic-player-bar');
                  if (b) b.click();
                } else if (cmd.type === 'next') {
                  const b = document.querySelector('.next-button.ytmusic-player-bar');
                  if (b) b.click();
                }
              }
            }
          } catch {}
        }
      },
      onerror: () => {},
      ontimeout: () => {},
    });
  }

  // ---------- Lyrics Window Builder ----------
  function buildLyricsStyles(doc) {
    const css = `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      html, body {
        width: 100%; height: 100%; overflow: hidden;
        background: #0a0a10; color: #f8f9fc;
        font-family: "Inter", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", system-ui, sans-serif;
        user-select: none;
      }
      .ytm-ly-root {
        position: relative; width: 100%; height: 100%;
        display: flex; flex-direction: column;
        padding: 10px 14px 10px; gap: 6px;
        overflow: hidden; background: #0b0b12;
      }
      .ytm-ly-bg {
        position: absolute; inset: -25%; z-index: 0; pointer-events: none;
        background-size: cover; background-position: center;
        filter: blur(50px) saturate(1.45) brightness(0.32);
        transition: background-image 0.6s ease;
      }
      .ytm-ly-dim {
        position: absolute; inset: 0; z-index: 0; pointer-events: none;
        background: radial-gradient(ellipse at 50% 42%, rgba(255,79,112,0.16), rgba(9,9,14,0.88));
      }
      .ytm-ly-head, .ytm-ly-stage, .ytm-ly-prog-row, .ytm-ly-bar {
        position: relative; z-index: 1;
      }
      .ytm-ly-head {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        opacity: 0.82; cursor: move;
      }
      .ytm-ly-meta { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
      .ytm-ly-art { width: 26px; height: 26px; border-radius: 6px; object-fit: cover; flex-shrink: 0; display: none; }
      .ytm-ly-titles { min-width: 0; }
      .ytm-ly-t { font-size: 12px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ytm-ly-a { font-size: 10.5px; color: rgba(255,255,255,0.62); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ytm-ly-badge {
        font-size: 9.5px; font-weight: 700; padding: 2px 6px; border-radius: 999px;
        border: 1px solid rgba(255,255,255,0.16); color: rgba(255,255,255,0.75); white-space: nowrap;
      }
      .ytm-ly-badge.synced { color: #6ee7b7; border-color: rgba(52,211,153,0.38); }
      .ytm-ly-badge.searching { color: #fde68a; border-color: rgba(251,191,36,0.38); }
      .ytm-ly-stage {
        flex: 1; min-height: 0; display: flex; flex-direction: column;
        align-items: center; justify-content: center; text-align: center;
        gap: 7px; overflow: hidden; position: relative;
      }
      .ytm-ly-prev, .ytm-ly-next {
        font-size: calc(var(--ly-size, 21px) * 0.66);
        color: rgba(255,255,255,0.48); line-height: 1.35;
        max-width: 96%; overflow: hidden; text-overflow: ellipsis;
        display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical;
      }
      .ytm-ly-curr {
        font-size: calc(var(--ly-size, 21px) * 1.14);
        font-weight: 800; line-height: 1.36; color: #fff;
        text-shadow: 0 0 24px rgba(255,79,112,0.5), 0 2px 10px rgba(0,0,0,0.55);
        max-width: 98%; word-break: break-word;
      }
      .ytm-ly-scroll {
        display: none; position: relative; width: 100%; height: 100%; overflow-y: auto;
        padding: 34% 6px 40%; scrollbar-width: none;
      }
      .ytm-ly-scroll::-webkit-scrollbar { display: none; }
      .ytm-ly-sline {
        font-size: calc(var(--ly-size, 21px) * 0.86);
        font-weight: 600; color: rgba(255,255,255,0.42);
        padding: 4px 8px; border-radius: 8px; cursor: pointer;
        line-height: 1.4; transition: color 0.2s, transform 0.25s;
      }
      .ytm-ly-sline:hover { color: rgba(255,255,255,0.78); }
      .ytm-ly-sline.active {
        color: #fff; font-weight: 800; transform: scale(1.04);
        text-shadow: 0 0 20px rgba(255,79,112,0.55);
      }
      .ytm-ly-stage[data-mode="single"] .ytm-ly-prev,
      .ytm-ly-stage[data-mode="single"] .ytm-ly-next { display: none; }
      .ytm-ly-stage[data-mode="scroll"] .ytm-ly-prev,
      .ytm-ly-stage[data-mode="scroll"] .ytm-ly-curr,
      .ytm-ly-stage[data-mode="scroll"] .ytm-ly-next { display: none; }
      .ytm-ly-stage[data-mode="scroll"] .ytm-ly-scroll { display: block; }
      .ytm-ly-prog-row {
        display: flex; align-items: center; gap: 7px; flex-shrink: 0;
      }
      .ytm-ly-clock {
        font-size: 9.5px; font-family: ui-monospace, monospace;
        color: rgba(255,255,255,0.58); font-variant-numeric: tabular-nums;
        min-width: 28px;
      }
      .ytm-ly-clock.r { text-align: right; }
      .ytm-ly-prog {
        flex: 1; height: 3px; border-radius: 999px; background: rgba(255,255,255,0.14);
        overflow: hidden;
      }
      .ytm-ly-progfill {
        height: 100%; width: 0%; background: linear-gradient(90deg, #ff4f70, #ff8a65);
      }
      .ytm-ly-bar {
        display: flex; align-items: center; justify-content: space-between; gap: 6px;
        opacity: 0.45; transition: opacity 0.2s; flex-shrink: 0;
      }
      .ytm-ly-root:hover .ytm-ly-bar, .ytm-ly-root:hover .ytm-ly-head { opacity: 1; }
      .ytm-ly-grp { display: flex; align-items: center; gap: 4px; }
      .ytm-ly-btn {
        border: 1px solid rgba(255,255,255,0.14);
        background: rgba(255,255,255,0.08);
        color: #fff; font: inherit; font-size: 11px; font-weight: 600;
        padding: 3px 8px; border-radius: 999px; cursor: pointer;
      }
      .ytm-ly-btn:hover { background: rgba(255,255,255,0.18); }
      .ytm-ly-off { font-size: 10px; font-family: ui-monospace, monospace; opacity: 0.85; padding: 0 2px; }
    `;
    const style = doc.createElement('style');
    style.textContent = css;
    return style;
  }

  function createLyricsUI(doc, labelText, onClose) {
    const bg = h('div', { class: 'ytm-ly-bg' });
    const dim = h('div', { class: 'ytm-ly-dim' });
    const art = h('img', { class: 'ytm-ly-art', alt: '' });
    const titleEl = h('div', { class: 'ytm-ly-t', text: state.title || '等待 YouTube Music 播放…' });
    const artistEl = h('div', { class: 'ytm-ly-a', text: state.artist || '' });
    const badgeEl = h('span', { class: 'ytm-ly-badge', text: labelText });
    const closeBtn = onClose ? h('button', { class: 'ytm-ly-btn', text: '×', onClick: onClose }) : null;

    const head = h('div', { class: 'ytm-ly-head' }, [
      h('div', { class: 'ytm-ly-meta' }, [art, h('div', { class: 'ytm-ly-titles' }, [titleEl, artistEl])]),
      badgeEl,
      closeBtn,
    ]);

    const prevEl = h('div', { class: 'ytm-ly-prev' });
    const currEl = h('div', { class: 'ytm-ly-curr', text: '♪' });
    const nextEl = h('div', { class: 'ytm-ly-next' });
    const scrollEl = h('div', { class: 'ytm-ly-scroll' });
    const stage = h('div', { class: 'ytm-ly-stage', 'data-mode': state.display }, [prevEl, currEl, nextEl, scrollEl]);

    const tCurr = h('span', { class: 'ytm-ly-clock', text: '0:00' });
    const progFill = h('div', { class: 'ytm-ly-progfill' });
    const prog = h('div', { class: 'ytm-ly-prog' }, [progFill]);
    const tDur = h('span', { class: 'ytm-ly-clock r', text: '0:00' });
    const progRow = h('div', { class: 'ytm-ly-prog-row' }, [tCurr, prog, tDur]);

    const playBtn = h('button', { class: 'ytm-ly-btn', text: state.paused ? '▶' : '⏸', onClick: togglePlayYtm });
    const modeBtn = h('button', {
      class: 'ytm-ly-btn',
      text: '視圖',
      onClick: () => {
        const order = ['single', 'focus', 'scroll'];
        state.display = order[(order.indexOf(state.display) + 1) % order.length];
        savePrefs();
        syncAllViews(true);
      },
    });
    const candBtn = h('button', { class: 'ytm-ly-btn', text: '換詞', title: '切換其他歌詞版本', onClick: cycleCandidate });
    const resyncBtn = h('button', { class: 'ytm-ly-btn', text: '↻', title: '強制重新抓取並同步目前歌曲歌詞', onClick: forceResyncCurrentTrack });

    const offVal = h('span', { class: 'ytm-ly-off', text: '0.0s' });
    const bar = h('div', { class: 'ytm-ly-bar' }, [
      h('div', { class: 'ytm-ly-grp' }, [playBtn, modeBtn, candBtn, resyncBtn]),
      h('div', { class: 'ytm-ly-grp' }, [
        h('button', { class: 'ytm-ly-btn', text: '-', onClick: () => { state.offset = Math.round((state.offset - 0.2) * 10) / 10; syncAllViews(true); } }),
        offVal,
        h('button', { class: 'ytm-ly-btn', text: '+', onClick: () => { state.offset = Math.round((state.offset + 0.2) * 10) / 10; syncAllViews(true); } }),
        h('button', { class: 'ytm-ly-btn', text: 'A-', onClick: () => { state.fontSize = Math.max(14, state.fontSize - 2); savePrefs(); syncAllViews(true); } }),
        h('button', { class: 'ytm-ly-btn', text: 'A+', onClick: () => { state.fontSize = Math.min(38, state.fontSize + 2); savePrefs(); syncAllViews(true); } }),
      ]),
    ]);

    const root = h('div', { class: 'ytm-ly-root' }, [bg, dim, head, stage, progRow, bar]);
    return {
      doc, root, head, bg, art, titleEl, artistEl, badgeEl, stage,
      prevEl, currEl, nextEl, scrollEl, progFill, tCurr, tDur,
      playBtn, offVal, candBtn, baseLabel: labelText, builtForKey: '',
    };
  }

  function findActiveIdx() {
    if (state.lyricsType !== 'synced' || state.lyrics.length === 0) return -1;
    const eff = state.currentTime + state.offset;
    let lo = 0, hi = state.lyrics.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (state.lyrics[mid].time <= eff) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }

  function renderUI(ui, forceRebuild = false) {
    if (!ui) return;
    ui.root.style.setProperty('--ly-size', `${state.fontSize}px`);
    ui.stage.dataset.mode = state.display;
    ui.titleEl.textContent = state.title || '等待 YouTube Music 播放…';
    ui.artistEl.textContent = state.artist || '';

    if (state.artwork) {
      if (ui.art.src !== state.artwork) ui.art.src = state.artwork;
      ui.art.style.display = 'block';
      ui.bg.style.backgroundImage = `url("${state.artwork}")`;
    } else {
      ui.art.style.display = 'none';
      ui.bg.style.backgroundImage = 'none';
    }

    const firstTime = state.lyrics.length > 0 && state.lyrics[0].time !== null ? fmtTime(state.lyrics[0].time) : '-';
    const msText = state.lastSearchMs > 0 ? `${(state.lastSearchMs / 1000).toFixed(2)}s` : '-';
    ui.badgeEl.title = `來源:${state.timeSource} | 搜尋耗時:${msText} | 進度:${fmtTime(state.currentTime)}/${fmtTime(state.duration)} | 首句:${firstTime} | 句數:${state.lyrics.length}`;

    if (state.status === 'searching') {
      ui.badgeEl.textContent = '搜尋歌詞中…';
      ui.badgeEl.className = 'ytm-ly-badge searching';
    } else if (state.status === 'synced') {
      ui.badgeEl.textContent = `SYNCED · ${state.lyrics.length}`;
      ui.badgeEl.className = 'ytm-ly-badge synced';
    } else if (state.status === 'plain') {
      ui.badgeEl.textContent = 'PLAIN';
      ui.badgeEl.className = 'ytm-ly-badge';
    } else if (state.status === 'not_found') {
      ui.badgeEl.textContent = '無歌詞';
      ui.badgeEl.className = 'ytm-ly-badge';
    } else if (state.status === 'error') {
      ui.badgeEl.textContent = '連線失敗';
      ui.badgeEl.className = 'ytm-ly-badge';
    } else {
      ui.badgeEl.textContent = ui.baseLabel;
      ui.badgeEl.className = 'ytm-ly-badge';
    }

    ui.playBtn.textContent = state.paused ? '▶' : '⏸';
    ui.offVal.textContent = `${state.offset > 0 ? '+' : ''}${state.offset.toFixed(1)}s`;
    ui.candBtn.style.display = state.candidates.length > 1 ? 'inline-block' : 'none';

    ui.tCurr.textContent = fmtTime(state.currentTime);
    ui.tDur.textContent = fmtTime(state.duration);
    const pct = state.duration > 0 ? Math.max(0, Math.min(100, (state.currentTime / state.duration) * 100)) : 0;
    ui.progFill.style.width = `${pct}%`;

    const buildKey = `${state.trackKey}|${state.activeCandidateId}|${state.lyrics.length}`;
    if (forceRebuild || ui.builtForKey !== buildKey) {
      ui.builtForKey = buildKey;
      while (ui.scrollEl.firstChild) ui.scrollEl.removeChild(ui.scrollEl.firstChild);
      for (const line of state.lyrics) {
        const div = ui.doc.createElement('div');
        div.className = 'ytm-ly-sline';
        div.textContent = line.text;
        div.addEventListener('click', () => {
          if (line.time !== null) seekYtm(Math.max(0, line.time - state.offset));
        });
        ui.scrollEl.appendChild(div);
      }
      if (state.display === 'scroll') ui.scrollEl.scrollTop = 0;
    }

    const idx = findActiveIdx();
    let currTxt = '♪';
    if (idx >= 0) {
      currTxt = state.lyrics[idx].text;
    } else if (state.lyrics.length > 0) {
      currTxt = state.lyricsType === 'plain' ? state.lyrics[0].text : '♪';
    } else if (state.status === 'searching') {
      currTxt = '搜尋歌詞中…';
    } else if (state.status === 'not_found') {
      currTxt = '找不到此歌曲的歌詞';
    } else if (state.status === 'error') {
      currTxt = '歌詞連線失敗（可點 ↻ 重試）';
    }

    const prevTxt = idx > 0 ? state.lyrics[idx - 1].text : '';
    const nextTxt = idx >= 0 && idx + 1 < state.lyrics.length
      ? state.lyrics[idx + 1].text
      : (idx === -1 && state.lyrics[0] ? state.lyrics[0].text : '');

    if (ui.prevEl.textContent !== prevTxt) ui.prevEl.textContent = prevTxt;
    if (ui.currEl.textContent !== currTxt) ui.currEl.textContent = currTxt;
    if (ui.nextEl.textContent !== nextTxt) ui.nextEl.textContent = nextTxt;

    if (state.display === 'scroll') {
      const ch = ui.scrollEl.children;
      for (let i = 0; i < ch.length; i++) ch[i].classList.toggle('active', i === idx);
      if (forceRebuild || idx !== state.activeIndex) {
        if (idx >= 0 && ch[idx]) {
          const target = ch[idx];
          ui.scrollEl.scrollTo({
            top: target.offsetTop - ui.scrollEl.clientHeight / 2 + target.clientHeight / 2,
            behavior: forceRebuild ? 'auto' : 'smooth',
          });
        }
      }
    }
  }

  function syncAllViews(force = false) {
    renderUI(state.pipUI, force);
    renderUI(state.overlayUI, force);
    state.activeIndex = findActiveIdx();
  }

  // ---------- Open PiP or In-Page Overlay ----------
  async function openFloatingLyrics() {
    if (state.pipWin && !state.pipWin.closed) {
      state.pipWin.close();
      return;
    }

    if ('documentPictureInPicture' in window) {
      try {
        const win = await window.documentPictureInPicture.requestWindow({ width: 455, height: 225 });
        state.pipWin = win;
        win.document.head.appendChild(buildLyricsStyles(win.document));
        const ui = createLyricsUI(win.document, '置頂 PiP', null);
        win.document.body.appendChild(ui.root);
        state.pipUI = ui;
        win.addEventListener('pagehide', () => {
          state.pipWin = null;
          state.pipUI = null;
          updateFabLabel();
        });
        refreshLivePlayback();
        syncAllViews(true);
        updateFabLabel();
        return;
      } catch (e) {
        console.warn('[YTM Lyrics] Document PiP unavailable, falling back to overlay:', e);
      }
    }

    toggleOverlay();
  }

  function toggleOverlay() {
    if (state.overlayEl) {
      state.overlayEl.remove();
      state.overlayEl = null;
      state.overlayUI = null;
      state.overlayOpen = false;
      updateFabLabel();
      return;
    }
    if (!document.getElementById('ytm-ly-inpage-style')) {
      const s = buildLyricsStyles(document);
      s.id = 'ytm-ly-inpage-style';
      document.head.appendChild(s);
    }
    const ui = createLyricsUI(document, '浮動視窗', () => toggleOverlay());
    const wrap = h('div', {
      style: {
        position: 'fixed',
        right: '24px',
        bottom: '104px',
        width: '430px',
        height: '205px',
        borderRadius: '16px',
        overflow: 'hidden',
        border: '1px solid rgba(255,255,255,0.18)',
        boxShadow: '0 18px 48px rgba(0,0,0,0.65)',
        zIndex: '2147483640',
        resize: 'both',
      },
    }, [ui.root]);

    let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
    ui.head.addEventListener('pointerdown', (e) => {
      if (e.target.tagName === 'BUTTON') return;
      dragging = true;
      const rect = wrap.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY;
      ox = rect.left; oy = rect.top;
      ui.head.setPointerCapture(e.pointerId);
    });
    ui.head.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      wrap.style.left = `${Math.max(8, ox + (e.clientX - sx))}px`;
      wrap.style.top = `${Math.max(8, oy + (e.clientY - sy))}px`;
      wrap.style.right = 'auto';
      wrap.style.bottom = 'auto';
    });
    ui.head.addEventListener('pointerup', () => { dragging = false; });

    document.body.appendChild(wrap);
    state.overlayEl = wrap;
    state.overlayUI = ui;
    state.overlayOpen = true;
    refreshLivePlayback();
    syncAllViews(true);
    updateFabLabel();
  }

  function updateFabLabel() {
    if (!state.fabBtn) return;
    const open = Boolean((state.pipWin && !state.pipWin.closed) || state.overlayOpen);
    state.fabBtn.textContent = open ? '♪ 關閉歌詞' : '♪ 懸浮歌詞';
  }

  function mountFab() {
    if (state.fabBtn && document.body.contains(state.fabBtn)) return;
    const btn = h('button', {
      text: '♪ 懸浮歌詞',
      title: '開啟永遠置頂的即時動態歌詞視窗（Shift+點擊切換頁內浮窗）',
      style: {
        position: 'fixed',
        right: '20px',
        bottom: '84px',
        zIndex: '2147483630',
        padding: '8px 14px',
        borderRadius: '999px',
        border: '1px solid rgba(255,255,255,0.2)',
        background: 'rgba(20, 20, 28, 0.88)',
        color: '#fff',
        fontFamily: 'system-ui, "Noto Sans TC", sans-serif',
        fontSize: '12.5px',
        fontWeight: '700',
        cursor: 'pointer',
        backdropFilter: 'blur(12px)',
        boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
      },
      onClick: (e) => {
        if (e.shiftKey) toggleOverlay();
        else openFloatingLyrics();
      },
    });
    document.body.appendChild(btn);
    state.fabBtn = btn;
  }

  // ---------- Event Binding for Zero-Lag Sync ----------
  function bindVideoEvents() {
    const video = getVideoEl();
    if (!video || video === state.boundVideo) return;
    state.boundVideo = video;

    const onSync = () => {
      refreshLivePlayback();
      syncAllViews(false);
    };
    const onTrackSignal = () => checkTrackState();

    video.addEventListener('timeupdate', onSync);
    video.addEventListener('seeked', () => {
      state.lastDomSec = -1;
      refreshLivePlayback();
      syncAllViews(true);
    });
    video.addEventListener('play', onSync);
    video.addEventListener('pause', onSync);
    video.addEventListener('loadedmetadata', onTrackSignal);
    video.addEventListener('durationchange', onTrackSignal);
  }

  function bindPlayerBarObserver() {
    if (state.observerBound) return;
    const bar = document.querySelector('ytmusic-player-bar');
    if (!bar) return;
    state.observerBound = true;
    let queued = false;
    const obs = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      setTimeout(() => {
        queued = false;
        checkTrackState();
      }, 60);
    });
    obs.observe(bar, { childList: true, subtree: true, characterData: true });
  }

  // ---------- Smart Track Transition Handler ----------
  function scheduleLyricsFetch(key, title, artist, initialDur) {
    clearTimeout(state.pendingSettleTimer);

    // Instant cache hit (memory or localStorage) -> 0ms wait!
    if (lyricsCache.has(key) || getPersistentCandidate(key)) {
      fetchLyrics(title, artist, initialDur);
      return;
    }

    let attempts = 0;
    const tryStart = () => {
      if (state.trackKey !== key) return;
      refreshLivePlayback();
      const dur = state.duration;
      const looksStale = (
        dur <= 0
        || (state.prevTrackDuration > 0 && Math.abs(dur - state.prevTrackDuration) < 0.8 && state.currentTime < 2.0)
      );
      if (looksStale && attempts < 2) {
        attempts++;
        state.pendingSettleTimer = setTimeout(tryStart, 110);
        return;
      }
      fetchLyrics(title, artist, dur);
    };

    // Crisp 40ms debounce for title+artist DOM settling
    state.pendingSettleTimer = setTimeout(tryStart, 40);
  }

  function maybeRescoreOnRealDuration() {
    if (state.status !== 'synced' && state.status !== 'plain') return;
    if (state.duration <= 0 || state.candidates.length === 0) return;
    if (state.durationRescoreDoneFor === state.trackKey) return;

    const diffFromFetched = Math.abs(state.duration - state.fetchedForDuration);
    if (state.fetchedForDuration > 0 && diffFromFetched <= 3) return;

    state.durationRescoreDoneFor = state.trackKey;
    const title = cleanText(state.title) || state.title;
    const artist = cleanText(state.artist) || state.artist;
    const sorted = [...state.candidates].sort(
      (a, b) => scoreCandidate(b, title, artist, state.duration) - scoreCandidate(a, title, artist, state.duration)
    );
    state.candidates = sorted;

    const best = sorted[0];
    const bestMatchesDur = !best.duration || Math.abs(best.duration - state.duration) <= 8;
    if (best.id !== state.activeCandidateId) {
      applyCandidate(best);
    } else if (!bestMatchesDur && state.fetchedForDuration > 0) {
      fetchLyrics(state.title, state.artist, state.duration, { force: true });
    }
  }

  function checkTrackState() {
    mountFab();
    bindVideoEvents();
    bindPlayerBarObserver();

    if (isAdPlaying()) return;

    const prevDurationBeforeUpdate = state.duration;
    const meta = readTrackMeta();
    state.currentTime = meta.currentTime;
    state.duration = meta.duration;
    state.paused = meta.paused;
    state.timeSource = meta.source;
    if (meta.artwork) state.artwork = meta.artwork;
    if (meta.videoId) state.videoId = meta.videoId;

    const newKey = makeTrackKey(meta.title, meta.artist);
    if (meta.title && newKey !== state.trackKey) {
      if (state.trackKey && (state.fetchedForDuration > 0 || prevDurationBeforeUpdate > 0)) {
        state.prevTrackDuration = state.fetchedForDuration || prevDurationBeforeUpdate;
      }

      clearTimeout(state.pendingSettleTimer);
      clearTimeout(state.pendingRetryTimer);
      state.fetchSeq++;

      state.trackKey = newKey;
      state.title = meta.title;
      state.artist = meta.artist;
      state.album = meta.album;
      state.lyrics = [];
      state.lyricsType = 'none';
      state.status = 'searching';
      state.rawLrc = '';
      state.candidates = [];
      state.activeCandidateId = null;
      state.activeIndex = -1;
      state.offset = 0;
      state.durationRescoreDoneFor = '';
      state.lastTrackSent = '';
      state.lastDomSec = -1;
      state.lastDomPerf = 0;

      syncAllViews(true);
      scheduleLyricsFetch(newKey, meta.title, meta.artist, meta.duration);
      pushToBridge(true);
    } else {
      maybeRescoreOnRealDuration();
      maybePrefetchNextTrack();
      syncAllViews(false);
      pushToBridge(false);
    }
  }

  setInterval(checkTrackState, 160);
})();
