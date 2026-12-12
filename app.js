'use strict';
/* PreVizzy - quick and dirty previz. All code is here, visible and editable. */

const APP_VER = 'Ver48';          // bump with CACHE in sw.js every release
const MAX_CLIPS = 10;            // up to 10 clips only
const VIDEO_BITRATE = 2500000;   // low bit rate (2.5 Mbps) for recording and saving
const AUDIO_BITRATE = 96000;
const MIN_CLIP = 0.3;            // shortest a trimmed clip can be (seconds)
const MAX_ZOOM = 4;
const PREVIEW_SIDE = 1280;       // longest side of the on-screen preview
const EXPORT_SIDE = 1920;        // 1080p: longest side of the saved video
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'engine.js', 'projects.js', 'manifest.webmanifest'];

const $ = id => document.getElementById(id);
const app = $('app'), live = $('live'), view = $('view'), vctx = view.getContext('2d');
const stage = $('stage'), tl = $('tl'), tlClips = $('tl-clips'), playhead = $('playhead');
const recBtn = $('rec'), flipBtn = $('flip'), playBtn = $('playbtn'), saveBtn = $('save'), clearBtn = $('clear');
const pool = [$('pA'), $('pB')];

const ICON_PLAY = '<svg viewBox="0 0 24 24" width="28" height="28"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="28" height="28"><path fill="currentColor" d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';

let clips = [];            // {url, blob, dur, inT, outT, w, h, zoom, px, py}
let head = 0;              // playhead position on the timeline (seconds)
let selected = -1;         // clip being edited (-1 = none)
let tab = 'trim';
let mode = 'live';         // 'live' camera or 'review' of the timeline
let shown = null;          // {v, i}: which player/clip is on screen
const dbgLines = [];
function dbg(s) {
  dbgLines.push((performance.now() / 1000).toFixed(1) + ' ' + s);
  if (dbgLines.length > 22) dbgLines.shift();
  const d = document.getElementById('dbg');
  if (d && !d.hidden) d.textContent = dbgLines.join('\n');
}
let clipSeq = 0;
let stream = null, facing = 'environment';
let recorder = null, chunks = [], recStart = 0, recTimer = null;
let recording = false, playing = false, exporting = false, playToken = 0;
let exportCancel = false, exportBlob = null, exportName = '';
let latencyEst = 0.2;      // how early to start the next player; learned while playing
let lastLat = 0.1;         // how long the last player took to start

/* ---------- small helpers ---------- */
function say(text, ms) {
  $('msg').textContent = text || '';
  if (text && ms) setTimeout(() => { if ($('msg').textContent === text) $('msg').textContent = ''; }, ms);
}
const fmt = s => (Math.round(s * 10) / 10).toFixed(1) + 's';
const clock = s => { s = Math.max(0, s); return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0'); };
const once = (el, ev) => new Promise(r => el.addEventListener(ev, r, { once: true }));
const lenOf = c => c.outT - c.inT;
const minLen = c => Math.min(MIN_CLIP, c.dur / 2);
const JOINS = { c: 0, b: 4 / 30, f2: 2, f4: 4 };     // blend (4 frames) / 2 second fade / 4 second fade
const joinOf = c => (c && c.join) || 'b';
const wcPossible = () => WC_OK && clips.every(c => !c.ready || c.demux);
// how much clip i overlaps clip i+1 (seconds). Kept inside what the clips can give.
function ovArr() {
  const n = clips.length, out = new Array(n).fill(0);
  if (!wcPossible()) return out;
  let prev = 0;
  for (let i = 0; i < n - 1; i++) {
    const d = JOINS[joinOf(clips[i])];
    const reserve = i + 1 < n - 1 ? Math.min(JOINS[joinOf(clips[i + 1])], 0.4 * lenOf(clips[i + 1])) : 0;
    let o = Math.min(d, lenOf(clips[i]) - prev - 0.02, lenOf(clips[i + 1]) - reserve - 0.02);
    if (d < 1) o = Math.min(o, 0.45 * Math.min(lenOf(clips[i]), lenOf(clips[i + 1])));
    out[i] = Math.max(0, o);
    prev = out[i];
  }
  return out;
}
const startsOf = () => { const ov = ovArr(); let a = 0; return clips.map((c, i) => { const s = a; a += lenOf(c) - ov[i]; return s; }); };
const totalLen = () => { if (!clips.length) return 0; const s = startsOf(); return s[s.length - 1] + lenOf(clips[clips.length - 1]); };
// width a clip takes on the timeline strip
const effLens = () => { const s = startsOf(); return clips.map((c, i) => i < clips.length - 1 ? s[i + 1] - s[i] : lenOf(c)); };

// which clip, and where inside it, is timeline time T
function locate(T) {
  if (!clips.length) return null;
  const s = startsOf();
  let k = 0;
  for (let j = 0; j < clips.length; j++) if (s[j] <= T + 1e-9) k = j;
  const c = clips[k];
  return { i: k, t: c.inT + Math.max(0, Math.min(T - s[k], lenOf(c))) };
}

function pickMime() {
  if (!window.MediaRecorder) return '';
  const list = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4',
    'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'
  ];
  return list.find(t => MediaRecorder.isTypeSupported(t)) || '';
}

/* ---------- camera ---------- */
function stopCamera() {
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null;
}

let camTries = 0;
let track = null, zcap = null, zoomNow = 1, backCams = [], lensId = null;
const lsGet = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
async function openStream(video, audio) {
  return navigator.mediaDevices.getUserMedia({ video, audio });
}
async function startCamera() {
  stopCamera();
  track = null; zcap = null;
  say('Starting camera...');
  const base = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 }, zoom: true };
  const saved = facing === 'environment' ? lsGet('pv_cam') : null;
  const tries = [];
  if (saved) tries.push({ ...base, deviceId: { exact: saved } });
  tries.push({ ...base, facingMode: { ideal: facing } });
  tries.push({ width: { ideal: 1920 }, height: { ideal: 1080 }, facingMode: { ideal: facing } });
  let noMic = false;
  for (const v of tries) {
    try { stream = await openStream(v, true); break; } catch (e) {
      if (e && e.name === 'NotAllowedError') { stream = null; break; }
      try { stream = await openStream(v, false); noMic = true; break; } catch (e2) { stream = null; }
    }
  }
  if (!stream) say('Camera problem: could not start it  (tap the picture to retry)');
  else if (noMic) say('No microphone: clips will be silent.', 5000);
  if (stream) {
    live.srcObject = stream;
    live.play().catch(() => {});
    if ($('msg').textContent.startsWith('Starting')) say('');
    track = stream.getVideoTracks()[0];
    try { const cp = track.getCapabilities ? track.getCapabilities() : {}; zcap = cp.zoom && cp.zoom.max > cp.zoom.min ? cp.zoom : null; } catch (e) {}
    try { zoomNow = (track.getSettings().zoom) || (zcap ? zcap.min : 1); lensId = track.getSettings().deviceId || null; } catch (e) {}
    findLenses();
    const mine = stream;   // black picture check: if no frames arrive, try once more
    setTimeout(() => {
      if (stream === mine && !recording && live.videoWidth === 0 && camTries < 2) { camTries++; startCamera(); }
      else if (stream === mine && live.videoWidth > 0) camTries = 0;
    }, 2500);
  }
  renderAll();
}

/* ---------- frozen picture watchdog ---------- */
let lastFrameAt = performance.now(), stallTries = 0;
if (live.requestVideoFrameCallback) {
  const onFrame = () => { lastFrameAt = performance.now(); stallTries = 0; live.requestVideoFrameCallback(onFrame); };
  live.requestVideoFrameCallback(onFrame);
  setInterval(() => {
    if (mode !== 'live' || !stream || recording || exporting || document.visibilityState !== 'visible') { lastFrameAt = performance.now(); return; }
    if (performance.now() - lastFrameAt > 2500 && stallTries < 4) {
      stallTries++; lastFrameAt = performance.now();
      say('Camera picture stalled - restarting it...', 2500);
      startCamera();
    }
  }, 1000);
}

/* ---------- lens + zoom ---------- */
async function findLenses() {
  try {
    const all = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    backCams = all.filter(d => !/front|user/i.test(d.label)).map(d => d.deviceId);
  } catch (e) { backCams = []; }
  renderAll();
}
function updateZoomUI() {
  const z = $('zchip');
  if (mode === 'review') {
    const c = curClip();
    z.hidden = !(c && (c.zoom || 1) > 1.01) || playing || recording;
    z.textContent = (c ? c.zoom || 1 : 1).toFixed(1) + '\u00d7';
    return;
  }
  z.hidden = mode !== 'live' || !stream || !zcap;
  z.textContent = zoomNow.toFixed(1) + '\u00d7';
}
let zPending = null, zBusy = false;
function setZoom(v) {
  if (!track || !zcap) return;
  v = Math.max(zcap.min, Math.min(zcap.max, v));
  zoomNow = v; zPending = v; updateZoomUI();
  if (zBusy) return;
  zBusy = true;
  requestAnimationFrame(async function go() {
    const z = zPending; zPending = null;
    try { await track.applyConstraints({ advanced: [{ zoom: z }] }); } catch (e) {}
    if (zPending !== null) requestAnimationFrame(go); else zBusy = false;
  });
}
$('zchip').onclick = e => {
  e.stopPropagation();
  if (mode === 'review') { const c = curClip(); if (c) { const before = snapNow(); c.zoom = 1; c.px = 0; c.py = 0; if (!sameSnap(before, snapNow())) commitUndo(before); if (!previewNow()) refreshStill(); refreshStill(); updateZoomUI(); } return; }
  setZoom(zcap ? zcap.min : 1);
};
$('lens').onclick = () => {
  if (backCams.length < 2) return;
  const i = backCams.indexOf(lensId);
  lsSet('pv_cam', backCams[(i + 1) % backCams.length]);
  facing = 'environment';
  startCamera();
};
// pinch on the live picture
const pts = new Map(); let pinch = null;
stage.addEventListener('pointerdown', e => {
  if (mode !== 'live' || !zcap) return;
  pts.set(e.pointerId, [e.clientX, e.clientY]);
  if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), z: zoomNow }; }
});
stage.addEventListener('pointermove', e => {
  if (!pts.has(e.pointerId)) return;
  pts.set(e.pointerId, [e.clientX, e.clientY]);
  if (pinch && pts.size === 2) { const [a, b] = [...pts.values()]; const d = Math.hypot(a[0] - b[0], a[1] - b[1]); if (pinch.d > 10) setZoom(pinch.z * d / pinch.d); }
});
const pinchEnd = e => { pts.delete(e.pointerId); if (pts.size < 2) pinch = null; };
stage.addEventListener('pointerup', pinchEnd);
stage.addEventListener('pointercancel', pinchEnd);

/* ---------- live camera / review of the timeline ---------- */
function showLive() {
  stopPlay();
  mode = 'live';
  view.hidden = true;
  live.hidden = false;
  renderAll();
}

let hintShown = false;
function showReview() {
  if (!hintShown && clips.length) { hintShown = true; say('Pinch the picture to zoom, drag it to reframe', 3500); }
  mode = 'review';
  live.hidden = true;
  view.hidden = false;
  renderAll();
}

/* ---------- recording ---------- */
function startRec() {
  if (!stream || clips.length >= MAX_CLIPS || exporting) return;
  closeEdit();
  showLive();
  const mime = pickMime();
  const opts = { videoBitsPerSecond: VIDEO_BITRATE, audioBitsPerSecond: AUDIO_BITRATE, videoKeyFrameIntervalDuration: 500 };
  if (mime) opts.mimeType = mime;
  try {
    recorder = new MediaRecorder(stream, opts);
  } catch (e) {
    say('This browser cannot record video.');
    return;
  }
  chunks = [];
  recorder.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  recorder.onstop = onRecStopped;
  recStart = performance.now();
  recorder.start(1000);
  recording = true;
  $('rec-badge').hidden = false;
  recTimer = setInterval(() => {
    const s = Math.floor((performance.now() - recStart) / 1000);
    $('rec-time').textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }, 250);
  renderAll();
}

function stopRec() {
  if (recorder && recorder.state !== 'inactive') recorder.stop();
}

async function onRecStopped() {
  clearInterval(recTimer);
  $('rec-badge').hidden = true;
  $('rec-time').textContent = '0:00';
  const measured = (performance.now() - recStart) / 1000;
  const type = (recorder && recorder.mimeType) || pickMime() || 'video/webm';
  const blob = new Blob(chunks, { type });
  chunks = [];
  recording = false;
  if (!blob.size) { say('Nothing recorded.', 3000); renderAll(); return; }
  const url = URL.createObjectURL(blob);
  const info = await probe(url, measured);
  // goes straight to the end of the timeline
  const clip = { id: ++clipSeq, url, blob, dur: info.dur, inT: 0, outT: info.dur, w: info.w, h: info.h, zoom: 1, px: 0, py: 0, ready: false, demux: null, abuf: null };
  clips.push(clip);
  undoClear();                                      // a new take starts a fresh undo list
  head = totalLen();
  renderAll();
  startPrep(clip);
}

// read a clip's frames and sound ready for the playback engine (a moment, in the background)
function startPrep(clip) {
  clip.prep = prepareClip(clip).then(() => {
    clip.ready = true;
    if (clip.demux) {
      const wasFull = clip.outT >= clip.dur - 0.001;
      clip.dur = clip.demux.duration;
      clip.outT = wasFull ? clip.dur : Math.min(clip.outT, clip.dur);
      clip.inT = Math.min(clip.inT, clip.outT - minLen(clip));
    }
    renderAll();
    buildThumbs(clip);                  // small pictures for instant scrubbing (background)
  });
  return clip.prep;
}

// Read the true length and picture size of a new clip (falls back to the stopwatch time)
function probe(url, fallback) {
  return new Promise(res => {
    const v = document.createElement('video');
    v.preload = 'metadata'; v.muted = true; v.playsInline = true;
    let done = false;
    const finish = d => { if (done) return; done = true; const out = { dur: d, w: v.videoWidth || 1920, h: v.videoHeight || 1080 }; v.removeAttribute('src'); v.load(); res(out); };
    setTimeout(() => finish(fallback), 2000);
    v.onloadedmetadata = () => {
      if (isFinite(v.duration) && v.duration > 0) return finish(v.duration);
      v.onseeked = () => finish(isFinite(v.duration) && v.duration > 0 ? v.duration : fallback);
      v.currentTime = 1e101;            // WebM trick: forces the browser to work out the length
    };
    v.onerror = () => finish(fallback);
    v.src = url;
  });
}

/* ---------- loading and seeking a clip into a <video> ---------- */
function setSrc(v, c) {
  if (v.dataset.url !== c.url) { v.dataset.url = c.url; v.src = c.url; }
}

function seekTo(v, t) {
  return new Promise(r => {
    if (Math.abs(v.currentTime - t) < 0.01) return r();
    const done = () => { v.removeEventListener('seeked', done); r(); };
    v.addEventListener('seeked', done);
    v.currentTime = t;
    setTimeout(done, 1500);
  });
}

async function loadInto(v, c, t) {
  setSrc(v, c);
  if (v.readyState < 1) await Promise.race([once(v, 'loadedmetadata'), once(v, 'error')]);
  if (!isFinite(v.duration)) { v.currentTime = 1e101; await Promise.race([once(v, 'seeked'), new Promise(r => setTimeout(r, 1500))]); }
  await seekTo(v, t);
}

/* ---------- drawing a frame (zoom + reframe are applied here, for preview AND saving) ---------- */
function srcSize(s) {
  return s.videoWidth ? [s.videoWidth, s.videoHeight] : [s.displayWidth || s.codedWidth || s.width || 0, s.displayHeight || s.codedHeight || s.height || 0];
}

function drawFrame(ctx, W, H, v, c, alpha, over) {
  const [vw, vh] = srcSize(v);
  if (!vw || !vh) return;
  const z = c.zoom || 1;
  const sw = vw / z, sh = vh / z;                       // the part of the picture we keep
  const sx = (vw - sw) * (0.5 + 0.5 * (c.px || 0));
  const sy = (vh - sh) * (0.5 + 0.5 * (c.py || 0));
  const s = Math.min(W / sw, H / sh);
  const dw = sw * s, dh = sh * s;
  if (!over) { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); }
  ctx.globalAlpha = alpha === undefined ? 1 : alpha;
  ctx.drawImage(v, sx, sy, sw, sh, (W - dw) / 2, (H - dh) / 2, dw, dh);
  ctx.globalAlpha = 1;
}

function sizeFor(side) {
  const w = (clips[0] && clips[0].w) || 1920, h = (clips[0] && clips[0].h) || 1080;
  const k = Math.min(1, side / Math.max(w, h));
  return [Math.round(w * k / 2) * 2, Math.round(h * k / 2) * 2];
}

const MONO_CTX = 'filter' in CanvasRenderingContext2D.prototype;
function drawView(v, c, alpha, over) {
  const [W, H] = sizeFor(PREVIEW_SIDE);
  if (view.width !== W || view.height !== H) { view.width = W; view.height = H; }
  vctx.filter = (MONO_CTX && app.classList.contains('mono')) ? 'grayscale(1)' : 'none';   // B&W is drawn into the picture itself
  drawFrame(vctx, W, H, v, c, alpha, over);
  vctx.filter = 'none';
  paintNudge(c);
}
// make sure the phone repaints the picture (some phones skip repaints of a canvas that changes under a slider)
let nudge = 0;
function paintNudge(c) {
  view.style.opacity = (nudge++ % 2) ? '1' : '0.999';
  if (!$('dbg').hidden && selected >= 0 && mode === 'review') {      // debug only: print the zoom on the picture
    vctx.fillStyle = '#ff0'; vctx.font = 'bold 44px monospace';
    vctx.fillText('clip' + (clips.indexOf(c) + 1) + ' zoom ' + (c.zoom || 1).toFixed(2) + ' px ' + (c.px || 0).toFixed(2) + ' #' + nudge, 24, 70);
  }
}

// the clip whose picture is on screen (found by its number, so swapping clips cannot mix them up)
function shownClip() { return shown ? (clips.find(k => k.id === shown.id) || null) : null; }
function shownIsSelected() { return !!shown && selected >= 0 && !!clips[selected] && shown.id === clips[selected].id; }
function redraw() {
  dbg('redraw shown.i=' + (shown ? shown.i : 'none') + ' z=' + (shown && clips[shown.i] ? clips[shown.i].zoom.toFixed(2) : '-'));
  const sc = shownClip();
  if (sc) drawView(shown.src, sc);
}

/* ---------- show one frame (used when scrubbing and editing) ---------- */
function setShown(sh) {
  if (sh && clips[sh.i]) sh.id = clips[sh.i].id;
  if (shown && shown.own && shown.src && shown.src.close) { try { shown.src.close(); } catch (_) {} }
  shown = sh;
}
function useStillBox() { return selected >= 0 && mode === 'review' && !playing && (tab === 'zoom' || tab === 'reframe') && !!shown && shown.src === stillCv && shownIsSelected(); }
function syncStill() {
  const box = $('stillbox'), on = useStillBox();
  if (!on) { if (!box.hidden) { box.hidden = true; view.style.visibility = ''; redraw(); } return; }
  const c = clips[selected];
  if (stillCv.parentNode !== box) box.appendChild(stillCv);
  const vw = stillCv.width, vh = stillCv.height, cw = stage.clientWidth, ch = stage.clientHeight;
  const dw = Math.min(cw, ch * vw / vh), dh = dw * vh / vw;
  box.style.width = dw + 'px'; box.style.height = dh + 'px';
  const z = c.zoom || 1;
  stillCv.style.transformOrigin = (50 + 50 * (c.px || 0)) + '% ' + (50 + 50 * (c.py || 0)) + '%';
  stillCv.style.transform = 'scale(' + z + ')';
  box.hidden = false; view.style.visibility = 'hidden';
}
function useWC() { return WC_OK && clips.length > 0 && clips.every(c => c.ready && c.demux); }
function refreshStill() { const loc = locate(head); if (loc) queueShow(loc.i, loc.t); }

// a plain copy of the picture being edited, so zoom / reframe never depend on a decoder frame staying valid
const stillCv = document.createElement('canvas'), stillCtx = stillCv.getContext('2d');
function snap(src) {
  try {
    const [w, h] = srcSize(src); if (!w || !h) return false;
    if (stillCv.width !== w || stillCv.height !== h) { stillCv.width = w; stillCv.height = h; }
    stillCtx.drawImage(src, 0, 0, w, h);
    return true;
  } catch (e) { return false; }
}
let showBusy = false, showWant = null, stillWhy = '';
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
// a still picture from a normal video player (slower, but works on every phone)
async function stillFromElement(c, t) {
  const ok = await Promise.race([
    (async () => { await loadInto(pool[0], c, t); await new Promise(r => requestAnimationFrame(r)); return true; })(),
    sleepMs(4000).then(() => false)
  ]);
  return ok && snap(pool[0]);
}
// el = true: use the video player (for editing), not the frame decoder
function queueShow(i, t, el) {
  showWant = { i, t, el: !!el };
  if (showBusy) return;
  showBusy = true;
  (async () => {
    try {
      while (showWant) {
        const w = showWant; showWant = null;
        const c = clips[w.i];
        if (!c) continue;
        const show = () => { setShown({ src: stillCv, i: w.i }); drawView(stillCv, c); syncStill(); };
        if (w.el || !useWC()) {
          if (await stillFromElement(c, w.t)) { show(); continue; }
          if (!useWC()) { say('Could not load that picture.', 3000); continue; }
        }
        if (fastScrub) continue;
        let f = null;                                    // decoded frame (fast, exact)
        try { f = await wcFrameAt(c, w.t); }
        catch (e) {
          closeScrubDecoder();
          try { f = await wcFrameAt(c, w.t); } catch (e2) { console.warn('frame decoder', e2); closeScrubDecoder(); stillWhy = e2 && (e2.message || e2.name); }
        }
        if (f) {
          if (snap(f)) { f.close(); show(); }
          else { setShown({ src: f, i: w.i, own: true }); drawView(f, c); }
          continue;
        }
        closeScrubDecoder();                             // the decoder gave nothing: use the video player
        if (await stillFromElement(c, w.t)) show();
        else say('Could not load that picture.', 3000);
      }
    } catch (e) { console.warn('show frame', e); }
    finally { showBusy = false; }
  })();
}

let fastScrub = false;
function thumbAt(c, t) {
  const th = c.thumbs; let lo = 0, hi = th.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (th[m].t <= t + 1e-4) lo = m; else hi = m - 1; }
  return th[lo];
}
function goTo(T, fast) {
                  // move the playhead and show that frame
  const total = totalLen();
  head = Math.max(0, Math.min(T, total));
  const loc = locate(head);
  if (!loc) return;
  showReview();
  const cl = clips[loc.i];
  if (fast && cl.thumbs && cl.thumbs.length) {         // dragging: show the nearest small picture straight away
    fastScrub = true;
    drawView(thumbAt(cl, loc.t).b, cl);
  } else queueShow(loc.i, loc.t);
  updatePlayhead();
}

/* ---------- the timeline strip ---------- */
function renderTimeline() {
  tlClips.innerHTML = '';
  const old = tl.querySelector('.empty'); if (old) old.remove();
  if (!clips.length) {
    const e = document.createElement('div');
    e.className = 'empty';
    e.textContent = 'Press record. Your clips appear here.';
    tl.appendChild(e);
    rects = [];
    return;
  }
  const playIdx = -1;
  const eff = effLens();
  clips.forEach((c, i) => {
    const b = document.createElement('div');
    b.className = 'clip' + (i === selected ? ' sel' : '') + (i === playIdx ? ' now' : '') + (i === movingIdx ? ' moving' : '');
    b.style.flexGrow = Math.max(0.05, eff[i]);
    const jn = i < clips.length - 1 && (joinOf(c) === 'f2' || joinOf(c) === 'f4') ? '<span class="jn">' + (joinOf(c) === 'f2' ? '2s' : '4s') + '</span>' : '';
    b.innerHTML = '<b>' + (c.id || i + 1) + '</b>' + fmt(lenOf(c)) + jn;
    tlClips.appendChild(b);
  });
  cacheRects();
}

let movingIdx = -1;
let rects = [];            // where each clip block sits (measured once, not every frame)
function cacheRects() {
  const tr = tl.getBoundingClientRect();
  rects = [...tlClips.children].map(b => { const r = b.getBoundingClientRect(); return { left: r.left - tr.left, width: r.width }; });
}

function markNow(idx) {
  [...tlClips.children].forEach((b, i) => b.classList.toggle('now', i === idx));
}

function updatePlayhead() {
  const txt = clock(head) + ' / ' + clock(totalLen());
  if ($('time').textContent !== txt) $('time').textContent = txt;
  if (!rects.length || rects.length !== clips.length) { playhead.style.display = 'none'; updateBubble(); return; }
  playhead.style.display = '';
  const loc = locate(head), starts = startsOf(), r = rects[loc.i];
  const el = effLens()[loc.i];
  const frac = el > 0 ? Math.max(0, Math.min(1, (head - starts[loc.i]) / el)) : 0;
  playhead.style.transform = 'translateX(' + (r.left + frac * r.width) + 'px)';
  updateBubble();
}

// which clip is under x, and how far along it
function hit(x) {
  const blocks = [...tlClips.children];
  let best = null, bd = 1e9;
  blocks.forEach((b, i) => {
    const r = b.getBoundingClientRect();
    const d = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    if (d < bd) { bd = d; best = { i, frac: Math.max(0, Math.min(1, (x - r.left) / r.width)) }; }
  });
  return best;
}
const xToT = x => { const h = hit(x); if (!h) return 0; return startsOf()[h.i] + h.frac * effLens()[h.i]; };

// finger on the timeline: drag = scrub, tap = open that clip for editing
let tp = null;
function swapClips(x, y) {
  dbg('swap ' + x + '<->' + y);
  [clips[x], clips[y]] = [clips[y], clips[x]];
  if (selected === x) selected = y; else if (selected === y) selected = x;
  movingIdx = y;
  setShown(null);
  head = startsOf()[y];
  renderTimeline();
  updatePlayhead();
  renderEdit();
  showReview();
  refreshStill();
}
tl.addEventListener('pointerdown', e => {
  if (!clips.length || recording || exporting) return;
  tl.setPointerCapture(e.pointerId);
  tp = { x: e.clientX, y0: e.clientY, moved: false, mv: false, ax: e.clientX, idx: -1, t0: performance.now(), lastX: e.clientX };
  const mine = tp;
  mine.timer = setTimeout(() => {                       // press and hold: this clip can now be moved
    if (tp !== mine || mine.moved) return;
    const h = hit(mine.x);
    if (!h) return;
    stopPlay();
    mine.mv = true; mine.idx = h.i; movingIdx = h.i; mine.before = snapNow();
    if (navigator.vibrate) navigator.vibrate(30);
    renderTimeline();
    say('Swipe left or right to move it, up to delete it', 2200);
  }, 800);
});
tl.addEventListener('pointermove', e => {
  if (!tp) return;
  if (tp.mv) {
    if (tp.gone) return;
    const up = tp.y0 - e.clientY;
    if (up > 28) { const bl = tlClips.children[tp.idx]; if (bl) bl.classList.add('deleting'); }
    else { const bl = tlClips.children[tp.idx]; if (bl) bl.classList.remove('deleting'); }
    if (up > 56 && up > Math.abs(e.clientX - tp.ax)) {   // swipe up: delete this clip
      tp.gone = true; clearTimeout(tp.unlock);
      if (navigator.vibrate) navigator.vibrate([20, 40, 20]);
      movingIdx = -1;
      deleteClip(tp.idx);
      return;
    }
    if (tp.lock) {                                      // one place per swipe: wait until the finger pauses
      clearTimeout(tp.unlock);
      const me = tp;
      tp.unlock = setTimeout(() => { if (tp === me) { me.lock = false; me.ax = me.lastX; } }, 220);
      tp.lastX = e.clientX;
      return;
    }
    tp.lastX = e.clientX;
    const dx = e.clientX - tp.ax;
    if (Math.abs(dx) > 45) {
      const j = tp.idx + (dx > 0 ? 1 : -1);
      if (j >= 0 && j < clips.length) { swapClips(tp.idx, j); tp.idx = j; }
      tp.lock = true; tp.lastX = e.clientX;
      const me = tp;
      tp.unlock = setTimeout(() => { if (tp === me) { me.lock = false; me.ax = me.lastX; } }, 220);
    }
    return;
  }
  if (!tp.moved && Math.abs(e.clientX - tp.x) > 16) { tp.moved = true; clearTimeout(tp.timer); stopPlay(); app.classList.add('scrubbing'); }
  if (tp.moved) goTo(xToT(e.clientX), true);
});
const tlEnd = e => {
  app.classList.remove('scrubbing');
  if (!tp) return;
  clearTimeout(tp.timer); clearTimeout(tp.unlock);
  // a quick touch that wandered a little is still a tap (fingers are not perfectly still)
  const quick = performance.now() - tp.t0 < 400 && Math.abs(e.clientX - tp.x) < 24;
  const wasTap = (!tp.moved || quick) && !tp.mv;
  const wasMove = tp.mv, wasScrub = tp.moved;
  if (tp.mv && !tp.gone && tp.before && !sameSnap(tp.before, snapNow())) commitUndo(tp.before);
  tp = null;
  if (wasScrub && fastScrub) { fastScrub = false; refreshStill(); }       // finger lifted: show the exact frame
  if (wasMove) { movingIdx = -1; renderTimeline(); return; }
  if (wasTap && e.type === 'pointerup') {
    const h = hit(e.clientX);
    if (h) { stopPlay(); goTo(xToT(e.clientX)); openEdit(h.i); }
  }
};
tl.addEventListener('pointerup', tlEnd);
tl.addEventListener('pointercancel', tlEnd);
function setTopH() { document.documentElement.style.setProperty('--topbar-h', ($('top').offsetHeight - 8) + 'px'); }
window.addEventListener('resize', () => { bubKey = ''; setTopH(); syncStill(); cacheRects(); updatePlayhead(); renderTrimBar(); });

/* ---------- editing a clip: Trim, Zoom, Reframe ---------- */
function openEdit(i) {
  selected = i;
  fastScrub = false;
  $('edit').hidden = false;
  setTab(tab);
  renderAll();
}

function closeEdit() {
  if (typeof micStop === 'function') micStop();
  selected = -1;
  app.classList.remove('trimtab');
  updatePair();
  $('edit').hidden = true;
  renderAll();
}

function setTab(name) {
  if (name !== 'note' && typeof micStop === 'function') micStop();
  tab = name;
  app.classList.toggle('trimtab', name === 'trim');
  ensureEditStill();
  syncStill();
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
  ['trim', 'zoom', 'reframe', 'join', 'note'].forEach(n => { $('pane-' + n).hidden = n !== name; });
  $('tinfo').hidden = name !== 'trim';
  renderEdit();
  updatePair();
  if (name === 'note' && selected >= 0) { say('Drag on the picture to place the note', 2500); }
  bubKey = ''; updateBubble();
}
document.querySelectorAll('.tab').forEach(b => { b.onclick = () => setTab(b.dataset.tab); });
$('edit-done').onclick = closeEdit;

/* Trim: show the neighbour too. Dragging the end shows the next clip beside this one; dragging the start shows the previous clip. */
let trimSide = 'out';
const view2 = $('view2'), v2ctx = view2.getContext('2d');
function updatePair() {
  const c = clips[selected];
  const nb = c && tab === 'trim' && selected >= 0 ? clips[selected + (trimSide === 'out' ? 1 : -1)] : null;
  const on = !!(c && nb && c.thumbs && c.thumbs.length && nb.thumbs && nb.thumbs.length && mode === 'review');
  app.classList.toggle('pair-out', on && trimSide === 'out');
  app.classList.toggle('pair-in', on && trimSide === 'in');
  view2.hidden = !on;
  if (!on) return;
  const [W, H] = sizeFor(PREVIEW_SIDE);
  if (view2.width !== W || view2.height !== H) { view2.width = W; view2.height = H; }
  const t = trimSide === 'out' ? nb.inT : Math.max(nb.inT, nb.outT - 0.1);
  v2ctx.filter = (MONO_CTX && app.classList.contains('mono')) ? 'grayscale(1)' : 'none';
  drawFrame(v2ctx, W, H, thumbAt(nb, t).b, nb);
  v2ctx.filter = 'none';
}

/* the clips either side of the one being trimmed stay on the timeline row: tap one to trim that clip next */
function updateNb() {
  [['nb-l', -1, '\u2039 '], ['nb-r', 1, ' \u203a']].forEach(([id, d, ar]) => {
    const el = $(id), k = clips[selected + d];
    el.style.visibility = (selected >= 0 && k) ? 'visible' : 'hidden';
    if (k) el.innerHTML = '<b>' + (d < 0 ? ar : '') + (k.id || selected + d + 1) + (d > 0 ? ar : '') + '</b>' + fmt(lenOf(k));
  });
}
['nb-l', 'nb-r'].forEach((id, n) => {
  const el = $(id);
  el.addEventListener('pointerdown', e => e.stopPropagation());
  el.addEventListener('click', () => {
    const i = selected + (n ? 1 : -1);
    if (!clips[i]) return;
    stopPlay(); goTo(startsOf()[i]); openEdit(i);
  });
});

function renderEdit() {
  const c = clips[selected];
  if (!c) return;
  updateNb();
  $('edit-title').textContent = 'Clip ' + (c.id || selected + 1);
  renderTrimBar();
  $('zoom').value = c.zoom;
  $('zoomv').textContent = c.zoom.toFixed(1) + 'x';
  const last = selected >= clips.length - 1;
  document.querySelectorAll('.jbtn').forEach(b => { b.classList.toggle('on', !last && joinOf(c) === b.dataset.join); b.disabled = last; });
  $('jhint').textContent = last ? 'Last clip: nothing after it.' : 'Clip ' + (c.id || selected + 1) + ' into ' + ((clips[selected + 1] && clips[selected + 1].id) || selected + 2) + ':';
  if (document.activeElement !== $('note-in')) $('note-in').value = c.note || '';
  $('rhint').textContent = c.zoom > 1 ? 'Drag the picture to move it.' : 'Zoom in first (Zoom tab), then drag the picture.';
}

function renderTrimBar() {
  const c = clips[selected];
  if (!c || $('edit').hidden) return;
  const w = $('tbar').clientWidth || 1;
  const a = c.inT / c.dur * w, b = c.outT / c.dur * w;
  $('tsel').style.left = a + 'px'; $('tsel').style.width = Math.max(0, b - a) + 'px';
  $('th-in').style.left = a + 'px'; $('th-out').style.left = b + 'px';
  $('tinfo').textContent = fmt(c.inT) + ' - ' + fmt(c.outT) + ' (' + fmt(lenOf(c)) + ')';
}

// how much length clip i needs for the fades on its two sides (0 when it only has plain blends)
function fadeNeed(i, trial) {
  const n = clips.length, j = k => (trial && trial.k === k) ? trial.kind : joinOf(clips[k]);
  const L = i > 0 ? j(i - 1) : null, R = i < n - 1 ? j(i) : null;
  const plain = x => !x || x === 'b' || x === 'c';
  if (plain(L) && plain(R)) return 0;
  return (L ? JOINS[L] : 0) + (R ? JOINS[R] : 0);
}
document.querySelectorAll('.jbtn').forEach(b => {
  b.onclick = () => {
    const i = selected, kind = b.dataset.join;
    if (i < 0 || i >= clips.length - 1) return;
    const t = { k: i, kind };
    if (fadeNeed(i, t) > lenOf(clips[i]) + 1e-6 || fadeNeed(i + 1, t) > lenOf(clips[i + 1]) + 1e-6) { say('Clip not long enough', 2200); return; }
    const before = snapNow();
    clips[i].join = kind;
    if (!sameSnap(before, snapNow())) commitUndo(before);
    stopPlay();
    renderEdit(); renderTimeline(); updatePlayhead(); refreshStill();
  };
});

// Trim: drag a yellow handle (nearest one moves)
let tdrag = null;
const tbar = $('tbar');
let tBefore = null;
function moveTrim(e) {
  const c = clips[selected]; if (!c) return;
  const r = tbar.getBoundingClientRect();
  const t = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * c.dur;
  const need = Math.max(minLen(c), fadeNeed(selected));
  if (tdrag === 'in') { const lim = c.outT - need; if (t > lim && need > minLen(c)) say('Clip not long enough', 1500); c.inT = Math.max(0, Math.min(t, lim)); }
  else { const lim = c.inT + need; if (t < lim && need > minLen(c)) say('Clip not long enough', 1500); c.outT = Math.min(c.dur, Math.max(t, lim)); }
  stopPlay();
  showReview();
  const st = tdrag === 'in' ? c.inT : Math.max(c.inT, c.outT - 0.05);
  if (c.thumbs && c.thumbs.length) { fastScrub = true; drawView(thumbAt(c, st).b, c); }   // instant picture while dragging
  else queueShow(selected, st);
  head = startsOf()[selected] + (tdrag === 'in' ? 0 : Math.max(0, lenOf(c) - 0.05));
  renderTrimBar();
  renderTimeline();
  updatePlayhead();
}
tbar.addEventListener('pointerdown', e => {
  e.stopPropagation();                                 // the trim bar sits on the timeline: do not scrub or select from it
  const c = clips[selected]; if (!c) return;
  const r = tbar.getBoundingClientRect();
  const xin = r.left + c.inT / c.dur * r.width, xout = r.left + c.outT / c.dur * r.width;
  tdrag = Math.abs(e.clientX - xin) <= Math.abs(e.clientX - xout) ? 'in' : 'out';
  if (trimSide !== tdrag) { trimSide = tdrag; updatePair(); }
  tBefore = snapNow();
  tbar.setPointerCapture(e.pointerId);
  moveTrim(e);
});
tbar.addEventListener('pointermove', e => { if (tdrag) moveTrim(e); });
const tEnd = () => {
  if (!tdrag) return;
  tdrag = null; fastScrub = false; refreshStill();
  if (tBefore && !sameSnap(tBefore, snapNow())) commitUndo(tBefore);
  tBefore = null;
};   // let go: draw the exact frame
tbar.addEventListener('pointerup', tEnd);
tbar.addEventListener('pointercancel', tEnd);

// Zoom: slider
$('zoom').oninput = () => {
  dbg('slider ' + $('zoom').value + ' sel' + selected);
  const c = clips[selected]; if (!c) return;
  c.zoom = Math.min(MAX_ZOOM, Math.max(1, +$('zoom').value));
  if (c.zoom === 1) { c.px = 0; c.py = 0; }
  $('zoomv').textContent = c.zoom.toFixed(1) + 'x';
  showClipFrameForEdit();
};
$('zreset').onclick = () => { const c = clips[selected]; if (!c) return; c.zoom = 1; c.px = 0; c.py = 0; renderEdit(); showClipFrameForEdit(); };
$('rreset').onclick = () => { const c = clips[selected]; if (!c) return; c.px = 0; c.py = 0; showClipFrameForEdit(); };

// make sure the edited clip's picture is on screen, then redraw it
function editT() { const loc = locate(head); const c = clips[selected]; return loc && loc.i === selected ? loc.t : c.inT; }
// make sure the clip being edited has its picture on screen (zoom and reframe need it)
function ensureEditStill() {
  if (selected < 0 || (tab !== 'zoom' && tab !== 'reframe')) return;
  if (shown && shown.src === stillCv && shownIsSelected()) return;
  showReview();
  queueShow(selected, editT(), true);
}
function showClipFrameForEdit() {
  const c = clips[selected]; if (!c) return;
  dbg('edit-redraw clip' + selected + ' zoom' + c.zoom.toFixed(2) + ' shown.i=' + (shown ? shown.i : 'none') + ' mode=' + mode);
  fastScrub = false;
  stopPlay();
  showReview();
  if (shownIsSelected()) { redraw(); syncStill(); return; }
  queueShow(selected, editT(), true);
}


/* ---------- undo / redo (last 3 steps each; clips kept for undo are freed as soon as they drop off) ---------- */
const UMAX = 3;
let undoS = [], redoS = [];
const snapNow = () => ({ head, list: clips.map(c => ({ c, inT: c.inT, outT: c.outT, zoom: c.zoom || 1, px: c.px || 0, py: c.py || 0, join: c.join, note: c.note || '', nx: c.nx, ny: c.ny })) });
const sameSnap = (x, y) => x.list.length === y.list.length && x.list.every((e, k) => { const f = y.list[k]; return e.c === f.c && e.inT === f.inT && e.outT === f.outT && e.zoom === f.zoom && e.px === f.px && e.py === f.py && e.join === f.join && e.note === f.note && e.nx === f.nx && e.ny === f.ny; });
function disposeClip(c) {
  if (c.dead) return;
  c.dead = true;
  try { URL.revokeObjectURL(c.url); } catch (_) {}
  if (c.thumbs) c.thumbs.forEach(t => { try { t.b.close(); } catch (_) {} });
  c.thumbs = null; c.demux = null; c.abuf = null;
}
function gcSnaps(dropped) {                                    // free any clip that no longer appears anywhere
  const keep = new Set(clips);
  undoS.concat(redoS).forEach(s => s.list.forEach(e => keep.add(e.c)));
  dropped.forEach(s => s.list.forEach(e => { if (!keep.has(e.c)) disposeClip(e.c); }));
}
function updateUR() {
  $('undo').disabled = !undoS.length || recording || exporting;
  $('redo').disabled = !redoS.length || recording || exporting;
  $('undo').textContent = undoS.length ? 'Undo ' + undoS.length : 'Undo';
  $('redo').textContent = redoS.length ? 'Redo ' + redoS.length : 'Redo';
}
function commitUndo(before) {                                   // call after a change; `before` was taken just before it
  undoS.push(before);
  const dropped = redoS.splice(0);
  while (undoS.length > UMAX) dropped.push(undoS.shift());
  gcSnaps(dropped);
  updateUR();
}
function undoClear() {
  const dropped = undoS.concat(redoS);
  undoS = []; redoS = [];
  gcSnaps(dropped);
  updateUR();
}
function applySnap(s) {
  stopPlay();
  clips = s.list.map(e => { const c = e.c; c.inT = e.inT; c.outT = e.outT; c.zoom = e.zoom; c.px = e.px; c.py = e.py; c.join = e.join; c.note = e.note; c.nx = e.nx; c.ny = e.ny; return c; });
  pool.forEach(p => { p.removeAttribute('src'); delete p.dataset.url; });
  closeScrubDecoder();
  setShown(null);
  closeEdit();
  if (!clips.length) { head = 0; showLive(); updateUR(); return; }
  head = Math.min(s.head, totalLen());
  renderTimeline();
  goTo(head);
  renderAll();
  updateUR();
}
function stepHistory(from, to, word) {
  if (!from.length || recording || exporting) return;
  const s = from.pop();
  to.push(snapNow());
  const dropped = [];
  while (to.length > UMAX) dropped.push(to.shift());
  applySnap(s);
  gcSnaps(dropped);
  say(word, 1200);
  updateUR();
}
$('undo').onclick = () => stepHistory(undoS, redoS, 'Undo');
$('redo').onclick = () => stepHistory(redoS, undoS, 'Redo');

/* ---------- split the clip at the playhead (CTI) ---------- */
function splitAtHead() {
  if (clips.length >= MAX_CLIPS) { say('Maximum ' + MAX_CLIPS + ' clips', 2200); return; }
  const loc = locate(head); if (!loc) return;
  const i = loc.i;
  if (selected >= 0 && selected !== i) { say('Move the playhead onto this clip first', 2400); return; }
  const c = clips[i], t = loc.t;
  if (t - c.inT < MIN_CLIP || c.outT - t < MIN_CLIP) { say('Too close to the end of the clip', 2200); return; }
  stopPlay();
  const before = snapNow();
  const old = { outT: c.outT, join: c.join };
  const b = { id: ++clipSeq, url: URL.createObjectURL(c.blob), blob: c.blob, dur: c.dur, inT: t, outT: old.outT, w: c.w, h: c.h, zoom: c.zoom, px: c.px || 0, py: c.py || 0, join: old.join, note: '', ready: false, demux: null, abuf: null };
  c.outT = t; c.join = 'b';                       // the new clip is an ordinary clip (normal blend)
  clips.splice(i + 1, 0, b);
  if (fadeNeed(i) > lenOf(c) + 1e-6 || fadeNeed(i + 1) > lenOf(b) + 1e-6) {      // a fade next to it would not fit
    clips.splice(i + 1, 1); URL.revokeObjectURL(b.url); clipSeq--; c.outT = old.outT; c.join = old.join;
    say('Clip not long enough', 2200); return;
  }
  commitUndo(before);
  setShown(null);
  head = startsOf()[i + 1];
  startPrep(b);
  renderTimeline();
  updatePlayhead();
  renderAll();
  refreshStill();
  say('Split: now ' + clips.length + ' clips', 1800);
}
$('center-split').onclick = e => { e.stopPropagation(); splitAtHead(); };

/* ---------- delete the clip being edited (tap twice) ---------- */
let delTimer = null;
function delReset() { clearTimeout(delTimer); delTimer = null; const b = $('edit-del'); b.classList.remove('sure'); b.textContent = 'Delete clip'; }
function deleteClip(i) {
  const c = clips[i]; if (!c) return;
  stopPlay();
  const before = snapNow();
  const at = startsOf()[i] || 0;
  clips.splice(i, 1);
  commitUndo(before);                                  // the clip itself is kept until it drops off the undo list
  pool.forEach(p => { p.removeAttribute('src'); delete p.dataset.url; });
  closeScrubDecoder();
  setShown(null);
  closeEdit();
  if (!clips.length) { head = 0; showLive(); return; }
  renderTimeline();
  goTo(Math.min(at, totalLen()));
  renderAll();
  say('Clip deleted', 1800);
}
$('edit-del').onclick = () => {
  if (selected < 0) return;
  const b = $('edit-del');
  if (!b.classList.contains('sure')) {
    b.classList.add('sure'); b.textContent = 'Tap again to delete';
    delTimer = setTimeout(delReset, 3000);
    return;
  }
  delReset();
  deleteClip(selected);
};
$('edit-done').addEventListener('click', delReset);

/* ---------- zoom + reframe straight on the picture ----------
   Pinch the picture to zoom the clip under the playhead; drag it to reframe. It stays that way.
   While your fingers are down the picture comes from the small scrub pictures (instant);
   when you let go the full quality frame is drawn. */
const ep = new Map(); let eg = null, zBefore = null;                      // fingers on the picture, and the gesture they make
function curClip() { if (!clips.length) return null; const l = locate(head); return l ? clips[l.i] : null; }
function previewNow() {                                   // draw the clip under the playhead with its zoom, right now
  const l = locate(head); if (!l) return false;
  const c = clips[l.i];
  let src = null;
  if (c.thumbs && c.thumbs.length) src = thumbAt(c, l.t).b;
  else if (shown && shown.id === c.id) src = shown.src;
  if (!src) return false;
  drawView(src, c);
  return true;
}
stage.addEventListener('pointerdown', e => {
  if (mode !== 'review' || playing || recording || exporting || !clips.length || e.target.closest('button')) return;
  if (noteEditing()) { noteDragStart(e); return; }
  const c = curClip(); if (!c) return;
  ep.set(e.pointerId, [e.clientX, e.clientY]);
  if (ep.size === 1) zBefore = snapNow();
  try { stage.setPointerCapture(e.pointerId); } catch (_) {}
  if (ep.size === 2) {
    const [p, q] = [...ep.values()];
    eg = { type: 'pinch', c, d0: Math.max(10, Math.hypot(p[0] - q[0], p[1] - q[1])), z0: c.zoom || 1 };
    fastScrub = true;
  } else if (ep.size === 1 && (c.zoom || 1) > 1) {
    eg = { type: 'pan', c, x: e.clientX, y: e.clientY, px: c.px || 0, py: c.py || 0 };
    fastScrub = true;
  }
});
stage.addEventListener('pointermove', e => {
  if (!ep.has(e.pointerId)) return;
  ep.set(e.pointerId, [e.clientX, e.clientY]);
  if (!eg) return;
  const c = eg.c;
  if (eg.type === 'pinch' && ep.size >= 2) {
    const [p, q] = [...ep.values()];
    let z = eg.z0 * Math.hypot(p[0] - q[0], p[1] - q[1]) / eg.d0;
    z = Math.max(1, Math.min(MAX_ZOOM, z));
    if (z < 1.05) { z = 1; c.px = 0; c.py = 0; }
    c.zoom = z;
  } else if (eg.type === 'pan' && ep.size === 1) {
    const vw = c.w || 1920, vh = c.h || 1080, z = c.zoom || 1;
    const sw = vw / z, sh = vh / z;
    const cw = stage.clientWidth, ch = stage.clientHeight;
    const dispW = Math.min(cw, ch * vw / vh);
    const dx = e.clientX - eg.x, dy = e.clientY - eg.y;
    c.px = Math.max(-1, Math.min(1, eg.px - (dx * sw / dispW) / ((vw - sw) / 2)));    // finger right = picture right
    c.py = Math.max(-1, Math.min(1, eg.py - (dy * sh / dispW) / ((vh - sh) / 2)));
  } else return;
  previewNow();
  updateZoomUI();
});
const eEnd = e => {
  if (!ep.has(e.pointerId)) return;
  ep.delete(e.pointerId);
  if (ep.size < 2 && eg && eg.type === 'pinch') eg = null;
  if (ep.size === 0) {
    const had = !!eg || fastScrub;
    eg = null;
    if (zBefore && !sameSnap(zBefore, snapNow())) commitUndo(zBefore);
    zBefore = null;
    if (had) { fastScrub = false; refreshStill(); updateZoomUI(); }
  }
};
stage.addEventListener('pointerup', eEnd);
stage.addEventListener('pointercancel', eEnd);

/* ---------- the sequencer: plays clips back to back with clean cuts ----------
   Two players are used. While one plays, the next is already loaded and sitting on
   its first frame. A little before the cut it is started, so it is up and running
   when the cut arrives; at the cut the picture simply switches to it.
   o = { els, audio, startIdx, startT, stopped(), draw(v,i,c), progress(i,t), onClip(i) } */
async function runTimeline(o) {
  const { els, audio, stopped, draw } = o;
  let cur = o.startIdx, v = els[cur % 2];
  await loadInto(v, clips[cur], o.startT);
  if (stopped()) return;
  audio.on(v); audio.off(els[(cur + 1) % 2]);
  await v.play().catch(() => {});
  return new Promise(resolve => {
    let nv = null, ready = false, started = false, tStart = 0, pos0 = 0, measured = false;
    let lastT = v.currentTime, lastChange = performance.now();
    const prep = () => {
      const n = clips[cur + 1];
      if (!n || nv) return;
      nv = els[(cur + 1) % 2];
      pos0 = Math.max(0, n.inT - Math.max(0, latencyEst - lastLat));   // park it so it lands on its first frame at the cut
      ready = false; started = false; measured = false;
      loadInto(nv, n, pos0).then(() => { ready = true; });
    };
    const tick = () => {
      if (stopped()) { els.forEach(e => e.pause()); return resolve(); }
      const c = clips[cur], next = clips[cur + 1];
      const t = v.currentTime, now = performance.now();
      if (t !== lastT) { lastT = t; lastChange = now; }
      draw(v, cur, c);
      o.progress(cur, Math.max(0, t - c.inT));
      const remain = c.outT - t;
      const over = v.ended || now - lastChange > 4000;
      if (next) {
        if (t - c.inT > 0.3 || remain < 1.2) prep();                   // (not at the cut itself: loading is heavy)
        if (!started && ready && remain <= latencyEst) {                // start the next player early
          started = true; tStart = now; audio.off(nv); nv.play().catch(() => {});
        }
        if (started && !measured && nv.currentTime > pos0 + 0.004) {   // learn how long starting takes
          measured = true;
          lastLat = (now - tStart) / 1000;
          latencyEst = Math.max(0.06, Math.min(0.8, lastLat * 1.1 + 0.03));
        }
        if (remain <= 0.012 || over) {                                 // the cut
          if (!ready && !over && remain > -0.5) { requestAnimationFrame(tick); return; }
          if (!started) nv.play().catch(() => {});
          audio.on(nv); audio.off(v); v.pause();
          cur++; v = nv; nv = null; lastT = v.currentTime; lastChange = now;
          if (o.onClip) o.onClip(cur);
        }
      } else if (remain <= 0.03 || over) { v.pause(); return resolve(); }
      requestAnimationFrame(tick);
    };
    tick();
  });
}

/* ---------- notes: one comic-book note box per clip ----------
   c.note = the text, c.nx / c.ny = where the bubble's centre sits on the picture (0..1 across / down).
   The bubble shows for the whole of its clip while the previz plays, when Notes is on. */
const bubble = $('bubble'), bubbleT = $('bubble-t'), noteIn = $('note-in'), notesBtn = $('notes');
let notesOn = lsGet('pv_notes') !== '0', bubKey = '', noteBefore = null, nd = null;
const NOTE_X = 0.5, NOTE_Y = 0.2;                         // where a new bubble starts: top middle
function noteEditing() { return selected >= 0 && tab === 'note' && mode === 'review' && !playing; }
function picRect() {                                      // where the picture sits on the screen
  const [W, H] = sizeFor(PREVIEW_SIDE), cw = stage.clientWidth, ch = stage.clientHeight;
  const dw = Math.min(cw, ch * W / H), dh = dw * H / W;
  return { x: (cw - dw) / 2, y: (ch - dh) / 2, w: dw, h: dh };
}
function updateBubble() {
  const editing = noteEditing();
  const c = editing ? clips[selected] : curClip();
  const pair = app.classList.contains('pair-out') || app.classList.contains('pair-in');
  const show = !!c && !!(c.note || '').trim() && mode === 'review' && !recording && !exporting && !pair && (notesOn || editing);
  const r = show ? picRect() : null;
  const key = show ? [c.id, c.note, c.nx, c.ny, editing, r.x, r.y, r.w, r.h].join('|') : 'off';
  if (key === bubKey) return;
  bubKey = key;
  bubble.hidden = !show;
  if (!show) return;
  bubbleT.textContent = c.note;
  bubble.classList.toggle('edit', editing);
  bubble.style.fontSize = Math.max(12, Math.min(28, r.w * 0.03)) + 'px';
  bubble.style.maxWidth = (r.w * 0.6) + 'px';
  const bw = bubble.offsetWidth, bh = bubble.offsetHeight;
  const nx = c.nx === undefined ? NOTE_X : c.nx, ny = c.ny === undefined ? NOTE_Y : c.ny;
  const left = Math.max(r.x + 4, Math.min(r.x + r.w - bw - 4, r.x + nx * r.w - bw / 2));
  const top = Math.max(r.y + 4, Math.min(r.y + r.h - bh - 4, r.y + ny * r.h - bh / 2));
  bubble.style.left = left + 'px'; bubble.style.top = top + 'px';
}
// Note tab: a finger on the picture moves the bubble there
function noteDragStart(e) {
  const c = clips[selected]; if (!c) return;
  if (document.activeElement === noteIn) noteIn.blur();
  nd = { id: e.pointerId, c, before: snapNow() };
  try { stage.setPointerCapture(e.pointerId); } catch (_) {}
  noteDragMove(e);
}
function noteDragMove(e) {
  if (!nd || e.pointerId !== nd.id) return;
  const r = picRect(), s = stage.getBoundingClientRect();
  nd.c.nx = Math.max(0, Math.min(1, (e.clientX - s.left - r.x) / r.w));
  nd.c.ny = Math.max(0, Math.min(1, (e.clientY - s.top - r.y) / r.h));
  if (!(nd.c.note || '').trim()) say('Type the note first, then place it', 2000);
  updateBubble();
}
function noteDragEnd(e) {
  if (!nd || e.pointerId !== nd.id) return;
  if (!sameSnap(nd.before, snapNow())) commitUndo(nd.before);
  nd = null;
}
stage.addEventListener('pointermove', noteDragMove);
stage.addEventListener('pointerup', noteDragEnd);
stage.addEventListener('pointercancel', noteDragEnd);
noteIn.addEventListener('focus', () => { noteBefore = snapNow(); });
noteIn.addEventListener('input', () => {
  const c = clips[selected]; if (!c) return;
  c.note = noteIn.value;
  updateBubble();
});
noteIn.addEventListener('blur', () => { if (noteBefore && !sameSnap(noteBefore, snapNow())) commitUndo(noteBefore); noteBefore = null; });
noteIn.addEventListener('keydown', e => { if (e.key === 'Enter') noteIn.blur(); });
$('note-clear').onclick = () => {
  const c = clips[selected]; if (!c || !c.note) return;
  const before = snapNow();
  c.note = ''; c.nx = undefined; c.ny = undefined; noteIn.value = '';
  commitUndo(before);
  updateBubble();
};
// Speak the note: the phone's own speech-to-text (Chrome). Tap the mic, talk, it stops when you pause. Tap again to stop early.
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const micBtn = $('note-mic');
let rec = null;
micBtn.hidden = !SR;
function micStop() { if (!rec) return; if (rec._started) { try { rec.stop(); } catch (_) {} } else rec.onend(); }   // not started yet: just tidy up
let camFreedForMic = false;
micBtn.onclick = () => {
  if (rec) { micStop(); return; }
  const c = clips[selected]; if (!c || !SR) return;
  if (document.activeElement === noteIn) noteIn.blur();
  const before = snapNow(), base = (c.note || '').trim(), id = c.id;
  let heard = false, errShown = false;
  rec = new SR();
  rec.lang = navigator.language || 'en-GB';
  rec.interimResults = true; rec.continuous = false; rec.maxAlternatives = 1;
  rec.onresult = e => {
    const k = clips.find(x => x.id === id); if (!k) return;
    let said = '';
    for (let i = 0; i < e.results.length; i++) said += e.results[i][0].transcript;
    said = said.trim();
    if (!said) return;
    heard = true;
    said = said.charAt(0).toUpperCase() + said.slice(1);
    k.note = base ? base + ' ' + said : said;
    if (clips[selected] === k) noteIn.value = k.note;
    updateBubble();
  };
  rec.onerror = e => {
    errShown = true;
    const why = e.error === 'not-allowed' || e.error === 'service-not-allowed' ? 'Microphone not allowed for PreVizzy'
      : e.error === 'network' ? 'Speech needs a signal on this phone - type it instead'
      : e.error === 'no-speech' ? 'Did not hear anything - tap the mic and speak straight away'
      : e.error === 'audio-capture' ? 'The microphone is busy - try again'
      : 'Speech problem: ' + e.error;
    say(why, 4000);
  };
  rec.onend = () => {
    rec = null; micBtn.classList.remove('on');
    if (!sameSnap(before, snapNow())) commitUndo(before);
    if (!heard && !errShown) say('Did not catch that - try again', 3000);
    else if ($('msg').textContent === 'Listening...') say('');
    if (camFreedForMic) { camFreedForMic = false; setTimeout(() => { if (!rec && !stream) startCamera(); }, 400); }   // camera back on
  };
  // the camera holds the microphone; on Android speech hears nothing until it lets go
  if (stream) { stopCamera(); camFreedForMic = true; }
  micBtn.classList.add('on'); say('Listening...');
  const me = rec;
  setTimeout(() => {
    if (rec !== me) return;
    try { me.start(); me._started = true; }
    catch (e) { rec = null; micBtn.classList.remove('on'); say('Speech could not start', 2500); if (camFreedForMic) { camFreedForMic = false; startCamera(); } }
  }, camFreedForMic ? 350 : 0);
};

// draw a clip's note box into a saved video frame (same look as on screen). alpha fades it with its clip at a blend or fade.
const NOTE_FONT = '"Comic Neue","Comic Sans MS","Chalkboard SE","Chalkboard",casual,cursive';
function drawNote(ctx, W, H, c, alpha) {
  const text = (c && c.note || '').trim().toUpperCase();
  if (!text) return;
  const fs = Math.round(W * 0.03), lw = Math.max(2, Math.round(fs * 0.13)), padX = fs * 0.9, padY = fs * 0.55, lh = fs * 1.15;
  ctx.save();
  ctx.globalAlpha = alpha === undefined ? 1 : alpha;
  ctx.font = '700 ' + fs + 'px ' + NOTE_FONT;
  const maxW = W * 0.6 - padX * 2;
  const lines = [];                                        // wrap the words to fit the box
  text.split('\n').forEach(par => {
    let line = '';
    par.split(/\s+/).forEach(w => {
      const t = line ? line + ' ' + w : w;
      if (ctx.measureText(t).width <= maxW || !line) line = t; else { lines.push(line); line = w; }
    });
    lines.push(line);
  });
  const tw = Math.min(maxW, Math.max(...lines.map(l => ctx.measureText(l).width)));
  const bw = tw + padX * 2 + lw * 2, bh = lines.length * lh + padY * 2 + lw * 2, m = lw * 2;
  const nx = c.nx === undefined ? NOTE_X : c.nx, ny = c.ny === undefined ? NOTE_Y : c.ny;
  const x = Math.max(m, Math.min(W - bw - m, nx * W - bw / 2));
  const y = Math.max(m, Math.min(H - bh - m, ny * H - bh / 2));
  const k = fs / 20, rad = [3 * k, 9 * k, 4 * k, 10 * k];         // slightly uneven corners, like the screen
  const box = (ox, oy) => { ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(x + ox, y + oy, bw, bh, rad); else ctx.rect(x + ox, y + oy, bw, bh); };
  ctx.fillStyle = 'rgba(0,0,0,.45)'; box(lw * 1.2, lw * 1.2); ctx.fill();     // drop shadow
  ctx.fillStyle = '#fff'; box(0, 0); ctx.fill();
  ctx.lineWidth = lw; ctx.strokeStyle = '#111'; box(0, 0); ctx.stroke();
  ctx.fillStyle = '#111'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  lines.forEach((l, i) => ctx.fillText(l, x + bw / 2, y + lw + padY + lh * (i + 0.5), tw));
  ctx.restore();
}

function applyNotes() { notesBtn.classList.toggle('on', notesOn); bubKey = ''; updateBubble(); }
notesBtn.onclick = () => { notesOn = !notesOn; lsSet('pv_notes', notesOn ? '1' : '0'); applyNotes(); say(notesOn ? 'Notes on' : 'Notes off', 1200); };
applyNotes();

/* ---------- play / pause ---------- */
function stopPlay() {
  dbg('stopPlay playing=' + playing);
  playToken++;
  const was = playing;
  if (playing) { playing = false; pool.forEach(p => p.pause()); }
  renderAll();
  if (was && useWC()) refreshStill();
}

async function togglePlay() {
  if (playing) { stopPlay(); return; }
  dbg('play pressed');
  if (!clips.length || recording || exporting) return;
  if (WC_OK) getAC();                                   // sound is allowed because this runs inside the tap
  if (clips.some(c => !c.ready)) await Promise.all(clips.map(c => c.prep));
  if (head >= totalLen() - 0.05) head = 0;
  const loc = locate(head);
  if (useWC()) {
    playing = true;
    const token = ++playToken;
    showReview();
    renderAll();
    const starts = startsOf();
    await runTimelineWC({
      startIdx: loc.i, startT: loc.t, out: getAC().destination,
      stopped: () => token !== playToken,
      draw: (fr, c, al, over) => drawView(fr, c, al, over),
      progress: (i, t) => { head = starts[i] + t; updatePlayhead(); },
      onClip: i => markNow(i)
    });
    if (token === playToken) { playing = false; head = Math.min(head, totalLen()); renderAll(); refreshStill(); }
    return;
  }
  playing = true;
  const token = ++playToken;
  showReview();
  // start both players inside the tap so the phone allows sound on each
  const a = pool[loc.i % 2], b = pool[(loc.i + 1) % 2];
  setSrc(a, clips[loc.i]); a.muted = false; a.play().catch(() => {});
  if (clips[loc.i + 1]) { setSrc(b, clips[loc.i + 1]); b.muted = true; b.play().catch(() => {}); b.pause(); }
  const starts = startsOf();
  renderAll();
  await runTimeline({
    els: pool,
    audio: { on: v => { v.muted = false; }, off: v => { v.muted = true; } },
    startIdx: loc.i, startT: loc.t,
    stopped: () => token !== playToken,
    draw: (v, i, c) => { setShown({ src: v, i }); drawView(v, c); },
    progress: (i, t) => { head = starts[i] + t; updatePlayhead(); },
    onClip: i => markNow(i)
  });
  if (token === playToken) { playing = false; head = Math.min(head, totalLen()); renderAll(); }
}

/* ---------- save: play the timeline once into a low bit rate MP4 ---------- */
async function saveVideo() {
  if (!clips.length || recording || exporting) return;
  stopPlay();
  closeEdit();
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) { say('This browser cannot save video.', 5000); return; }
  exporting = true; exportCancel = false; exportBlob = null;
  renderAll();
  $('overlay').hidden = false;
  $('ov-title').textContent = 'Saving video';
  const burnNotes = notesOn && clips.some(c => (c.note || '').trim());     // Notes button on = notes go into the video
  $('ov-text').textContent = 'Keep this screen open. It saves in real time.' + (burnNotes ? ' Notes are in the video.' : '');
  $('ov-save').hidden = true;
  $('ov-close').textContent = 'Cancel';
  $('bar-fill').style.width = '0%';

  // audio goes into the recording only (not the speaker). Made inside the tap so the phone allows it.
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = WC_OK ? getAC() : new AC();
  ac.resume();
  const dest = ac.createMediaStreamDestination();
  if (clips.some(c => !c.ready)) await Promise.all(clips.map(c => c.prep));
  const wc = useWC();                       // frame engine, or the video-player method as a fallback
  const gains = new Map();
  const els = wc ? [] : [0, 1].map(() => {
    const v = document.createElement('video');
    v.playsInline = true; v.preload = 'auto';
    $('pool').appendChild(v);
    const g = ac.createGain();
    ac.createMediaElementSource(v).connect(g);
    g.connect(dest);
    gains.set(v, g);
    return v;
  });
  if (!wc) {
    setSrc(els[0], clips[0]); els[0].play().catch(() => {});
    if (clips[1]) { setSrc(els[1], clips[1]); els[1].play().catch(() => {}); els[1].pause(); }
  }

  try {
    const [W, H] = sizeFor(EXPORT_SIDE);
    const canvas = $('canvas'); canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);

    const vs = canvas.captureStream(30);
    const out = new MediaStream([...vs.getVideoTracks(), ...dest.stream.getAudioTracks()]);
    const mime = pickMime();
    const opts = { videoBitsPerSecond: VIDEO_BITRATE, audioBitsPerSecond: AUDIO_BITRATE };
    if (mime) opts.mimeType = mime;
    const rec = new MediaRecorder(out, opts);
    const parts = [];
    rec.ondataavailable = e => { if (e.data && e.data.size) parts.push(e.data); };
    const stopped = new Promise(r => { rec.onstop = r; });
    rec.start(1000);

    const total = totalLen(), starts = startsOf();
    const progress = (i, t) => { $('bar-fill').style.width = Math.min(100, (starts[i] + t) / total * 100) + '%'; };
    if (wc) {
      await runTimelineWC({
        startIdx: 0, startT: clips[0].inT, out: dest,
        stopped: () => exportCancel,
        draw: (fr, c, al, over) => { drawFrame(ctx, W, H, fr, c, al, over); if (burnNotes) drawNote(ctx, W, H, c, over ? al : 1); },
        progress
      });
    } else {
      await runTimeline({
        els,
        audio: { on: v => { gains.get(v).gain.value = 1; }, off: v => { gains.get(v).gain.value = 0; } },
        startIdx: 0, startT: clips[0].inT,
        stopped: () => exportCancel,
        draw: (v, i, c) => { drawFrame(ctx, W, H, v, c); if (burnNotes) drawNote(ctx, W, H, c); },
        progress
      });
    }
    await new Promise(r => setTimeout(r, 250));   // let the last frame land
    rec.stop();
    await stopped;
    els.forEach(v => { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); });
    if (!WC_OK) ac.close();
    refreshStill();
    if (exportCancel) { finishExport(); return; }

    const type = (rec.mimeType || mime || 'video/webm').split(';')[0];
    exportBlob = new Blob(parts, { type });
    const ext = type.includes('mp4') ? 'mp4' : 'webm';
    const d = new Date(), p2 = n => String(n).padStart(2, '0');
    exportName = 'PreVizzy_' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds()) + '.' + ext;
    $('bar-fill').style.width = '100%';
    $('ov-title').textContent = 'Video ready';
    $('ov-text').textContent = exportName + '  -  ' + (exportBlob.size / 1048576).toFixed(1) + ' MB'
      + (ext === 'webm' ? '  (this browser cannot make MP4, so it is WebM)' : '');
    $('ov-save').hidden = false;
    $('ov-close').textContent = 'Close';
  } catch (e) {
    console.error(e);
    $('ov-title').textContent = 'Could not save';
    $('ov-text').textContent = 'Something went wrong: ' + (e && e.message ? e.message : e);
    $('ov-close').textContent = 'Close';
    els.forEach(v => v.remove());
    if (!WC_OK) { try { ac.close(); } catch (_) {} }
  }
}

function finishExport() {
  exporting = false;
  $('overlay').hidden = true;
  exportBlob = null;
  renderAll();
}

$('ov-close').onclick = () => {
  if ($('ov-title').textContent === 'Saving video') exportCancel = true;   // cancel while saving
  else finishExport();
};

// Save to device. On iPhone/iPad this opens the share sheet (Save Video / Save to Files);
// everywhere else it is a normal download.
$('ov-save').onclick = async () => {
  if (!exportBlob) return;
  const file = new File([exportBlob], exportName, { type: exportBlob.type });
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(exportBlob);
  a.download = exportName;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
};

/* ---------- clear ---------- */
function clearAll() {
  if (!clips.length) { say('Nothing to clear.', 2000); $('menu').hidden = true; return; }
  if (!confirm('Clear the ' + clips.length + ' clips off the timeline and free their space?\n\nSaved projects and saved videos are NOT deleted.')) return;
  resetTimeline();
}
function resetTimeline() {
  if (typeof pjDetach === 'function') pjDetach();
  stopPlay();
  closeEdit();
  clips.forEach(disposeClip);
  undoS.concat(redoS).forEach(s => s.list.forEach(e => disposeClip(e.c)));
  undoS = []; redoS = []; updateUR();
  clips = []; head = 0; clipSeq = 0; setShown(null);
  pool.forEach(p => { p.removeAttribute('src'); delete p.dataset.url; });
  $('menu').hidden = true;
  showLive();
}

/* ---------- screen state ---------- */
function renderAll() {
  setTopH();
  syncStill();
  $('count').textContent = clips.length + '/' + MAX_CLIPS + (typeof pjFlag === 'function' ? pjFlag() : '');
  const full = clips.length >= MAX_CLIPS;
  app.classList.toggle('recording', recording);
  app.classList.toggle('playing', playing);
  app.classList.toggle('editing', selected >= 0);
  recBtn.classList.toggle('on', recording);
  updateUR();
  recBtn.disabled = !stream || exporting || (full && !recording);
  flipBtn.disabled = recording || exporting || mode === 'review';
  flipBtn.style.visibility = mode === 'review' ? 'hidden' : '';
  const lensOk = mode === 'live' && facing === 'environment' && backCams.length > 1;
  $('lens').hidden = !lensOk;
  if (lensOk) { const i = backCams.indexOf(lensId); $('lens').textContent = 'Lens ' + ((i < 0 ? 0 : i) + 1) + '/' + backCams.length; $('lens').disabled = recording || exporting; }
  updateZoomUI();
  playBtn.disabled = !clips.length || recording || exporting;
  const want = playing ? 'pause' : 'play';
  if (playBtn.dataset.icon !== want) { playBtn.dataset.icon = want; playBtn.innerHTML = playing ? ICON_PAUSE : ICON_PLAY; }
  $('center-play').hidden = !(mode === 'review' && !playing && !recording && !exporting && selected < 0 && clips.length > 0);
  $('center-split').hidden = $('center-play').hidden;
  $('rec').classList.toggle('away', playing || exporting);          // clear the picture while watching it back
  saveBtn.disabled = !clips.length || recording || exporting;
  clearBtn.disabled = !clips.length || recording || exporting;
  $('golive').hidden = mode !== 'review' || recording;
  notesBtn.hidden = mode !== 'review' || recording || !clips.some(c => (c.note || '').trim());
  if (full && !recording) say('10 clips. Clear all (menu) to start again.');
  else if ($('msg').textContent.startsWith('10 clips')) say('');
  $('engine-info').textContent = !WC_OK ? 'Engine: video player (this phone lacks frame decoding)'
    : !clips.length ? 'Engine: frame decoder (ready)'
    : clips.some(c => !c.ready) ? 'Engine: preparing clip...'
    : useWC() ? 'Engine: frame decoder (seamless cuts)'
    : 'Engine: video player. ' + ((clips.find(c => c.why) || {}).why || '');
  renderTimeline();
  markNow(playing ? (locate(head) || {}).i : -1);
  updatePlayhead();
  if (selected >= 0) renderEdit();
}

/* ---------- buttons ---------- */
recBtn.onclick = () => (recording ? stopRec() : startRec());
flipBtn.onclick = () => { facing = facing === 'environment' ? 'user' : 'environment'; startCamera(); };
playBtn.onclick = togglePlay;
$('center-play').innerHTML = ICON_PLAY;
$('center-play').onclick = e => { e.stopPropagation(); togglePlay(); };
saveBtn.onclick = saveVideo;
clearBtn.onclick = clearAll;
const monoBtn = $('mono');
function applyMono(on) { app.classList.toggle('mono', on); app.classList.toggle('mono-css', on && !MONO_CTX); monoBtn.classList.toggle('on', on); if (mode === 'review' && !playing && !view.hidden) { if (shown) redraw(); } }
applyMono(lsGet('pv_mono') === '1');
monoBtn.onclick = () => { const on = !app.classList.contains('mono'); lsSet('pv_mono', on ? '1' : '0'); applyMono(on); };
$('golive').onclick = () => { closeEdit(); showLive(); };
$('more').onclick = () => { $('menu').hidden = !$('menu').hidden; };
window.addEventListener('pointerdown', e => {
  const t = e.target;
  dbg('down ' + (t.id || t.className || t.tagName) + ' ' + Math.round(e.clientX) + ',' + Math.round(e.clientY) + ' mode=' + mode + ' head=' + head.toFixed(2) + ' tab=' + tab);
}, true);

/* ---------- camera report: what this phone + Chrome really allow ---------- */
async function cameraReport() {
  const out = [], P = s => { out.push(s); $('rep-text').textContent = out.join('\n'); };
  $('rep').hidden = false; $('menu').hidden = true;
  P('PreVizzy ' + APP_VER + ' camera report');
  P(navigator.userAgent.replace(/^Mozilla\/5.0 /, ''));
  const sup = navigator.mediaDevices.getSupportedConstraints ? Object.keys(navigator.mediaDevices.getSupportedConstraints()) : [];
  P('\nCHROME KNOWS THESE CAMERA CONTROLS:\n' + sup.join(', '));
  const fmt = v => v && typeof v === 'object' ? (Array.isArray(v) ? v.join('/') : (v.min !== undefined ? v.min + '..' + v.max : JSON.stringify(v))) : String(v);
  const show = o => Object.keys(o).filter(k => k !== 'deviceId' && k !== 'groupId').map(k => '  ' + k + ': ' + fmt(o[k])).join('\n');
  if (track) {
    try { P('\nOPEN LENS - NOW DOING:\n' + show(track.getSettings())); } catch (e) {}
    try { P('\nOPEN LENS - THIS PHONE CAN SET:\n' + show(track.getCapabilities())); } catch (e) { P('capabilities: none'); }
  }
  P('\nRESOLUTION TESTS (this lens, each asked exactly):');
  const id = lensId, wasLive = !!stream;
  if (wasLive) stopCamera();
  const tests = [[1280, 720, 30], [1920, 1080, 30], [1920, 1080, 60], [2560, 1440, 30], [3840, 2160, 30], [3840, 2160, 60]];
  for (const [w, h, f] of tests) {
    const v = { width: { exact: w }, height: { exact: h }, frameRate: { exact: f } };
    if (id) v.deviceId = { exact: id }; else v.facingMode = { ideal: 'environment' };
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: v });
      const st = s.getVideoTracks()[0].getSettings();
      s.getTracks().forEach(t => t.stop());
      P('  ' + w + 'x' + h + ' @' + f + ': OK, got ' + st.width + 'x' + st.height + ' @' + Math.round(st.frameRate || 0));
    } catch (e) { P('  ' + w + 'x' + h + ' @' + f + ': NO (' + (e.name || e) + ')'); }
    await new Promise(r => setTimeout(r, 250));
  }
  P('\nRECORDER (MediaRecorder) CAN SAVE:');
  const mts = ['video/mp4;codecs=avc1.42E01E', 'video/mp4;codecs=avc1.640028', 'video/mp4;codecs=hvc1.1.6.L120.90', 'video/mp4;codecs=hvc1.2.4.L153.B0', 'video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm;codecs=vp09.02.10.10', 'video/webm;codecs=av01.0.08M.10'];
  for (const t of mts) P('  ' + t.replace('video/', '') + ': ' + (window.MediaRecorder && MediaRecorder.isTypeSupported(t) ? 'yes' : 'no'));
  P('\nENCODER (WebCodecs) 1080p:');
  const ecs = [['H.264 High 8-bit', 'avc1.640028'], ['HEVC Main 8-bit', 'hvc1.1.6.L120.90'], ['HEVC Main10 10-bit', 'hvc1.2.4.L153.B0'], ['VP9 10-bit', 'vp09.02.10.10'], ['AV1 10-bit', 'av01.0.08M.10']];
  for (const [n, cc] of ecs) {
    try {
      const r = window.VideoEncoder ? await VideoEncoder.isConfigSupported({ codec: cc, width: 1920, height: 1080, framerate: 30, bitrate: 8e6 }) : null;
      P('  ' + n + ': ' + (r && r.supported ? 'yes' : 'no'));
    } catch (e) { P('  ' + n + ': no'); }
  }
  try { P('\nSCREEN: HDR ' + (matchMedia('(dynamic-range: high)').matches ? 'yes' : 'no') + ', wide colour ' + (matchMedia('(color-gamut: p3)').matches ? 'yes' : 'no')); } catch (e) {}
  P('\n(done - screenshot this and send it)');
  if (wasLive) startCamera();
}
const TERMS = "PreVizzy licence\n\nCopyright (c) 2026 John Stockton (GitHub: johnstocktonnudge-glitch). All rights reserved except as stated here.\n\n1. Free to use. You may use PreVizzy for any purpose, personal or commercial, including on paid film, video or other client work, free of charge.\n\n2. Not for sale. You may not sell, resell, rent, lease or sublicense PreVizzy, or any copy or modified version of it. You may not put it inside anything you charge for (an app store listing, a paid bundle, a paid course or a subscription). Using it while you work for paying clients is fine. Charging for the app itself is not.\n\n3. Sharing. You may share a link to PreVizzy, or pass on an unmodified copy, free of charge, as long as this licence and the copyright notice stay with it.\n\n4. Changes. You may change a copy for your own use. You may not publish or distribute changed versions without written permission.\n\n5. Ownership. John Stockton owns PreVizzy, its name, its icons and its design. This licence does not transfer ownership or any other right to you. You may not claim it as your own, remove the notices, or register or claim ownership of it or its name.\n\n6. No warranty. PreVizzy is provided \"as is\", with no promise that it will work, be error free, or keep your data safe. You download and use PreVizzy entirely at your own risk. To the fullest extent the law allows, the owner is not liable for any loss or damage of any kind from downloading, installing or using it, including damage to or problems with your phone, tablet, computer, camera, storage card, other equipment or files, and lost footage, data, time or money. Nothing here limits any liability that the law does not allow to be limited. Back up your work with Save project.\n\n7. Privacy. Your clips and projects stay on your own device. The camera picture is never sent anywhere. The app collects nothing. When online it loads its own files and checks for updates.\n\n8. Other people's code. The code in this app was written for it and has no outside libraries.\n\n9. Ending. If you break these terms, your permission to use PreVizzy ends. This licence is governed by the law of England and Wales.\n";
$('howbtn').onclick = () => { $('howto').hidden = false; $('menu').hidden = true; $('howto').scrollTop = 0; };
$('how-close').onclick = $('how-close2').onclick = () => { $('howto').hidden = true; };
$('termsbtn').onclick = () => { $('rep-text').textContent = 'PreVizzy ' + APP_VER + '\n\n' + TERMS; $('rep').hidden = false; $('menu').hidden = true; };
$('repbtn').onclick = () => { if (recording || exporting) { say('Stop first.', 2000); return; } cameraReport(); };
$('rep-close').onclick = () => { $('rep').hidden = true; };
$('dbgbtn').onclick = () => { const d = $('dbg'); d.hidden = !d.hidden; $('dbgbtn').textContent = d.hidden ? 'Show debug log' : 'Hide debug log'; d.textContent = dbgLines.join('\n'); $('menu').hidden = true; };
stage.addEventListener('click', e => {
  if (e.target.closest('button')) return;
  $('menu').hidden = true;
  if (playing) { stopPlay(); return; }
  if (!stream && !recording && !exporting && mode === 'live') startCamera();
});

/* ---------- updates ---------- */
$('ver').textContent = 'PreVizzy ' + APP_VER;
$('update').onclick = async () => {
  const m = $('update-msg');
  m.textContent = 'Checking...';
  try {
    const r = await fetch('app.js?nocache=' + Date.now(), { cache: 'no-store' });
    const found = (await r.text()).match(/APP_VER\s*=\s*'([^']+)'/);
    if (found && found[1] !== APP_VER) {
      if (clips.length && !confirm(found[1] + ' is ready. Updating clears your clips. Update now?')) { m.textContent = found[1] + ' is ready'; return; }
      m.textContent = 'Downloading ' + found[1] + '...';
      // Ask the service worker to fetch the new version as a whole. The saved copy stays
      // in place until the new one has fully arrived, so a lost signal can never leave the app empty.
      const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
      if (!reg) { location.replace(location.pathname + '?v=' + encodeURIComponent(found[1]) + '&t=' + Date.now()); return; }
      const oldActive = reg.active;
      const done = new Promise((res, rej) => {
        navigator.serviceWorker.addEventListener('controllerchange', () => res(), { once: true });
        const poll = setInterval(() => { if (reg.active && reg.active !== oldActive && reg.active.state === 'activated') { clearInterval(poll); res(); } }, 300);
        reg.addEventListener('updatefound', () => {
          const w = reg.installing;
          if (w) w.addEventListener('statechange', () => { if (w.state === 'redundant' && reg.active === oldActive) rej(new Error('install failed')); });
        });
        setTimeout(() => rej(new Error('timeout')), 60000);
      });
      try { await reg.update(); await done; }
      catch (e) { m.textContent = 'Download failed - still on ' + APP_VER + '. Try again with a better signal.'; return; }
      location.replace(location.pathname + '?v=' + encodeURIComponent(found[1]) + '&t=' + Date.now());
    } else {
      m.textContent = 'Up to date (' + APP_VER + ')';
    }
  } catch (e) {
    m.textContent = 'Cannot check (offline?)';
  }
};

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

// let go of the camera when the app closes or reloads, so the next start is clean
window.addEventListener('pagehide', stopCamera);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !recording && !exporting && mode === 'live') {
    const t = stream && stream.getVideoTracks()[0];
    if (!t || t.readyState === 'ended') startCamera();
  }
});

if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) say('This browser cannot use the camera.');
else startCamera();
renderAll();
