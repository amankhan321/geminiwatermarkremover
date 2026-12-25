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

// Part of the frame that is searched (bottom-right corner, as fractions).
export const SEARCH = { x0: 0.5, y0: 0.55 };

const MAX_A = 0.9;      // above this the solve is mostly noise → use fill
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

// ---------- detection + alpha fit ----------
/**
 * samples: array of RGBA Uint8ClampedArray, each rw×rh (the search region).
 * Returns { found, reason?, box:{x,y,w,h} (region coords), alpha, mask, score }.
 */
export function analyze(samples, rw, rh) {
  const N = samples.length, P = rw * rh;
  if (N < 4) return { found: false, reason: 'clip too short' };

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
    edge[i] = consist > 0.6 && e > 24 ? e : 0;
    cand[i] = edge[i] > 0 || (lift[i] > 9 && consist > 0.35) ? 1 : 0;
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

  // 5. least-squares alpha per pixel on luma:  Y - O = a (255 - O)
  //    (chroma is subsampled by the codec, so it gets a softened copy of this map)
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
  const alpha = new Float32Array(bw * bh);
  for (let i = 0; i < bw * bh; i++) if (mask[i] && den[i] > 0) alpha[i] = Math.max(0, Math.min(MAX_A, num[i] / den[i]));
  const alphaC = boxBlur(alpha, bw, bh, 1);

  let acore = 0, ncore = 0;
  for (let i = 0; i < bw * bh; i++) if (core[i]) { acore += alpha[i]; ncore++; }
  acore /= ncore || 1;
  if (acore < 0.06) return { found: false, reason: 'no watermark found' };

  return { found: true, box: { x: bx, y: by, w: bw, h: bh }, alpha, alphaC, mask, score: best.score, meanAlpha: acore };
}

/** Clean one frame patch in place (RGBA, box-sized). `alphaC` = chroma alpha (defaults to alpha). */
export function cleanPatch(patch, w, h, alpha, mask, alphaC = alpha) {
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
    Y = (Y - a * 255) / (1 - a);
    const kc = 1 / (1 - ac); Cb = 128 + (Cb - 128) * kc; Cr = 128 + (Cr - 128) * kc;
    let r = Y + 1.402 * (Cr - 128), g = Y - 0.344136 * (Cb - 128) - 0.714136 * (Cr - 128), b = Y + 1.772 * (Cb - 128);
    if (needFill && a > FILL_FROM) {
      const t = Math.min(1, (a - FILL_FROM) / (MAX_A - FILL_FROM));
      r = r * (1 - t) + fills[0][i] * t; g = g * (1 - t) + fills[1][i] * t; b = b * (1 - t) + fills[2][i] * t;
    }
    patch[j] = r; patch[j + 1] = g; patch[j + 2] = b; // Uint8Clamped rounds + clamps
  }
  polish(patch, w, h, alpha, mask);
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
