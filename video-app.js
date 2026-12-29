// Sparkless Video — bulk Veo / Gemini video watermark remover.
// demux (mp4box) → decode (WebCodecs) → find + unblend mark (video-core) →
// encode H.264 (WebCodecs) → mux MP4 with the original audio (mp4-muxer).
// Everything stays in this tab.
import { analyze, cleanPatch, frameGain, ready, trackFrame, SEARCH } from './video-core.js?v=20261229c';
import { Muxer, ArrayBufferTarget } from './vendor/mp4-muxer.mjs';

const $ = (s) => document.querySelector(s);
const SAMPLES = 24;
const items = [];
let running = false;

// ---------- support ----------
const supported = 'VideoDecoder' in window && 'VideoEncoder' in window && 'OffscreenCanvas' in window;
if (!supported) $('#unsupported').hidden = false;

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtSize = (b) => (b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, b / 1e3 | 0) + ' KB');
const fmtTime = (s) => (s >= 60 ? `${(s / 60) | 0}m ${String(Math.round(s % 60)).padStart(2, '0')}s` : `${s.toFixed(1)}s`);
const esc = (t) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const isVideo = (f) => /^video\//.test(f.type) || /\.(mp4|m4v|mov)$/i.test(f.name);

function descriptionOf(trak) {
  for (const entry of trak.mdia.minf.stbl.stsd.entries) {
    const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
    if (box) {
      const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
      box.write(stream);
      return new Uint8Array(stream.buffer, 8); // drop the box header
    }
  }
  return undefined;
}
function aacDescription(trak) {
  try {
    const esds = trak.mdia.minf.stbl.stsd.entries[0].esds;
    return esds.esd.descs[0].descs[0].data;
  } catch { return undefined; }
}

function demux(buf) {
  return new Promise((resolve, reject) => {
    const mp4 = MP4Box.createFile();
    const got = {};
    let info = null;
    mp4.onError = (e) => reject(new Error('Could not read this file as MP4/MOV (' + e + ')'));
    mp4.onReady = (i) => {
      info = i;
      const tracks = [i.videoTracks[0], i.audioTracks[0]].filter(Boolean);
      if (!i.videoTracks[0]) return reject(new Error('No video track in this file'));
      for (const t of tracks) { got[t.id] = []; mp4.setExtractionOptions(t.id, null, { nbSamples: 1000 }); }
      mp4.start();
    };
    mp4.onSamples = (id, _u, samples) => { const arr = got[id]; for (const s of samples) arr.push(s); };
    buf.fileStart = 0;
    mp4.appendBuffer(buf);
    mp4.flush();
    if (!info) return reject(new Error('Could not read this file as MP4/MOV'));
    resolve({ mp4, info, got });
  });
}

// Feed samples to a decoder without flooding it.
async function feed(decoder, samples, until = Infinity, isBusy = () => false) {
  for (let k = 0; k < samples.length && k < until; k++) {
    while (decoder.decodeQueueSize > 12 || isBusy()) await sleep(1);
    const s = samples[k];
    decoder.decode(new EncodedVideoChunk({
      type: s.is_sync ? 'key' : 'delta',
      timestamp: (s.cts * 1e6) / s.timescale,
      duration: (s.duration * 1e6) / s.timescale,
      data: s.data,
    }));
  }
}

async function pickEncoder(W, H, fps, bitrate) {
  const codecs = ['avc1.640034', 'avc1.640033', 'avc1.640032', 'avc1.64002A', 'avc1.640028', 'avc1.4D4033', 'avc1.4D4028', 'avc1.42E033', 'avc1.42E01F'];
  for (const hw of ['prefer-hardware', 'no-preference']) for (const codec of codecs) {
    const cfg = { codec, width: W, height: H, bitrate, framerate: fps, avc: { format: 'avc' }, latencyMode: 'quality', bitrateMode: 'variable', hardwareAcceleration: hw };
    try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return cfg; } catch {}
  }
  throw new Error('This browser cannot encode H.264 at ' + W + '×' + H + '. Try Chrome or Edge on a computer.');
}

// ---------- one video ----------
async function processItem(it) {
  const t0 = performance.now();
  const setP = (p, txt) => { it.progress = p; if (txt) it.msg = txt; render(it); updateTotals(); };
  setP(0.01, 'Reading file…');
  const buf = await it.file.arrayBuffer();
  const { mp4, info, got } = await demux(buf);
  const vt = info.videoTracks[0], at = info.audioTracks[0];
  const vs = got[vt.id], as = at ? got[at.id] : [];
  if (!vs.length) throw new Error('Video track is empty');
  const vtrak = mp4.getTrackById(vt.id);
  const decCfg = { codec: vt.codec.startsWith('vp08') ? 'vp8' : vt.codec, codedWidth: vt.video.width, codedHeight: vt.video.height, description: descriptionOf(vtrak) };
  if (!(await VideoDecoder.isConfigSupported(decCfg)).supported) throw new Error(`This browser can't decode ${vt.codec} video`);

  const dur = vt.duration / vt.timescale || vs.length / 24;
  const fps = Math.max(1, Math.round((vs.length / dur) * 100) / 100);
  it.meta = `${vt.video.width}×${vt.video.height} · ${fmtTime(dur)} · ${Math.round(fps)} fps`;

  // ---- pass 1: sample frames from the bottom-right corner ----
  setP(0.03, 'Looking for the watermark…');
  const total = vs.length, want = new Set();
  const nS = Math.min(SAMPLES, total);
  for (let k = 0; k < nS; k++) want.add(Math.round((k * (total - 1)) / Math.max(1, nS - 1)));
  const lastWanted = Math.max(...want);
  let W = 0, H = 0, rx = 0, ry = 0, rw = 0, rh = 0, sCanvas = null, sCtx = null;
  const samples = [];
  let seen = 0, firstFrame = null, sampleErr = null;
  const sdec = new VideoDecoder({
    output: (frame) => {
      const idx = seen++;
      if (!W) {
        W = frame.displayWidth & ~1; H = frame.displayHeight & ~1;
        rx = Math.round(W * SEARCH.x0); ry = Math.round(H * SEARCH.y0); rw = W - rx; rh = H - ry;
        sCanvas = new OffscreenCanvas(W, H); sCtx = sCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (want.has(idx)) {
        sCtx.drawImage(frame, 0, 0);
        samples.push(sCtx.getImageData(rx, ry, rw, rh).data);
        if (!firstFrame && idx >= Math.min(total - 1, Math.round(total * 0.3))) firstFrame = sCtx.getImageData(0, 0, W, H);
        it.progress = 0.03 + 0.12 * (samples.length / nS); render(it);
      }
      frame.close();
    },
    error: (e) => { sampleErr = e; },
  });
  sdec.configure(decCfg);
  // decode only up to the last needed frame's sample (plus reorder slack)
  await feed(sdec, vs, Math.min(vs.length, lastWanted + 8));
  await sdec.flush().catch((e) => { sampleErr = sampleErr || e; });
  sdec.close();
  if (sampleErr) throw new Error('Decoding failed: ' + (sampleErr.message || sampleErr));

  setP(0.16, 'Measuring the mark…');
  await sleep(0);
  await ready();
  const det = analyze(samples, rw, rh, { W, H, rx, ry });
  it.debug = { samples: samples.length, W, H, rx, ry, kind: det.kind, reason: det.reason, score: det.score };
  if (!det.found) {
    it.status = 'skipped'; it.msg = 'No Veo / Gemini watermark found — left untouched';
    return;
  }
  const bx = rx + det.box.x, by = ry + det.box.y, bw = det.box.w, bh = det.box.h;
  it.box = { x: bx, y: by, w: bw, h: bh };
  if (firstFrame) makePreview(it, firstFrame, W, H, det);

  // ---- pass 2: clean every frame and re-encode ----
  let srcBytes = 0; for (const s of vs) srcBytes += s.size;
  const bitrate = Math.round(Math.min(60e6, Math.max(2.5e6, ((srcBytes * 8) / dur) * 1.35)));
  const encCfg = await pickEncoder(W, H, fps, bitrate);

  let audio = null;
  if (at && /^mp4a/i.test(at.codec)) {
    audio = { codec: at.codec, channels: at.audio.channel_count, rate: at.audio.sample_rate, desc: aacDescription(mp4.getTrackById(at.id)) };
  } else if (at) it.note = 'Audio codec ' + at.codec + ' is not kept';

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: { codec: 'avc', width: W, height: H },
    audio: audio ? { codec: 'aac', numberOfChannels: audio.channels, sampleRate: audio.rate } : undefined,
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  let encErr = null, decErr = null, done = 0;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => { encErr = e; },
  });
  encoder.configure(encCfg);

  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const gop = Math.max(1, Math.round(fps * 2));
  const aS = new Float32Array(det.alpha.length), cS = new Float32Array(det.alpha.length);
  let gain = 1, gbuf, gFirst = true;
  // AI-upscaled exports redraw the mark each frame (it wobbles): follow it per frame
  const wobbly = det.kind === 'sparkle' && det.score < 0.93, track = {};
  it.debug.wobbly = wobbly;
  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        ctx.drawImage(frame, 0, 0);
        const ts = frame.timestamp, d = frame.duration ?? Math.round(1e6 / fps);
        frame.close();
        const img = ctx.getImageData(bx, by, bw, bh);
        if (wobbly) {
          const fa = trackFrame(img.data, bw, bh, det, track);
          cleanPatch(img.data, bw, bh, fa.alpha, fa.mask, fa.alphaC);
          ctx.putImageData(img, bx, by);
        } else {
        // The mark's strength can drift inside a clip. Follow it slowly (heavy
        // smoothing, so busy textures don't make it flicker).
        {
          const fg = frameGain(img.data, bw, bh, det.alpha, det.mask, gbuf); gbuf = fg.buf;
          const gi = Math.max(0.3, Math.min(1.2, fg.gain));
          gain = gFirst ? gi : gain + (gi - gain) * 0.12; gFirst = false;
          const g = Math.abs(gain - 1) < 0.08 ? 1 : Math.max(0.35, Math.min(1.12, gain));
          let al = det.alpha, ac = det.alphaC;
          if (g !== 1) { for (let i = 0; i < aS.length; i++) { aS[i] = Math.min(0.9, det.alpha[i] * g); cS[i] = Math.min(0.9, det.alphaC[i] * g); } al = aS; ac = cS; }
          cleanPatch(img.data, bw, bh, al, det.mask, ac);
          ctx.putImageData(img, bx, by);
        }
        }
        const out = new VideoFrame(canvas, { timestamp: ts, duration: d });
        encoder.encode(out, { keyFrame: done % gop === 0 });
        out.close();
        done++;
        if (done % 6 === 0) { it.progress = 0.18 + 0.78 * (done / total); it.msg = `Cleaning frame ${done} / ${total}`; render(it); updateTotals(); }
      } catch (e) { decErr = e; try { frame.close(); } catch {} }
    },
    error: (e) => { decErr = e; },
  });
  decoder.configure(decCfg);
  await feed(decoder, vs, Infinity, () => encoder.encodeQueueSize > 6 || !!decErr || !!encErr);
  await decoder.flush();
  decoder.close();
  await encoder.flush();
  encoder.close();
  if (decErr || encErr) throw new Error((decErr || encErr).message || String(decErr || encErr));

  if (audio) {
    let first = true;
    for (const s of as) {
      const meta = first ? { decoderConfig: { codec: audio.codec, numberOfChannels: audio.channels, sampleRate: audio.rate, description: audio.desc } } : undefined;
      muxer.addAudioChunkRaw(new Uint8Array(s.data), 'key', (s.cts * 1e6) / s.timescale, (s.duration * 1e6) / s.timescale, meta);
      first = false;
    }
  }
  setP(0.98, 'Packing MP4…');
  muxer.finalize();
  it.blob = new Blob([target.buffer], { type: 'video/mp4' });
  it.url = URL.createObjectURL(it.blob);
  it.status = 'done';
  const secs = (performance.now() - t0) / 1000;
  it.speed = dur / secs;
  it.msg = `Cleaned in ${fmtTime(secs)} · ${fmtSize(it.blob.size)}${audio ? ' · audio kept' : at ? '' : ' · no audio track'}`;
  if ($('#autoDl').classList.contains('on')) download(it);
}

// Before / after zoom of the corner, from a frame ~30% into the clip.
function makePreview(it, full, W, H, det) {
  const { x, y, w, h } = it.box;
  const pad = Math.round(Math.max(w, h) * 0.6);
  const cx = Math.max(0, x - pad), cy = Math.max(0, y - pad);
  const cw = Math.min(W, x + w + pad) - cx, ch = Math.min(H, y + h + pad) - cy;
  const mk = (clean) => {
    const c = document.createElement('canvas'); c.width = cw; c.height = ch;
    const g = c.getContext('2d');
    const crop = new ImageData(cw, ch);
    for (let yy = 0; yy < ch; yy++) crop.data.set(full.data.subarray(((cy + yy) * W + cx) * 4, ((cy + yy) * W + cx + cw) * 4), yy * cw * 4);
    if (clean) {
      const p = new Uint8ClampedArray(w * h * 4);
      for (let yy = 0; yy < h; yy++) p.set(crop.data.subarray(((y - cy + yy) * cw + x - cx) * 4, ((y - cy + yy) * cw + x - cx + w) * 4), yy * w * 4);
      cleanPatch(p, w, h, det.alpha, det.mask, det.alphaC);
      for (let yy = 0; yy < h; yy++) crop.data.set(p.subarray(yy * w * 4, (yy + 1) * w * 4), ((y - cy + yy) * cw + x - cx) * 4);
    }
    g.putImageData(crop, 0, 0);
    return c.toDataURL('image/jpeg', 0.9);
  };
  it.preview = { before: mk(false), after: mk(true) };
}

// ---------- queue ----------
function addFiles(list) {
  const files = [...list].filter(isVideo);
  if (!files.length) return toast('Add MP4 or MOV videos');
  for (const f of files) {
    const it = { id: Math.random().toString(36).slice(2), file: f, name: f.name, status: 'queued', progress: 0, msg: 'Waiting…' };
    items.push(it);
    $('#list').appendChild(cardFor(it));
  }
  $('#panel').classList.add('has');
  updateTotals();
  run();
}
window.__sparklessAddFiles = addFiles; window.__sparklessItems = items; // handy for testing from the console

async function run() {
  if (running || !supported) return;
  running = true;
  try {
    for (;;) {
      const it = items.find((i) => i.status === 'queued');
      if (!it) break;
      it.status = 'working';
      render(it);
      try { await processItem(it); }
      catch (e) { console.error(e); it.status = 'error'; it.msg = (e && e.message) || String(e); }
      it.progress = 1;
      render(it); updateTotals();
      await sleep(30);
    }
  } finally { running = false; }
}

// ---------- UI ----------
function cardFor(it) {
  const el = document.createElement('div');
  el.className = 'vcard'; el.id = 'v-' + it.id;
  el.innerHTML = `
    <div class="vthumb"><span class="ph">▶</span></div>
    <div class="vbody">
      <div class="vtop"><b class="vname" title="${esc(it.name)}">${esc(it.name)}</b><span class="vstate"></span></div>
      <div class="vmeta mono"></div>
      <div class="vbar"><i></i></div>
      <div class="vmsg"></div>
    </div>
    <div class="vact">
      <button class="btn sm" data-a="play" hidden>Preview</button>
      <button class="btn sm primary" data-a="dl" hidden>Download</button>
      <button class="btn sm ghost" data-a="rm" title="Remove">✕</button>
    </div>`;
  el.addEventListener('click', (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
    if (a === 'dl') download(it);
    if (a === 'play') openPlayer(it);
    if (a === 'rm') remove(it);
  });
  render(it, el);
  return el;
}

function render(it, el = document.getElementById('v-' + it.id)) {
  if (!el) return;
  const st = { queued: ['Queued', ''], working: ['Working', 'run'], done: ['Clean', 'ok'], skipped: ['No mark', 'warn'], error: ['Failed', 'bad'] }[it.status];
  const s = el.querySelector('.vstate'); s.textContent = st[0]; s.className = 'vstate ' + st[1];
  el.querySelector('.vmeta').textContent = [fmtSize(it.file.size), it.meta].filter(Boolean).join(' · ');
  el.querySelector('.vbar i').style.width = Math.round((it.progress || 0) * 100) + '%';
  el.querySelector('.vbar').classList.toggle('hide', it.status !== 'working');
  el.querySelector('.vmsg').textContent = it.msg + (it.note ? ' · ' + it.note : '');
  el.querySelector('[data-a=dl]').hidden = it.status !== 'done';
  el.querySelector('[data-a=play]').hidden = it.status !== 'done';
  el.querySelector('[data-a=rm]').hidden = it.status === 'working';
  if (it.preview && !el.dataset.pv) {
    el.dataset.pv = 1;
    el.querySelector('.vthumb').innerHTML = `<img src="${it.preview.after}" alt="after"><img class="bf" src="${it.preview.before}" alt="before"><span class="tag">hover = before</span>`;
  }
}

function updateTotals() {
  const c = (s) => items.filter((i) => i.status === s).length;
  $('#sTotal').textContent = items.length;
  $('#sDone').textContent = c('done');
  $('#sSkip').textContent = c('skipped');
  $('#sErr').textContent = c('error');
  const sp = items.filter((i) => i.speed);
  $('#sSpeed').textContent = sp.length ? (sp.reduce((a, i) => a + i.speed, 0) / sp.length).toFixed(1) + '× realtime' : '—';
  const p = items.length ? items.reduce((a, i) => a + (i.status === 'queued' ? 0 : i.status === 'working' ? i.progress : 1), 0) / items.length : 0;
  $('#prog').style.width = (p * 100).toFixed(1) + '%';
  const n = c('done');
  $('#zipBtn').disabled = n === 0;
  $('#zipBtn').textContent = n > 1 ? `Download all (${n}) · ZIP` : n === 1 ? 'Download all · ZIP' : 'Download all';
}

function download(it) {
  const a = document.createElement('a');
  a.href = it.url; a.download = it.name; // exact original file name
  document.body.appendChild(a); a.click(); a.remove();
}

function remove(it) {
  const i = items.indexOf(it); if (i < 0 || it.status === 'working') return;
  items.splice(i, 1);
  if (it.url) URL.revokeObjectURL(it.url);
  document.getElementById('v-' + it.id)?.remove();
  if (!items.length) $('#panel').classList.remove('has');
  updateTotals();
}

function openPlayer(it) {
  const m = $('#player');
  m.querySelector('video').src = it.url;
  m.querySelector('.pname').textContent = it.name;
  m.hidden = false;
  m.querySelector('video').play().catch(() => {});
}
$('#player').addEventListener('click', (e) => {
  if (e.target.id === 'player' || e.target.closest('.pclose')) { const v = $('#player video'); v.pause(); v.removeAttribute('src'); v.load(); $('#player').hidden = true; }
});

let toastT;
function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('on'), 2600); }

// ---------- ZIP (store only — video doesn't compress) ----------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
async function makeZip(entries) {
  const enc = new TextEncoder(), parts = [], central = [];
  let off = 0;
  const used = new Set();
  for (const { name, blob } of entries) {
    let n = name, k = 2;
    while (used.has(n.toLowerCase())) { n = name.replace(/(\.[^.]+)?$/, ` (${k++})$1`); }
    used.add(n.toLowerCase());
    const data = new Uint8Array(await blob.arrayBuffer()), nm = enc.encode(n), crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, nm.length, true);
    parts.push(lh, nm, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, nm.length, true); ch.setUint32(42, off, true);
    central.push(ch, nm);
    off += 30 + nm.length + data.length;
  }
  const csize = central.reduce((a, p) => a + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, csize, true); end.setUint32(16, off, true);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}
$('#zipBtn').addEventListener('click', async () => {
  const done = items.filter((i) => i.status === 'done');
  if (!done.length) return;
  const b = $('#zipBtn'); b.disabled = true; b.textContent = 'Zipping…';
  try {
    const zip = await makeZip(done.map((i) => ({ name: i.name, blob: i.blob })));
    const a = document.createElement('a'); a.href = URL.createObjectURL(zip); a.download = 'sparkless-videos.zip';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  } catch (e) { toast('ZIP failed: ' + e.message); }
  updateTotals();
});

// ---------- inputs ----------
const fileIn = $('#fileIn'), dirIn = $('#dirIn'), drop = $('#drop');
$('#pickFiles').addEventListener('click', (e) => { e.stopPropagation(); fileIn.click(); });
$('#pickFolder').addEventListener('click', (e) => { e.stopPropagation(); dirIn.click(); });
drop.addEventListener('click', () => fileIn.click());
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileIn.click(); } });
fileIn.addEventListener('change', () => { addFiles(fileIn.files); fileIn.value = ''; });
dirIn.addEventListener('change', () => { addFiles(dirIn.files); dirIn.value = ''; });
for (const ev of ['dragenter', 'dragover']) window.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) window.addEventListener(ev, (e) => { e.preventDefault(); if (ev === 'drop' || e.target === document.documentElement) drop.classList.remove('over'); });
window.addEventListener('drop', async (e) => {
  const dt = e.dataTransfer; if (!dt) return;
  const out = [];
  const walk = async (entry) => {
    if (entry.isFile) out.push(await new Promise((r, j) => entry.file(r, j)));
    else if (entry.isDirectory) {
      const rd = entry.createReader();
      for (;;) { const batch = await new Promise((r, j) => rd.readEntries(r, j)); if (!batch.length) break; for (const x of batch) await walk(x); }
    }
  };
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (entries.length) { for (const en of entries) await walk(en); addFiles(out); }
  else addFiles(dt.files);
});
$('#clearAll').addEventListener('click', () => { for (const it of [...items]) remove(it); });
for (const sw of document.querySelectorAll('.switch')) {
  const flip = () => { sw.classList.toggle('on'); sw.setAttribute('aria-checked', sw.classList.contains('on')); };
  sw.addEventListener('click', flip);
  sw.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); flip(); } });
}
window.addEventListener('beforeunload', (e) => { if (running) { e.preventDefault(); e.returnValue = ''; } });
