// Sparkless video core — finds a fixed, semi-transparent white overlay
// (Veo text mark, Gemini sparkle) in a clip and reverses its blend.
//
//   watermarked = a * 255 + (1 - a) * original
//   original    = (watermarked - a * 255) / (1 - a)
//
// The mark never moves while the scene does, so its alpha is measured from
// the clip itself: sample ~24 frames, estimate what is under the mark from the
// pixels around it, and fit `a` per pixel by least squares across samples.
// Pure functions on RGBA buffers: browser main thread, worker or Node.

import { ready as engineReady, alphaFor } from './engine.js?v=20261229c';
export const ready = engineReady;

// Part of the frame that is searched (bottom-right corner, as fractions).
export const SEARCH = { x0: 0.5, y0: 0.55 };

const MAX_A = 0.9;      // above this the solve is mostly noise → use fill
// Codec quantisation already flattened the colour under the mark; undoing the full
// blend on chroma over-saturates it (orange/green ghosts), so colour gets 70%.
const CHROMA = 0.7;
const FILL_FROM = 0.7;  // start mixing the fill in from here

// ---------- small image helpers ----------
function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let s = 0, n = 0; const row = y * w;
    for (let x = -r; x < w; x++) {
      const xa = x + r, xr = x - r - 1;
      if (xa < w) { s += src[row + xa]; n++; }
      if (xr >= 0) { s -= src[row + xr]; n--; }
      if (x >= 0) tmp[row + x] = s / n;
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let y = -r; y < h; y++) {
      const ya = y + r, yr = y - r - 1;
      if (ya < h) { s += tmp[ya * w + x]; n++; }
      if (yr >= 0) { s -= tmp[yr * w + x]; n--; }
      if (y >= 0) out[y * w + x] = s / n;
    }
  }
  return out;
}

function dilate(m, w, h, r) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!m[y * w + x]) continue;
    for (let dy = -r; dy <= r; dy++) {
      const yy = y + dy; if (yy < 0 || yy >= h) continue;
      for (let dx = -r; dx <= r; dx++) {
        const xx = x + dx; if (xx >= 0 && xx < w) out[yy * w + xx] = 1;
      }
    }
  }
  return out;
}

function components(m, w, h) {
  const lab = new Int32Array(w * h).fill(-1), comps = [], st = [];
  for (let i = 0; i < w * h; i++) {
    if (!m[i] || lab[i] >= 0) continue;
    const c = { id: comps.length, n: 0, x0: w, y0: h, x1: -1, y1: -1 };
    lab[i] = c.id; st.push(i);
    while (st.length) {
      const p = st.pop(), x = p % w, y = (p / w) | 0;
      c.n++; if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (m[q] && lab[q] < 0) { lab[q] = c.id; st.push(q); }
      }
    }
    comps.push(c);
  }
  return { lab, comps };
}

// Fill masked pixels of one channel from their surroundings (Gauss–Seidel
// diffusion, alternating sweep direction). `ch` is an interleaved RGBA offset.
function fillChannel(rgba, w, h, mask, ch, out, iters) {
  let sum = 0, n = 0;
  for (let i = 0; i < w * h; i++) { const v = rgba[i * 4 + ch]; out[i] = v; if (!mask[i]) { sum += v; n++; } }
  const mean = n ? sum / n : 128;
  for (let i = 0; i < w * h; i++) if (mask[i]) out[i] = mean;
  for (let it = 0; it < iters; it++) {
    const fwd = (it & 1) === 0;
    for (let k = 0; k < w * h; k++) {
      const i = fwd ? k : w * h - 1 - k;
      if (!mask[i]) continue;
      const x = i % w, y = (i / w) | 0;
      let s = 0, c = 0;
      if (x > 0) { s += out[i - 1]; c++; }
      if (x < w - 1) { s += out[i + 1]; c++; }
      if (y > 0) { s += out[i - w]; c++; }
      if (y < h - 1) { s += out[i + w]; c++; }
      out[i] = s / c;
    }
  }
}

// BT.601 full-range: white is Y=255, Cb=Cr=128 — so the mark blends Y toward 255
// and chroma toward neutral, each with its own alpha.
function toLuma(p, n) { for (let i = 0; i < n; i++) p[i * 4] = 0.299 * p[i * 4] + 0.587 * p[i * 4 + 1] + 0.114 * p[i * 4 + 2]; }


// Least-squares alpha per pixel on luma over a box of the search region:
//   Y - O = a (255 - O),  O = what the surroundings say is under the mark.
function fitAlpha(samples, rw, bx, by, bw, bh, mask) {
  const num = new Float64Array(bw * bh), den = new Float64Array(bw * bh);
  const patch = new Uint8ClampedArray(bw * bh * 4), fill = new Float32Array(bw * bh);
  const iters = Math.max(40, Math.min(160, Math.max(bw, bh)));
  for (const s of samples) {
    for (let y = 0; y < bh; y++) patch.set(s.subarray(((by + y) * rw + bx) * 4, ((by + y) * rw + bx + bw) * 4), y * bw * 4);
    toLuma(patch, bw * bh);
    fillChannel(patch, bw, bh, mask, 0, fill, iters);
    for (let i = 0; i < bw * bh; i++) {
      if (!mask[i]) continue;
      const O = fill[i], W = patch[i * 4], d = 255 - O;
      num[i] += (W - O) * d; den[i] += d * d;
    }
  }
  return { num, den };
}

// Gemini / Veo sparkle: known shape, scales with the frame (72 px at 1080p,
// 108 or 144 px from the bottom-right corner). Checked against the clip itself.
function knownSparkle(samples, rw, rh, frame) {
  const { W, H, rx, ry } = frame, k = Math.min(W, H) / 1080;
  const size0 = Math.max(24, Math.round(72 * k));
  const seen = new Set();
  let best = null;
  const tryAt = (variant, ax, ay, size = size0) => {
    if (ax < 6 || ay < 6 || ax + size + 6 > rw || ay + size + 6 > rh) return null;
    const key = variant + size + ':' + ax + ',' + ay; if (seen.has(key)) return null; seen.add(key);
    const pad = 6, bx = ax - pad, by = ay - pad, bw = size + 2 * pad, bh = size + 2 * pad;
    const A = alphaFor(variant, size);
    const ref = new Float32Array(bw * bh), mask = new Uint8Array(bw * bh);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) ref[(y + pad) * bw + x + pad] = A[y * size + x];
    for (let i = 0; i < bw * bh; i++) mask[i] = ref[i] > 0.01 ? 1 : 0;
    const dm = dilate(mask, bw, bh, 2);
    const { num, den } = fitAlpha(samples, rw, bx, by, bw, bh, dm);
    // correlate the measured alpha with the known shape, and get the overall gain
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0, gn = 0, gd = 0;
    for (let i = 0; i < bw * bh; i++) {
      if (!dm[i] || den[i] <= 0) continue;
      const a = num[i] / den[i], b = ref[i];
      sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
      gn += num[i] * b; gd += den[i] * b * b;
    }
    const cov = sab - (sa * sb) / n, va = saa - (sa * sa) / n, vb = sbb - (sb * sb) / n;
    const ncc = va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : 0;
    const r = { ncc, gain: gd > 0 ? gn / gd : 0, bx, by, bw, bh, ref, dm, variant, ax, ay, num, den, size };
    if (!best || ncc > best.ncc) best = r;
    return r;
  };
  // coarse: each known layout; fine: ±2 px around the best one
  // Video marks measure ~0.5 opacity at the centre on every clip checked — the V1 shape.
  for (const margin of [108, 144, 64, 192]) for (const variant of ['V1']) {
    const m = Math.round(margin * k);
    tryAt(variant, W - m - size0 - rx, H - m - size0 - ry);
  }
  if (best && best.ncc > 0.3) {
    const c = best;
    for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) if (Math.abs(dx) + Math.abs(dy) <= 2) tryAt(c.variant, c.ax + dx, c.ay + dy);
    // size: the mark may be rounded differently at this resolution (keep the corner it hugs)
    const c2 = best;
    for (const d of [-3, -2, -1, 1, 2, 3]) {
      const sz = c2.size + d;
      for (const [ox, oy] of [[0, 0], [-d, -d], [-Math.round(d / 2), -Math.round(d / 2)]]) tryAt(c2.variant, c2.ax + ox, c2.ay + oy, sz);
    }
    const c3 = best;
    for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) tryAt(c3.variant, c3.ax + dx, c3.ay + dy, c3.size);
  }
  if (!best || best.ncc < 0.55 || best.gain < 0.25) return null;
  // sub-pixel: slide the known shape by quarter pixels against the measured map
  {
    const b = best, meas = new Float32Array(b.bw * b.bh), wts = new Float32Array(b.bw * b.bh);
    for (let i = 0; i < meas.length; i++) if (b.dm[i] && b.den[i] > 0) { meas[i] = b.num[i] / b.den[i]; wts[i] = 1; }
    const nccOf = (r) => { let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
      for (let i = 0; i < r.length; i++) if (wts[i]) { const a = meas[i], c = r[i]; sa += a; sb += c; saa += a * a; sbb += c * c; sab += a * c; n++; }
      const cov = sab - (sa * sb) / n, va = saa - (sa * sa) / n, vb = sbb - (sb * sb) / n; return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : 0; };
    let bs = { dx: 0, dy: 0, ncc: nccOf(b.ref) };
    for (const dy of [-0.5, -0.25, 0, 0.25, 0.5]) for (const dx of [-0.5, -0.25, 0, 0.25, 0.5]) {
      if (!dx && !dy) continue;
      const v = nccOf(shift(b.ref, b.bw, b.bh, dx, dy)); if (v > bs.ncc + 1e-4) bs = { dx, dy, ncc: v };
    }
    if (bs.dx || bs.dy) { b.ref = shift(b.ref, b.bw, b.bh, bs.dx, bs.dy); b.sub = [bs.dx, bs.dy]; }
  }
  // The least-squares gain is biased by how well the surroundings predict what is
  // under the mark (static or textured shots). Re-check it frame by frame on the
  // samples and take the median correction, twice.
  const { bx, by, bw, bh } = best;
  let g = Math.min(1.3, best.gain);
  const alpha = new Float32Array(bw * bh), patch = new Uint8ClampedArray(bw * bh * 4);
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < alpha.length; i++) alpha[i] = Math.min(MAX_A, best.ref[i] * g);
    const gs = [];
    let buf;
    for (const smp of samples) {
      for (let y = 0; y < bh; y++) patch.set(smp.subarray(((by + y) * rw + bx) * 4, ((by + y) * rw + bx + bw) * 4), y * bw * 4);
      const fg = frameGain(patch, bw, bh, alpha, best.dm, buf); buf = fg.buf; gs.push(fg.gain);
    }
    gs.sort((p, q) => p - q);
    const med = gs[gs.length >> 1];
    if (med > 0.3) g = Math.min(1.3, g * med);
  }
  g = Math.max(0.5, Math.min(1.15, g));
  const soft = gauss(best.ref, bw, bh, 0.35);
  for (let i = 0; i < alpha.length; i++) alpha[i] = Math.min(MAX_A, soft[i] * g);
  return {
    found: true, kind: 'sparkle', box: { x: bx, y: by, w: bw, h: bh }, ref: best.ref,
    alpha, alphaC: gauss(alpha, bw, bh, 0.9).map((v) => v * CHROMA), mask: best.dm, score: best.ncc, meanAlpha: g, size: best.size, sub: best.sub, shape: soft,
  };
}

// ---------- detection + alpha fit ----------
/**
 * samples: array of RGBA Uint8ClampedArray, each rw×rh (the search region).
 * Returns { found, reason?, box:{x,y,w,h} (region coords), alpha, mask, score }.
 */
export function analyze(samples, rw, rh, frame) {
  const N = samples.length, P = rw * rh;
  if (N < 4) return { found: false, reason: 'clip too short' };
  if (frame) { const k = knownSparkle(samples, rw, rh, frame); if (k) return k; }
  for (const strict of [0, 1, 2]) {
    const r = analyzeFree(samples, rw, rh, strict);
    if (r.found || r.reason !== 'no watermark found') return r;
  }
  return { found: false, reason: 'no watermark found' };
}

// Shape-free search: any fixed white overlay (Veo text mark, other layouts).
function analyzeFree(samples, rw, rh, strict) {
  const N = samples.length, P = rw * rh;

  // 1. per-pixel minimum brightness over time: the mark lifts it, scenery doesn't stay bright.
  //    Plus the mean *signed* gradient: moving scenery cancels out, the fixed mark's edges add up.
  const minL = new Float32Array(P).fill(1e9), gx = new Float32Array(P), gy = new Float32Array(P), gm = new Float32Array(P);
  const L = new Float32Array(P);
  for (const s of samples) {
    for (let i = 0; i < P; i++) { const v = (s[i * 4] + s[i * 4 + 1] + s[i * 4 + 2]) / 3; L[i] = v; if (v < minL[i]) minL[i] = v; }
    for (let y = 1; y < rh - 1; y++) for (let x = 1; x < rw - 1; x++) {
      const i = y * rw + x;
      const dx = (L[i + 1] - L[i - 1]) * 2 + L[i - rw + 1] - L[i - rw - 1] + L[i + rw + 1] - L[i + rw - 1];
      const dy = (L[i + rw] - L[i - rw]) * 2 + L[i + rw - 1] - L[i - rw - 1] + L[i + rw + 1] - L[i - rw + 1];
      gx[i] += dx / N; gy[i] += dy / N; gm[i] += Math.hypot(dx, dy) / N;
    }
  }
  // 2. robust local background of that minimum (bright outliers excluded).
  let bg = boxBlur(minL, rw, rh, 10);
  for (let pass = 0; pass < 2; pass++) {
    const clipped = new Float32Array(P);
    for (let i = 0; i < P; i++) clipped[i] = Math.min(minL[i], bg[i] + 4);
    bg = boxBlur(clipped, rw, rh, 10);
  }
  const lift = new Float32Array(P), cand = new Uint8Array(P), edge = new Float32Array(P);
  for (let i = 0; i < P; i++) {
    lift[i] = minL[i] - bg[i];
    const e = Math.hypot(gx[i], gy[i]);          // consistent edge strength
    const consist = gm[i] > 0 ? e / gm[i] : 0;   // 1 = never moves
    edge[i] = consist > [0.6, 0.8, 0.9][strict] && e > [24, 36, 48][strict] ? e : 0;
    cand[i] = edge[i] > 0 || (lift[i] > [9, 14, 20][strict] && consist > [0.35, 0.6, 0.75][strict]) ? 1 : 0;
  }

  // 3. group nearby strokes (letters of "Veo", arms of the sparkle) and pick the best group.
  const grouped = dilate(cand, rw, rh, 4);
  const { lab, comps } = components(grouped, rw, rh);
  let best = null;
  for (const c of comps) {
    const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1;
    if (bw > rw * 0.6 || bh > rh * 0.6 || bw < 6 || bh < 6) continue;
    let strong = 0, lsum = 0;
    for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) {
      const i = y * rw + x;
      if (lab[i] === c.id && cand[i]) { strong++; lsum += Math.max(lift[i], 0) + edge[i] * 0.25; }
    }
    if (strong < 25) continue;
    // Marks sit near the corner: favour groups toward the bottom-right.
    const cx = (c.x0 + c.x1) / 2 / rw, cy = (c.y0 + c.y1) / 2 / rh;
    const score = lsum * (0.5 + 0.5 * cx) * (0.5 + 0.5 * cy);
    if (!best || score > best.score) best = { c, score, strong };
  }
  if (!best) return { found: false, reason: 'no watermark found' };

  // 4. working box with a ring of clean pixels around the mark.
  const pad = 8, c = best.c;
  const bx = Math.max(0, c.x0 - pad), by = Math.max(0, c.y0 - pad);
  const bw = Math.min(rw, c.x1 + pad + 1) - bx, bh = Math.min(rh, c.y1 + pad + 1) - by;
  const core = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const i = (by + y) * rw + bx + x;
    core[y * bw + x] = cand[i] && lab[i] === c.id ? 1 : 0;
  }
  const mask = dilate(core, bw, bh, 2);

  // 5. least-squares alpha per pixel (chroma gets a softened copy: the codec subsamples it)
  const { num, den } = fitAlpha(samples, rw, bx, by, bw, bh, mask);
  const alpha = new Float32Array(bw * bh);
  for (let i = 0; i < bw * bh; i++) if (mask[i] && den[i] > 0) alpha[i] = Math.max(0, Math.min(MAX_A, num[i] / den[i]));
  const alphaC = boxBlur(alpha, bw, bh, 1).map((v) => v * CHROMA);

  let acore = 0, ncore = 0;
  for (let i = 0; i < bw * bh; i++) if (core[i]) { acore += alpha[i]; ncore++; }
  acore /= ncore || 1;
  if (acore < 0.06) return { found: false, reason: 'no watermark found' };

  return { found: true, kind: 'overlay', box: { x: bx, y: by, w: bw, h: bh }, alpha, alphaC, mask, score: best.score, meanAlpha: acore };
}

/** Clean one frame patch in place (RGBA, box-sized). `alphaC` = chroma alpha (defaults to alpha). */
export function cleanPatch(patch, w, h, alpha, mask, alphaC = alpha, opts = {}) {
  let needFill = false;
  for (let i = 0; i < w * h; i++) if (alpha[i] > FILL_FROM) { needFill = true; break; }
  let fills = null;
  if (needFill) {
    fills = [0, 1, 2].map(() => new Float32Array(w * h));
    const hard = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) hard[i] = alpha[i] > 0.35 ? 1 : 0;
    const iters = Math.max(40, Math.min(160, Math.max(w, h)));
    for (let ch = 0; ch < 3; ch++) fillChannel(patch, w, h, hard, ch, fills[ch], iters);
  }
  for (let i = 0; i < w * h; i++) {
    const a = alpha[i], ac = alphaC[i]; if (!mask[i] || (a <= 0.003 && ac <= 0.003)) continue;
    const j = i * 4, R = patch[j], G = patch[j + 1], B = patch[j + 2];
    let Y = 0.299 * R + 0.587 * G + 0.114 * B;
    let Cb = 128 - 0.168736 * R - 0.331264 * G + 0.5 * B;
    let Cr = 128 + 0.5 * R - 0.418688 * G - 0.081312 * B;
    // A white blend can never leave a pixel darker than 255·a. Where it is, the
    // estimate is too strong here (mark moved, codec smear): cap it, no black holes.
    let ay = a, acc = ac;
    const cap = Math.max(0, (Y - 6) / 255);
    if (ay > cap) { const f = a > 0 ? cap / a : 0; ay = cap; acc = ac * f; }
    Y = (Y - ay * 255) / (1 - ay);
    const kc = 1 / (1 - acc); Cb = 128 + (Cb - 128) * kc; Cr = 128 + (Cr - 128) * kc;
    let r = Y + 1.402 * (Cr - 128), g = Y - 0.344136 * (Cb - 128) - 0.714136 * (Cr - 128), b = Y + 1.772 * (Cb - 128);
    if (needFill && a > FILL_FROM) {
      const t = Math.min(1, (a - FILL_FROM) / (MAX_A - FILL_FROM));
      r = r * (1 - t) + fills[0][i] * t; g = g * (1 - t) + fills[1][i] * t; b = b * (1 - t) + fills[2][i] * t;
    }
    patch[j] = r; patch[j + 1] = g; patch[j + 2] = b; // Uint8Clamped rounds + clamps
  }
  polish(patch, w, h, alpha, mask);
  healEdges(patch, w, h, alpha, opts.strongHeal);
}

// Codec damage: the unblend amplifies compression ringing by 1/(1-a).
// Pull each mark pixel toward the 3×3 median of its neighbours, more where a is high.
function polish(patch, w, h, alpha, mask) {
  const src = patch.slice(), v = new Array(9);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, a = alpha[i];
    if (!mask[i] || a < 0.08) continue;
    const t = Math.min(1, a * 2.5);
    for (let ch = 0; ch < 3; ch++) {
      let k = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) v[k++] = src[((y + dy) * w + x + dx) * 4 + ch];
      v.sort((p, q) => p - q);
      patch[i * 4 + ch] = src[i * 4 + ch] * (1 - t) + v[4] * t;
    }
  }
}

/**
 * Strength of the mark in this frame relative to the measured map (fades in/out
 * from black dim the mark with the picture). ~1 normally, → 0 during a fade.
 */
export function frameGain(patch, w, h, alpha, mask, buf) {
  const lum = buf?.lum || new Uint8ClampedArray(w * h * 4), fill = buf?.fill || new Float32Array(w * h);
  const hard = buf?.hard || (() => { const m = new Uint8Array(w * h); for (let i = 0; i < w * h; i++) m[i] = mask[i] && alpha[i] > 0.02 ? 1 : 0; return dilate(m, w, h, 1); })();
  lum.set(patch); toLuma(lum, w * h);
  fillChannel(lum, w, h, hard, 0, fill, Math.max(30, Math.min(100, Math.max(w, h))));
  let n = 0, d = 0;
  for (let i = 0; i < w * h; i++) {
    const a = alpha[i]; if (a < 0.12) continue;
    const O = fill[i], t = a * (255 - O);
    n += t * (lum[i * 4] - O); d += t * t;
  }
  return { gain: d > 0 ? Math.max(0, Math.min(1.25, n / d)) : 1, buf: { lum, fill, hard } };
}

// ---------- per-clip tuning ----------
// A left-over mark is a pattern that stays put while the scene moves. After
// cleaning the sampled frames with candidate settings, the mean *signed*
// gradient across samples measures exactly that leftover. Pick the settings
// (strength, edge softness, sub-pixel shift, colour strength) that minimise it.
function gauss(src, w, h, sigma) {
  if (sigma <= 0) return src.slice();
  const r = Math.ceil(sigma * 2.5), k = [];
  let ks = 0; for (let i = -r; i <= r; i++) { const v = Math.exp(-(i * i) / (2 * sigma * sigma)); k.push(v); ks += v; }
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let i = -r; i <= r; i++) { const xx = Math.min(w - 1, Math.max(0, x + i)); s += src[y * w + xx] * k[i + r]; } tmp[y * w + x] = s / ks; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let i = -r; i <= r; i++) { const yy = Math.min(h - 1, Math.max(0, y + i)); s += tmp[yy * w + x] * k[i + r]; } out[y * w + x] = s / ks; }
  return out;
}
function shift(src, w, h, dx, dy) {
  if (!dx && !dy) return src.slice();
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sx = x - dx, sy = y - dy, x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
    const at = (X, Y) => (X < 0 || Y < 0 || X >= w || Y >= h ? 0 : src[Y * w + X]);
    out[y * w + x] = (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
  }
  return out;
}

// planes: per sample, Float32 Y, Cb, Cr of the box
function toPlanes(samples, rw, bx, by, bw, bh) {
  return samples.map((s) => {
    const Y = new Float32Array(bw * bh), Cb = new Float32Array(bw * bh), Cr = new Float32Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const j = ((by + y) * rw + bx + x) * 4, i = y * bw + x, R = s[j], G = s[j + 1], B = s[j + 2];
      Y[i] = 0.299 * R + 0.587 * G + 0.114 * B;
      Cb[i] = -0.168736 * R - 0.331264 * G + 0.5 * B;
      Cr[i] = 0.5 * R - 0.418688 * G - 0.081312 * B;
    }
    return { Y, Cb, Cr };
  });
}
// leftover energy for a candidate alpha on one plane (luma: toward 255, chroma: toward 0)
function leftover(planes, key, a, w, h, region, luma) {
  const gx = new Float64Array(w * h), gy = new Float64Array(w * h), v = new Float32Array(w * h);
  for (const p of planes) {
    const src = p[key];
    for (let i = 0; i < w * h; i++) { const ai = Math.min(MAX_A, a[i]); v[i] = luma ? (src[i] - ai * 255) / (1 - ai) : src[i] / (1 - ai); }
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x; if (!region[i]) continue;
      gx[i] += v[i + 1] - v[i - 1]; gy[i] += v[i + w] - v[i - w];
    }
  }
  let e = 0; const n2 = planes.length * planes.length;
  for (let i = 0; i < w * h; i++) if (region[i]) e += (gx[i] * gx[i] + gy[i] * gy[i]) / n2;
  return e;
}

/**
 * Refine det.alpha / det.alphaC in place for this clip.
 * Works on the time-average of the samples: the unblend is linear in the pixel,
 * so mean(clean) = (mean(W) - 255a) / (1 - a). After a high-pass, whatever still
 * correlates with the mark's own shape is leftover mark; the scene isn't shaped
 * like a sparkle. Strength, edge softness and sub-pixel position are set so that
 * the leftover's correlation with the shape, its edge and its x/y slopes is zero.
 */
export function tune(det, samples, rw) {
  const { x, y, w, h } = det.box, P = w * h;
  // leave out frames where the mark is dimmed (fades from/to black)
  const patch = new Uint8ClampedArray(P * 4); let buf; const gains = [];
  for (const smp of samples) {
    for (let yy = 0; yy < h; yy++) patch.set(smp.subarray(((y + yy) * rw + x) * 4, ((y + yy) * rw + x + w) * 4), yy * w * 4);
    const fg = frameGain(patch, w, h, det.alpha, det.mask, buf); buf = fg.buf; gains.push(fg.gain);
  }
  const med = [...gains].sort((a, b) => a - b)[gains.length >> 1];
  let use = samples.filter((_, i) => gains[i] > med * 0.75 && gains[i] < med * 1.35);
  if (use.length < 6) use = samples;
  const planes = toPlanes(use, rw, x, y, w, h);
  const mean = (k) => { const m = new Float32Array(P); for (const p of planes) for (let i = 0; i < P; i++) m[i] += p[k][i] / planes.length; return m; };
  const mY = mean('Y'), mCb = mean('Cb'), mCr = mean('Cr');
  const ref = det.ref || det.alpha; // shape at strength 1
  const region = dilate(det.mask, w, h, 3);
  const hp = (f) => { const b = gauss(f, w, h, 2.2); const o = new Float32Array(P); for (let i = 0; i < P; i++) o[i] = f[i] - b[i]; return o; };
  const dot = (a, b) => { let s = 0, n = 0; for (let i = 0; i < P; i++) if (region[i]) { s += a[i] * b[i]; n += b[i] * b[i]; } return n > 0 ? s / Math.sqrt(n) : 0; };
  const shapeOf = (sig, dx, dy) => shift(gauss(ref, w, h, sig), w, h, dx, dy);
  const cleanMean = (m, a, luma) => { const o = new Float32Array(P); for (let i = 0; i < P; i++) { const ai = Math.min(MAX_A, a[i]); o[i] = luma ? (m[i] - ai * 255) / (1 - ai) : m[i] / (1 - ai); } return o; };
  const scaled = (T, g) => { const a = new Float32Array(P); for (let i = 0; i < P; i++) a[i] = Math.min(MAX_A, T[i] * g); return a; };
  // solve strength for a shape: leftover · shape = 0 (positive = mark still there)
  const solveG = (T) => {
    const B = hp(T); let lo = 0.2, hi = 1.6;
    const f = (g) => dot(hp(cleanMean(mY, scaled(T, g), true)), B);
    if (f(lo) < 0) return lo; if (f(hi) > 0) return hi;
    for (let k = 0; k < 22; k++) { const mid = (lo + hi) / 2; if (f(mid) > 0) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  };
  const edgeRes = (T, g) => { const R = hp(cleanMean(mY, scaled(T, g), true)), Tb = gauss(T, w, h, 1); const E = hp(T.map((v, i) => v - Tb[i])); return Math.abs(dot(R, E)); };
  // edge softness
  let best = null;
  for (const sig of [0, 0.35, 0.6, 0.9, 1.3]) {
    const T = shapeOf(sig, 0, 0), g = solveG(T), e = edgeRes(T, g);
    if (!best || e < best.e) best = { sig, dx: 0, dy: 0, g, e };
  }
  // sub-pixel position (x then y): zero correlation with the shape's slope
  const slopeRes = (T, g, axis) => {
    const R = hp(cleanMean(mY, scaled(T, g), true)), D = new Float32Array(P);
    for (let yy = 1; yy < h - 1; yy++) for (let xx = 1; xx < w - 1; xx++) { const i = yy * w + xx; D[i] = axis ? T[i + w] - T[i - w] : T[i + 1] - T[i - 1]; }
    return Math.abs(dot(R, hp(D)));
  };
  for (const axis of [0, 1]) {
    let bs = null;
    for (const d of [-0.5, -0.25, 0, 0.25, 0.5]) {
      const dx = axis ? best.dx : d, dy = axis ? d : best.dy;
      const T = shapeOf(best.sig, dx, dy), g = solveG(T), e = slopeRes(T, g, axis);
      if (!bs || e < bs.e) bs = { dx, dy, g, e };
    }
    best = { ...best, ...bs };
  }
  const T = shapeOf(best.sig, best.dx, best.dy), aY = scaled(T, best.g);
  // colour: same mark pulls chroma toward neutral; the codec's half-size chroma softens it
  // (fixed: searching it on real clips over-fitted to scene colour)
  const bc = { gc: 1, sc: 0.9 };
  const aC = gauss(aY, w, h, bc.sc).map((v) => Math.min(MAX_A, v * bc.gc));
  const mask = new Uint8Array(P); for (let i = 0; i < P; i++) mask[i] = det.mask[i] || aY[i] > 0.004 || aC[i] > 0.004 ? 1 : 0;
  det.alpha = aY; det.alphaC = aC; det.mask = mask;
  det.tuned = { g: +best.g.toFixed(3), sig: best.sig, dx: best.dx, dy: best.dy, gc: bc.gc, sc: bc.sc };
  return det;
}

// Compression smears the mark's outline, so a thin ring survives any unblend.
// Find the ring (where the mark's opacity changes fast) and rebuild it from the
// cleaned pixels on both sides of it.
const ringCache = new WeakMap();
function ringOf(alpha, w, h, strong) {
  let r = strong ? null : ringCache.get(alpha);
  if (r) return r;
  const wt = new Float32Array(w * h), band = new Uint8Array(w * h);
  let gmax = 0;
  const gm = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    gm[i] = Math.hypot(alpha[i + 1] - alpha[i - 1], alpha[i + w] - alpha[i - w]) / 2;
    if (gm[i] > gmax) gmax = gm[i];
  }
  const th = gmax * 0.18;
  for (let i = 0; i < w * h; i++) if (gm[i] > th) band[i] = 1;
  const b2 = dilate(band, w, h, strong ? 2 : 1);
  for (let i = 0; i < w * h; i++) if (b2[i]) wt[i] = strong ? 1 : Math.min(0.85, 0.2 + gm[i] / (gmax * 0.6));
  r = { band: b2, wt, any: b2.some((v) => v) };
  if (!strong) ringCache.set(alpha, r);
  return r;
}
function healEdges(patch, w, h, alpha, strong) {
  const { band, wt, any } = ringOf(alpha, w, h, strong);
  if (!any) return;
  const fill = new Float32Array(w * h);
  for (let ch = 0; ch < 3; ch++) {
    fillChannel(patch, w, h, band, ch, fill, 24);
    for (let i = 0; i < w * h; i++) if (band[i]) patch[i * 4 + ch] = patch[i * 4 + ch] * (1 - wt[i]) + fill[i] * wt[i];
  }
}

/**
 * Per-frame tracking for clips whose mark wobbles (AI-upscaled exports re-draw it
 * every frame). Finds the shift (±1.5 px, half-pixel steps) and strength that
 * best explain this frame's lift, smoothed over time. Returns { alpha, alphaC, mask }.
 */
export function trackFrame(patch, w, h, det, state) {
  const P = w * h, shape = det.shape;
  if (!state.shifts) {
    state.shifts = [];
    for (let dy = -1; dy <= 1; dy += 0.5) for (let dx = -1; dx <= 1; dx += 0.5) state.shifts.push({ dx, dy, T: shift(shape, w, h, dx, dy) });
    state.hard = dilate(det.mask, w, h, 2);
    state.lum = new Uint8ClampedArray(P * 4); state.fill = new Float32Array(P);
    state.sx = 0; state.sy = 0; state.g = det.meanAlpha; state.n = 0;
  }
  const { lum, fill, hard } = state;
  lum.set(patch); toLuma(lum, P);
  fillChannel(lum, w, h, hard, 0, fill, Math.max(30, Math.min(100, Math.max(w, h))));
  let best = null;
  for (const s of state.shifts) {
    let n = 0, d = 0;
    for (let i = 0; i < P; i++) { const t = s.T[i]; if (t < 0.02) continue; const q = t * (255 - fill[i]); n += q * (lum[i * 4] - fill[i]); d += q * q; }
    const g = d > 0 ? n / d : 0;
    let r = 0;
    for (let i = 0; i < P; i++) { if (!hard[i]) continue; const e = lum[i * 4] - fill[i] - g * s.T[i] * (255 - fill[i]); r += e * e; }
    if (!best || r < best.r) best = { s, g, r };
  }
  // smooth: position and strength move a little between frames, not jump
  const k = state.n++ ? 0.35 : 1;
  state.sx += (best.s.dx - state.sx) * k; state.sy += (best.s.dy - state.sy) * k;
  const gClamp = Math.max(det.meanAlpha * 0.75, Math.min(det.meanAlpha * 1.1, best.g));
  state.g += (gClamp - state.g) * k;
  const T = shift(shape, w, h, state.sx, state.sy);
  const alpha = new Float32Array(P);
  for (let i = 0; i < P; i++) alpha[i] = Math.min(MAX_A, T[i] * state.g);
  const alphaC = gauss(alpha, w, h, 0.9).map((v) => v * CHROMA);
  const mask = new Uint8Array(P); for (let i = 0; i < P; i++) mask[i] = hard[i] || alpha[i] > 0.004 ? 1 : 0;
  return { alpha, alphaC, mask };
}
