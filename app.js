import ieltsZh from './ielts-zh.js';
import { lessons } from './storage.js';
const mobile = matchMedia('(max-width:980px)');
const progress = document.querySelector('#progress');

const installed = new Set();
let audioURL;
function closeNav() {
  els.app.classList.add('sidebar-collapsed');
  els.toggleSidebarBtn.setAttribute('aria-expanded','false');
}
document.querySelector('#closeNav').onclick = closeNav;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {
  progress.textContent = '离线启动准备失败，请联网重试';
});

/**
 * English Listening Ultra-Low-Power Intensive Listening Player
 *
 * Low-power invariants:
 *  - No requestAnimationFrame, no setInterval polling.
 *  - Native <audio> timeupdate + O(log N) binary search for active cue & word.
 *  - Zero DOM updates when active cue index and active word index are unchanged.
 *  - Exact UTF-16 slicing via cue.text.slice(word.from, word.to).
 *  - Complete timer / AbortController / state teardown on every track switch.
 */

const JUMP_BREATH_MS = 180;
const LOOP_PAUSE_MS = 1000;
const SLIDER_STEPS = 1000;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const els = {
  app: document.getElementById('app'),
  sidebar: document.getElementById('sidebar'),
  toggleSidebarBtn: document.getElementById('toggleSidebarBtn'),
  catalogCount: document.getElementById('catalogCount'),
  catalogNav: document.getElementById('catalogNav'),
  trackTitle: document.getElementById('trackTitle'),
  trackMeta: document.getElementById('trackMeta'),
  modeStatus: document.getElementById('modeStatus'),
  cueCounter: document.getElementById('cueCounter'),
  scroller: document.getElementById('transcriptScroller'),
  transcriptList: document.getElementById('transcriptList'),
  audio: document.getElementById('audioEl'),
  currentTimeEl: document.getElementById('currentTimeEl'),
  durationEl: document.getElementById('durationEl'),
  progressSlider: document.getElementById('progressSlider'),
  prevCueBtn: document.getElementById('prevCueBtn'),
  playPauseBtn: document.getElementById('playPauseBtn'),
  playIcon: document.getElementById('playIcon'),
  pauseIcon: document.getElementById('pauseIcon'),
  playPauseLabel: document.getElementById('playPauseLabel'),
  nextCueBtn: document.getElementById('nextCueBtn'),
  blurToggleBtn: document.getElementById('blurToggleBtn'),
  loopToggleBtn: document.getElementById('loopToggleBtn'),
  speedBtns: Array.from(document.querySelectorAll('.speed-btn')),
};

const state = {
  trackByKey: new Map(),

  currentTrack: null,
  cues: [],           // [{ id, start, end, text, zh, words }]
  cueNodes: [],       // [{ el, wordEls }]
  duration: 0,

  activeCueIdx: -1,
  activeWordIdx: -1,
  lastTimeText: '',
  lastSliderVal: -1,

  isBlurAll: false,
  isLooping: false,
  loopCueIdx: -1,
  isInLoopPause: false,
  isScrubbing: false,
  playbackRate: 1,

  loadController: null,
  gapTimer: null,
  loopEndTimer: null,
  loopReplayTimer: null,
  loadSeq: 0,
};

/* ==========================================================================
   Formatting & Binary Search Utilities
   ========================================================================== */

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Binary search for the cue containing timestamp t: cue.start <= t < cue.end.
 * Returns -1 when t falls in a gap between cues.
 */
function findCueIndex(cues, t) {
  let lo = 0;
  let hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cues[mid];
    if (t < c.start) {
      hi = mid - 1;
    } else if (t >= c.end) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

/**
 * Binary search for the latest cue with cue.start <= t (used for Prev/Next in gaps).
 */
function findNearestCueAtOrBefore(cues, t) {
  let lo = 0;
  let hi = cues.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= t) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * Binary search for active word within a cue: word.start <= t < word.end.
 * Strict left-closed, right-open interval per data contract.
 */
function findWordIndex(words, t) {
  let lo = 0;
  let hi = words.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const w = words[mid];
    if (w.start === null || w.end === null) {
      // Untimed fallback: scan linearly around mid if ever encountered
      for (let i = 0; i < words.length; i++) {
        const item = words[i];
        if (item.start !== null && item.end !== null && t >= item.start && t < item.end) {
          return i;
        }
      }
      return -1;
    }
    if (t < w.start) {
      hi = mid - 1;
    } else if (t >= w.end) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

/**
 * Safe stop timestamp for single-sentence loop so the final syllable isn't clipped
 * and audio never bleeds into the next cue.
 */
function getCueStopTime(idx) {
  const cue = state.cues[idx];
  const next = state.cues[idx + 1];
  if (!next) {
    return Math.min(state.duration || cue.end, cue.end + 0.05);
  }
  const gap = Math.max(0, next.start - cue.end);
  return cue.end + Math.min(0.05, gap * 0.45);
}

/* ==========================================================================
   Timers & Teardown
   ========================================================================== */

function cancelLoopBoundary() {
  if (state.loopEndTimer !== null) {
    clearTimeout(state.loopEndTimer);
    state.loopEndTimer = null;
  }
}

function clearPendingTimers() {
  if (state.gapTimer !== null) {
    clearTimeout(state.gapTimer);
    state.gapTimer = null;
  }
  cancelLoopBoundary();
  if (state.loopReplayTimer !== null) {
    clearTimeout(state.loopReplayTimer);
    state.loopReplayTimer = null;
  }
  state.isInLoopPause = false;
}

function teardownTrackState() {
  clearPendingTimers();
  if (state.loadController) {
    state.loadController.abort();
    state.loadController = null;
  }
  els.audio.pause();
  els.audio.removeAttribute('src');
  els.audio.load();
  if (audioURL) URL.revokeObjectURL(audioURL);
  audioURL = null;

  state.cues = [];
  state.cueNodes = [];
  state.duration = 0;
  state.activeCueIdx = -1;
  state.activeWordIdx = -1;
  state.loopCueIdx = -1;
  state.lastTimeText = '';
  state.lastSliderVal = -1;
}

/* ==========================================================================
   Minimal-Diff DOM Highlighting
   ========================================================================== */

function scrollToCue(element) {
  const scroller = els.scroller;
  const cueBounds = element.getBoundingClientRect();
  const viewportTop = scroller.getBoundingClientRect().top + scroller.clientTop;
  const centerOffset = cueBounds.top - viewportTop + (cueBounds.height - scroller.clientHeight) / 2;
  scroller.scrollTo({
    top: scroller.scrollTop + centerOffset,
    behavior: reducedMotion.matches ? 'instant' : 'smooth',
  });
}

function setActiveHighlight(nextCueIdx, nextWordIdx, shouldScroll) {
  const cueChanged = nextCueIdx !== state.activeCueIdx;
  const wordChanged = cueChanged || nextWordIdx !== state.activeWordIdx;

  if (!cueChanged && !wordChanged) {
    return;
  }

  const nextNode = state.cueNodes[nextCueIdx];
  if (cueChanged && shouldScroll && nextNode) {
    scrollToCue(nextNode.el);
  }

  // Clear old word highlight
  if (state.activeCueIdx >= 0 && state.activeWordIdx >= 0) {
    const oldNode = state.cueNodes[state.activeCueIdx];
    const oldWordEl = oldNode && oldNode.wordEls[state.activeWordIdx];
    if (oldWordEl) oldWordEl.classList.remove('is-word-active');
  }

  // Update cue highlight only if cue index changed
  if (cueChanged) {
    if (state.activeCueIdx >= 0 && state.cueNodes[state.activeCueIdx]) {
      state.cueNodes[state.activeCueIdx].el.classList.remove('is-active');
    }
    if (nextNode) {
      nextNode.el.classList.add('is-active');
    }
    state.activeCueIdx = nextCueIdx;
    const total = state.cues.length;
    els.cueCounter.textContent = nextCueIdx >= 0 ? `${nextCueIdx + 1} / ${total}` : `0 / ${total}`;
  }

  // Apply new word highlight
  if (nextNode && nextWordIdx >= 0) {
    const newWordEl = nextNode.wordEls[nextWordIdx];
    if (newWordEl) newWordEl.classList.add('is-word-active');
  }
  state.activeWordIdx = nextWordIdx;
}

function updateProgressUI(t) {
  const timeText = formatTime(t);
  if (timeText !== state.lastTimeText) {
    els.currentTimeEl.textContent = timeText;
    state.lastTimeText = timeText;
  }
  if (!state.isScrubbing && state.duration > 0) {
    const val = Math.min(SLIDER_STEPS, Math.max(0, Math.round((t / state.duration) * SLIDER_STEPS)));
    if (val !== state.lastSliderVal) {
      els.progressSlider.value = String(val);
      state.lastSliderVal = val;
    }
  }
}

function updatePlayButtonUI(isPlaying) {
  els.playIcon.toggleAttribute('hidden', isPlaying);
  els.pauseIcon.toggleAttribute('hidden', !isPlaying);
  els.playPauseLabel.textContent = isPlaying ? '暂停' : '播放';
}

/* ==========================================================================
   Single-Sentence Loop Scheduler (One-Shot Timer, Zero Polling)
   ========================================================================== */

function scheduleLoopBoundaryIfNeeded() {
  cancelLoopBoundary();
  const audio = els.audio;
  if (!state.isLooping || state.loopCueIdx < 0 || audio.paused || state.isInLoopPause
      || audio.seeking || audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
    return;
  }
  const stopAt = getCueStopTime(state.loopCueIdx);
  const remainingSec = stopAt - audio.currentTime;
  if (remainingSec <= 0.01) {
    triggerLoopPauseAndReplay();
    return;
  }
  const delayMs = Math.max(20, Math.round((remainingSec / state.playbackRate) * 1000));
  // A seek or stall can leave the media clock behind the one-shot timer.
  state.loopEndTimer = setTimeout(scheduleLoopBoundaryIfNeeded, delayMs);
}

function triggerLoopPauseAndReplay() {
  if (!state.isLooping || state.loopCueIdx < 0) return;
  const targetIdx = state.loopCueIdx;
  const cue = state.cues[targetIdx];
  if (!cue) return;

  clearPendingTimers();
  state.isInLoopPause = true;
  els.audio.pause();
  // Keep active sentence highlighted during the 1s breath, clear word highlight
  setActiveHighlight(targetIdx, -1, false);
  updatePlayButtonUI(true); // Reflect active looping session

  state.loopReplayTimer = setTimeout(() => {
    state.loopReplayTimer = null;
    state.isInLoopPause = false;
    if (!state.isLooping || state.loopCueIdx !== targetIdx || !state.cues[targetIdx]) {
      updatePlayButtonUI(!els.audio.paused);
      return;
    }
    els.audio.currentTime = cue.start;
    els.audio.playbackRate = state.playbackRate;
    const p = els.audio.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
    scheduleLoopBoundaryIfNeeded();
  }, LOOP_PAUSE_MS);
}

/* ==========================================================================
   Navigation & Playback Controls
   ========================================================================== */

function jumpToCue(idx, { withBreath = true, autoPlay = true } = {}) {
  if (!state.cues.length) return;
  const clamped = Math.max(0, Math.min(state.cues.length - 1, idx));
  const cue = state.cues[clamped];

  clearPendingTimers();
  if (state.isLooping) {
    state.loopCueIdx = clamped;
  }

  // Immediate visual feedback without waiting for seeked
  setActiveHighlight(clamped, -1, true);
  updateProgressUI(cue.start);

  const wasPlaying = !els.audio.paused;
  els.audio.pause();
  els.audio.currentTime = cue.start;
  els.audio.playbackRate = state.playbackRate;

  if (!autoPlay) {
    updatePlayButtonUI(false);
    return;
  }

  if (!wasPlaying) {
    els.audio.play().catch(() => updatePlayButtonUI(false));
    return;
  }
  const delay = withBreath ? JUMP_BREATH_MS : 60;
  updatePlayButtonUI(true);
  state.gapTimer = setTimeout(() => {
    state.gapTimer = null;
    if (!state.cues[clamped]) return;
    const p = els.audio.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
    scheduleLoopBoundaryIfNeeded();
  }, delay);
}

function getReferenceCueIndex() {
  if (state.isLooping && state.loopCueIdx >= 0) return state.loopCueIdx;
  if (state.activeCueIdx >= 0) return state.activeCueIdx;
  return findNearestCueAtOrBefore(state.cues, els.audio.currentTime);
}

function goToPrevCue() {
  if (!state.cues.length) return;
  const cur = getReferenceCueIndex();
  const target = cur <= 0 ? 0 : cur - 1;
  jumpToCue(target, { withBreath: true, autoPlay: true });
}

function goToNextCue() {
  if (!state.cues.length) return;
  const cur = getReferenceCueIndex();
  const target = cur < 0 ? 0 : Math.min(state.cues.length - 1, cur + 1);
  jumpToCue(target, { withBreath: true, autoPlay: true });
}

function togglePlayPause() {
  if (!state.currentTrack || !state.cues.length) return;

  // If currently in the 1s loop breath or jump breath, pause cleanly
  if (state.isInLoopPause || state.gapTimer !== null) {
    clearPendingTimers();
    els.audio.pause();
    updatePlayButtonUI(false);
    return;
  }

  if (els.audio.paused) {
    els.audio.playbackRate = state.playbackRate;
    if (state.isLooping) {
      if (state.loopCueIdx < 0) {
        const ref = getReferenceCueIndex();
        state.loopCueIdx = ref >= 0 ? ref : 0;
      }
      const cue = state.cues[state.loopCueIdx];
      if (cue && (els.audio.currentTime < cue.start || els.audio.currentTime >= getCueStopTime(state.loopCueIdx))) {
        els.audio.currentTime = cue.start;
      }
    }
    const p = els.audio.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
    scheduleLoopBoundaryIfNeeded();
  } else {
    clearPendingTimers();
    els.audio.pause();
  }
}

function setBlurAll(nextVal) {
  state.isBlurAll = Boolean(nextVal);
  els.transcriptList.classList.toggle('is-blur-all', state.isBlurAll);
  els.blurToggleBtn.setAttribute('aria-pressed', String(state.isBlurAll));
}

function setLoopMode(nextVal) {
  state.isLooping = Boolean(nextVal);
  els.loopToggleBtn.setAttribute('aria-pressed', String(state.isLooping));
  els.modeStatus.hidden = !state.isLooping;

  if (state.isLooping) {
    const ref = getReferenceCueIndex();
    state.loopCueIdx = state.cues.length ? (ref >= 0 ? ref : 0) : -1;
    if (state.loopCueIdx >= 0 && state.activeCueIdx < 0) {
      setActiveHighlight(state.loopCueIdx, -1, false);
    }
    scheduleLoopBoundaryIfNeeded();
  } else {
    const wasInLoopPause = state.isInLoopPause;
    clearPendingTimers();
    state.loopCueIdx = -1;
    if (wasInLoopPause) {
      // Resume normal continuous playback smoothly if user turned off loop during pause
      const p = els.audio.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  }
}

function setPlaybackRate(rate) {
  state.playbackRate = rate;
  els.audio.playbackRate = rate;
  for (const btn of els.speedBtns) {
    const r = Number(btn.dataset.rate);
    btn.classList.toggle('is-active', r === rate);
  }
  scheduleLoopBoundaryIfNeeded();
}

/* ==========================================================================
   Transcript Rendering (Strict UTF-16 Slice)
   ========================================================================== */

function buildCueElement(cue, idx) {
  const item = document.createElement('div');
  item.className = 'cue-item';
  item.setAttribute('role', 'listitem');
  item.dataset.cueIdx = String(idx);

  const gutter = document.createElement('div');
  gutter.className = 'cue-gutter';

  const numEl = document.createElement('span');
  numEl.className = 'cue-num';
  numEl.textContent = String(cue.id).padStart(2, '0');

  const timeEl = document.createElement('span');
  timeEl.className = 'cue-time';
  timeEl.textContent = formatTime(cue.start);

  gutter.append(numEl, timeEl);

  const content = document.createElement('div');
  content.className = 'cue-content';

  const enP = document.createElement('p');
  enP.className = 'cue-en';

  const wordEls = [];
  const text = cue.text;
  let cursor = 0;

  for (let i = 0; i < cue.words.length; i++) {
    const w = cue.words[i];
    if (w.from > cursor) {
      enP.append(document.createTextNode(text.slice(cursor, w.from)));
    }
    const span = document.createElement('span');
    span.className = 'w-tok';
    // Strict UTF-16 slice per data contract
    span.textContent = text.slice(w.from, w.to);
    enP.append(span);
    wordEls.push(span);
    cursor = w.to;
  }
  if (cursor < text.length) {
    enP.append(document.createTextNode(text.slice(cursor)));
  }

  const zhP = document.createElement('p');
  zhP.className = 'cue-zh';
  zhP.textContent = cue.zh;

  content.append(enP);
  if (cue.zh) content.append(zhP);
  item.append(gutter, content);

  return { el: item, wordEls };
}

function renderTranscript(cues) {
  const frag = document.createDocumentFragment();
  const nodes = new Array(cues.length);
  for (let i = 0; i < cues.length; i++) {
    const node = buildCueElement(cues[i], i);
    nodes[i] = node;
    frag.append(node.el);
  }
  els.transcriptList.textContent = '';
  els.transcriptList.append(frag);
  state.cueNodes = nodes;
  els.scroller.scrollTop = 0;
}

/* ==========================================================================
   Track Loading (Always Starts From 00:00, No Progress Persistence)
   ========================================================================== */

function setControlsEnabled(enabled) {
  els.playPauseBtn.disabled = !enabled;
  els.prevCueBtn.disabled = !enabled;
  els.nextCueBtn.disabled = !enabled;
  els.progressSlider.disabled = !enabled;
}

const zhToggle = document.getElementById('zhToggle');
let showZh = localStorage.getItem('ielts-show-zh') !== 'off';
function syncZh() {
  zhToggle.setAttribute('aria-pressed', String(showZh));
  zhToggle.title = showZh ? '隐藏中文翻译' : '显示中文翻译';
  els.transcriptList.classList.toggle('hide-zh', !zhToggle.hidden && !showZh);
}
zhToggle.addEventListener('click', () => {
  showZh = !showZh;
  syncZh();
  localStorage.setItem('ielts-show-zh', showZh ? 'on' : 'off');
  const active = els.transcriptList.querySelector('.cue-item.is-active');
  if (active) scrollToCue(active);
});

async function loadTrack(trackKey) {
  const meta = state.trackByKey.get(trackKey);
  if (!meta) return;
  if (mobile.matches) closeNav();

  const mySeq = ++state.loadSeq;
  teardownTrackState();
  state.currentTrack = meta;
  zhToggle.hidden = true;
  syncZh();

  updateSelection();
  els.trackTitle.textContent = meta.title;
  els.trackMeta.textContent = `${meta.context} · 加载中…`;
  els.cueCounter.textContent = '0 / 0';
  els.currentTimeEl.textContent = '00:00';
  els.durationEl.textContent = formatTime(meta.duration);
  els.progressSlider.value = '0';
  setControlsEnabled(false);
  updatePlayButtonUI(false);

  els.transcriptList.innerHTML = '<div class="loading-state">正在加载字幕与音频…</div>';

  const controller = new AbortController();
  state.loadController = controller;

  try {
    let record = await lessons('get', trackKey).catch(() => null);
    if (!record && mySeq === state.loadSeq) {
      const read = async path => {
        const response = await fetch('./assets/' + path, {signal: controller.signal});
        if (response.status !== 200) throw Error('请联网后重试');
        return response;
      };
      const [audio, words] = await Promise.all([
        read(meta.paths.audio).then(response => response.arrayBuffer()),
        read(meta.paths.words).then(response => response.json()),
      ]);
      if (mySeq !== state.loadSeq) return;
      record = {audio, docs: {words}};
      lessons('put', record, trackKey).then(() => {
        installed.add(trackKey);
        progress.textContent = `本机已缓存 ${installed.size} 期`;
        showResults(false);
      }).catch(() => {
        progress.textContent = '缓存失败，请检查本机剩余空间';
      });
    }
    if (mySeq !== state.loadSeq) return;

    const {words: wordsDoc, subtitles: subs = [], translations = []} = record.docs;
    audioURL = URL.createObjectURL(new Blob([record.audio], {type:'audio/mpeg'}));
    // Keep translations independent of audio cached by older app versions.
    const lines = ieltsZh[meta.paths.words];
    const paired = lines?.length === wordsDoc.cues.length ? lines : null;
    zhToggle.hidden = !paired;
    syncZh();
    const zh = new Map(translations.map(row => [row.id, row.text]));
    const cues = wordsDoc.cues.map((cue, i) => ({
      ...cue, text: subs[i]?.text ?? cue.text, zh: paired?.[i] ?? zh.get(cue.id) ?? '',
    }));

    state.cues = cues;
    state.duration = wordsDoc.duration || meta.duration || 0;
    state.loopCueIdx = state.isLooping && cues.length ? 0 : -1;

    renderTranscript(cues);

    const count = wordsDoc.word_count ? ` · ${wordsDoc.word_count} 词` : '';
    els.trackMeta.textContent = `${meta.context} · ${cues.length} 句${count} · ${formatTime(state.duration)}`;
    els.cueCounter.textContent = `0 / ${cues.length}`;
    els.durationEl.textContent = formatTime(state.duration);
    setControlsEnabled(true);

    // Load paired compressed MP3 and start cleanly from 00:00
    els.audio.src = audioURL;
    els.audio.currentTime = 0;
    els.audio.playbackRate = state.playbackRate;

    const playPromise = els.audio.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => {
        // Browser autoplay policy may block until user interaction; controls remain ready
        updatePlayButtonUI(false);
      });
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    if (mySeq !== state.loadSeq) return;
    els.transcriptList.textContent = '本期加载失败，请联网后重试。';
    const retry = document.createElement('button');
    retry.className = 'ctrl-btn';
    retry.textContent = '重试';
    retry.onclick = () => loadTrack(trackKey);
    els.transcriptList.append(retry);
    els.trackMeta.textContent = `${meta.context} · 加载失败`;
  }
}

/* ==========================================================================
   Catalog Rendering (100% Dynamic — Supports Book 12 T5-T8 Automatically)
   ========================================================================== */

const series = document.querySelector('#series');
const group = document.querySelector('#group');
const statusFilter = document.querySelector('#status');
const search = document.querySelector('#search');
const mark = document.querySelector('#mark');
const listened = new Set(JSON.parse(localStorage.getItem('english-listened') || '[]'));
const ielts = '剑桥雅思';
const sources = [ielts + ' Section 2', ielts + ' Section 3', '6 Minute English', 'Witness History'];

function normalize(value) {
  return value.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
}

function updateSelection() {
  const key = state.currentTrack?.track;
  mark.hidden = !key;
  mark.textContent = listened.has(key) ? '✓ 已听' : '标为已听';
  mark.setAttribute('aria-pressed', String(listened.has(key)));
  mark.title = listened.has(key) ? '取消已听标记' : '标记当前节目为已听';
  for (const row of els.catalogNav.querySelectorAll('[data-track]')) {
    row.classList.toggle('is-active', row.dataset.track === key);
  }
}

function showResults(resetPosition = true) {
  const previous = els.catalogNav.scrollTop;
  const query = normalize(search.value);
  const frag = document.createDocumentFragment();
  let heading = '';
  let total = 0;
  let completed = 0;
  for (const item of state.trackByKey.values()) {
    if (series.value && item.series !== series.value) continue;
    if (group.value && item.group !== group.value) continue;
    if (query && !item.lookup.includes(query)) continue;
    const done = listened.has(item.track);
    total++;
    if (done) completed++;
    if (statusFilter.value === 'offline' && !installed.has(item.track)) continue;
    if (statusFilter.value !== 'offline' && statusFilter.value && statusFilter.value !== (done ? 'done' : 'new')) continue;
    if (heading !== item.heading) {
      heading = item.heading;
      const label = document.createElement('h3');
      label.textContent = heading;
      frag.append(label);
    }
    const row = document.createElement('button');
    row.className = 'section-btn' + (done ? ' listened' : '');
    row.dataset.track = item.track;
    row.classList.toggle('cached', installed.has(item.track));
    row.title = item.context + ' · ' + item.title;
    const name = document.createElement('span');
    name.textContent = (done ? '✓  ' : '') + item.label;
    const detail = document.createElement('span');
    detail.className = 'section-dur';
    detail.textContent = item.date ? item.date.slice(5) : formatTime(item.duration);
    row.append(name, detail);
    frag.append(row);
  }
  els.catalogCount.textContent = `已听 ${completed} / ${total}`;
  els.catalogNav.replaceChildren(frag);
  if (!els.catalogNav.childElementCount) {
    els.catalogNav.textContent = '没有匹配的节目，请调整筛选条件。';
  }
  els.catalogNav.scrollTop = resetPosition ? 0 : previous;
  updateSelection();
}

function selectSeries(value) {
  series.value = value;
  const groups = new Set();
  for (const item of state.trackByKey.values()) {
    if (value === item.series) groups.add(item.group);
  }
  group.replaceChildren(new Option(value.startsWith(ielts) ? '全部册数' : value ? '全部年份' : '年份 / 册数', ''));
  group.disabled = !value;
  for (const key of groups) group.add(new Option(key, key));
  showResults();
}

function renderCatalog(catalog, episodes) {
  const items = [];
  for (const source of sources) {
    const list = episodes.filter(ep => ep.series === source).sort((a,b) => a.date.localeCompare(b.date));
    for (const ep of list) {
      items.push({ ...ep, label: ep.title, group: ep.date.slice(0,4),
        context: source + ' · ' + ep.date, heading: source + ' · ' + ep.date.slice(0,7) });
    }
  }
  for (const book of catalog.books) {
    for (const test of book.tests) {
      const heading = book.title + ' · ' + test.title;
      for (const sec of test.sections) {
        items.push({ ...sec, series: ielts + " Section " + sec.section, group: book.title, heading,
          label: test.title + " · " + sec.title, context: heading, title: heading + ' · ' + sec.title });
      }
    }
  }
  for (const item of items) {
    item.lookup = normalize([item.title, item.context, item.track, item.heading, item.series].join(' '));
    state.trackByKey.set(item.track, item);
  }
  for (const source of sources) {
    series.add(new Option(source,source));
    const choice = document.createElement('button');
    const count = document.createElement('span');
    count.textContent = items.filter(item => item.series === source).length + (source.startsWith(ielts) ? ' 段' : ' 期');
    choice.textContent = source;
    choice.append(count);
    choice.onclick = () => {
      search.value = statusFilter.value = '';
      els.app.classList.remove('sidebar-collapsed');
      els.toggleSidebarBtn.setAttribute('aria-expanded','true');
      selectSeries(source);
      group.focus();
    };
    document.querySelector('#choices').append(choice);
  }
  selectSeries('');
}

series.onchange = () => selectSeries(series.value);
group.onchange = statusFilter.onchange = search.oninput = () => showResults();
document.querySelector('#reset').onclick = () => {
  search.value = statusFilter.value = '';
  selectSeries('');
};
els.catalogNav.onclick = event => {
  const row = event.target.closest('[data-track]');
  if (row) loadTrack(row.dataset.track);
};
mark.onclick = () => {
  const key = state.currentTrack.track;
  if (listened.has(key)) listened.delete(key);
  else listened.add(key);
  localStorage.setItem('english-listened', JSON.stringify([...listened]));
  showResults(false);
};

/* ==========================================================================
   Event Wiring (Native Audio Events + Single Delegated Transcript Click)
   ========================================================================== */

els.audio.addEventListener('loadedmetadata', () => {
  if (Number.isFinite(els.audio.duration) && els.audio.duration > 0) {
    state.duration = els.audio.duration;
    els.durationEl.textContent = formatTime(state.duration);
  }
});

function syncTranscript() {
  // A timeupdate queued before the seek must not move focus back to the old sentence.
  if (!state.cues.length || state.isInLoopPause || state.gapTimer !== null || els.audio.seeking) return;
  const t = els.audio.currentTime;
  updateProgressUI(t);

  // Guard loop boundary on timeupdate as a secondary safety net
  if (state.isLooping && state.loopCueIdx >= 0 && !els.audio.paused) {
    const stopAt = getCueStopTime(state.loopCueIdx);
    if (t >= stopAt) {
      triggerLoopPauseAndReplay();
      return;
    }
    const cue = state.cues[state.loopCueIdx];
    const wordIdx = t >= cue.start && t < cue.end ? findWordIndex(cue.words, t) : -1;
    setActiveHighlight(state.loopCueIdx, wordIdx, false);
    return;
  }

  const cueIdx = findCueIndex(state.cues, t);
  if (cueIdx < 0) {
    // Keep the sentence selected through the silence; only clear the word highlight.
    setActiveHighlight(state.activeCueIdx, -1, false);
    return;
  }
  const wordIdx = findWordIndex(state.cues[cueIdx].words, t);
  setActiveHighlight(cueIdx, wordIdx, true);
}

// Native timeupdate can skip short spoken words. Always sample the media clock.
let highlightFrame = 0;
function followSpeech() {
  highlightFrame = 0;
  if (els.audio.paused || els.audio.ended || !state.cues.length) return;
  syncTranscript();
  if (!els.audio.paused) highlightFrame = requestAnimationFrame(followSpeech);
}
els.audio.addEventListener('timeupdate', syncTranscript);
els.audio.addEventListener('seeked', syncTranscript);
els.audio.addEventListener('playing', () => {
  if (!highlightFrame && state.cues.some(c => c.words.length)) followSpeech();
});
els.audio.addEventListener('pause', () => {
  cancelAnimationFrame(highlightFrame);
  highlightFrame = 0;
});

els.audio.addEventListener('play', () => {
  updatePlayButtonUI(true);
});

els.audio.addEventListener('playing', scheduleLoopBoundaryIfNeeded);
els.audio.addEventListener('seeked', scheduleLoopBoundaryIfNeeded);
els.audio.addEventListener('seeking', cancelLoopBoundary);
els.audio.addEventListener('waiting', cancelLoopBoundary);

els.audio.addEventListener('pause', () => {
  cancelLoopBoundary();
  if (!state.isInLoopPause && state.gapTimer === null) {
    updatePlayButtonUI(false);
  }
});

els.audio.addEventListener('ended', () => {
  if (state.isLooping && state.loopCueIdx >= 0) {
    triggerLoopPauseAndReplay();
  } else {
    clearPendingTimers();
    updatePlayButtonUI(false);
    setActiveHighlight(-1, -1, false);
  }
});

// Delegated click on transcript list (single listener for all 140+ cues)
els.transcriptList.addEventListener('click', (e) => {
  const cueEl = e.target.closest('.cue-item');
  if (!cueEl) return;
  const idx = Number(cueEl.dataset.cueIdx);
  if (Number.isInteger(idx) && idx >= 0) {
    jumpToCue(idx, { withBreath: true, autoPlay: true });
  }
});

// Progress slider scrubbing
els.progressSlider.addEventListener('input', () => {
  if (!state.duration) return;
  state.isScrubbing = true;
  const frac = Number(els.progressSlider.value) / SLIDER_STEPS;
  const target = frac * state.duration;
  els.currentTimeEl.textContent = formatTime(target);
  state.lastTimeText = formatTime(target);
});

els.progressSlider.addEventListener('change', () => {
  state.isScrubbing = false;
  if (!state.duration) return;
  clearPendingTimers();
  const frac = Number(els.progressSlider.value) / SLIDER_STEPS;
  const target = frac * state.duration;
  els.audio.currentTime = target;

  const cueIdx = findCueIndex(state.cues, target);
  const targetCueIdx = cueIdx >= 0 ? cueIdx : findNearestCueAtOrBefore(state.cues, target);
  if (state.isLooping) {
    state.loopCueIdx = Math.max(0, targetCueIdx);
  }
  const wordIdx = cueIdx >= 0 ? findWordIndex(state.cues[cueIdx].words, target) : -1;
  setActiveHighlight(targetCueIdx, wordIdx, true);
  scheduleLoopBoundaryIfNeeded();
});

// Control bar buttons
els.toggleSidebarBtn.addEventListener('click', () => {
  const collapsed = els.app.classList.toggle('sidebar-collapsed');
  els.toggleSidebarBtn.setAttribute('aria-expanded', String(!collapsed));
});

els.playPauseBtn.addEventListener('click', () => togglePlayPause());
els.prevCueBtn.addEventListener('click', () => goToPrevCue());
els.nextCueBtn.addEventListener('click', () => goToNextCue());
els.blurToggleBtn.addEventListener('click', () => setBlurAll(!state.isBlurAll));
els.loopToggleBtn.addEventListener('click', () => setLoopMode(!state.isLooping));

for (const btn of els.speedBtns) {
  btn.addEventListener('click', () => {
    setPlaybackRate(Number(btn.dataset.rate));
  });
}

// Global keyboard shortcuts
window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const tag = e.target && e.target.tagName;
  if (tag === 'INPUT' && e.target.type !== 'range') return;
  if (tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;

  if (e.code === 'Space') {
    e.preventDefault();
    togglePlayPause();
  } else if (e.code === 'ArrowLeft') {
    e.preventDefault();
    goToPrevCue();
  } else if (e.code === 'ArrowRight') {
    e.preventDefault();
    goToNextCue();
  } else if (e.key === 'b' || e.key === 'B') {
    e.preventDefault();
    setBlurAll(!state.isBlurAll);
  } else if (e.key === 'r' || e.key === 'R') {
    e.preventDefault();
    setLoopMode(!state.isLooping);
  }
});

/* ==========================================================================
   Bootstrap
   ========================================================================== */

async function init() {
  try {
    const response = await fetch('./library.json');
    const [catalog, episodes] = await response.json();
    const cached = new Set(await lessons('getAllKeys').catch(() => []));
    for (const episode of [...episodes, ...catalog.books.flatMap(b => b.tests.flatMap(t => t.sections))]) {
      if (cached.has(episode.track)) installed.add(episode.track);
    }
    progress.textContent = `本机已缓存 ${installed.size} 期`;
    statusFilter.add(new Option('已缓存','offline'));
    if (!mobile.matches) els.toggleSidebarBtn.click();
    renderCatalog(catalog, episodes);
  } catch (err) {
    els.catalogNav.innerHTML = `<div class="error-state">目录加载失败：${err.message}</div>`;
  }
}

init();
