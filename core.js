// Recognition logic: a port of scripts/ksl_core.py and the demo decision rules in scripts/sign_studio.py.
// No DOM here, so it can be checked against the Python version.

export const FRAMES = 40, DIM = 57, VEC = 258;
export const TAU = 0.2, MIN_PCT = 0.5, FAR_LIMIT = 0.5;
const POSE = [0, 11, 12, 13, 14, 15, 16];
const TIPS = [0, 4, 8, 12, 16, 20];

// ---- MediaPipe result -> 258 values (pose 33x4, left hand 21x3, right hand 21x3)
export function frameVector(r) {
  const first = (x) => (x && x.length && Array.isArray(x[0]) ? x[0] : x || []);
  const v = new Float32Array(VEC);
  first(r.poseLandmarks).forEach((l, i) => v.set([l.x, l.y, l.z, l.visibility ?? 0], i * 4));
  first(r.leftHandLandmarks).forEach((l, i) => v.set([l.x, l.y, l.z], 132 + i * 3));
  first(r.rightHandLandmarks).forEach((l, i) => v.set([l.x, l.y, l.z], 195 + i * 3));
  return v;
}

// The training signs were filmed in 16:9. Other camera shapes (phones held upright, 4:3 webcams) stretch
// the coordinates, so x and z are rescaled to what a 16:9 picture of the same height would give.
export function toWide(v, aspect) {
  const f = aspect / (16 / 9);
  if (!(f > 0) || Math.abs(f - 1) < 0.02) return v;
  for (let i = 0; i < 132; i += 4) { v[i] *= f; v[i + 2] *= f; }
  for (let i = 132; i < VEC; i += 3) { v[i] *= f; v[i + 2] *= f; }
  return v;
}

const shoulderWidth = (v) => Math.hypot(v[44] - v[48], v[45] - v[49]);   // landmarks 11 and 12

export function handsUp(v, thr = 1.9) {
  const sm = (v[45] + v[49]) / 2, sw = Math.max(shoulderWidth(v), 1e-3);
  return [15, 16].some((k) => v[k * 4 + 3] > 0.3 && (v[k * 4 + 1] - sm) / sw < thr);
}

function median(a) {
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ---- features: 7 pose points + 6 points per hand, shoulder-normalised
export function feats(frames) {
  const widths = frames.map(shoulderWidth).filter((w) => w > 1e-3);
  const sw = widths.length ? median(widths) : 1;
  return frames.map((v) => {
    const mid = [0, 1, 2].map((c) => (v[44 + c] + v[48 + c]) / 2);
    const out = [];
    const push = (offset) => { for (let c = 0; c < 3; c++) out.push((v[offset + c] - mid[c]) / sw); };
    POSE.forEach((i) => push(i * 4));
    for (const [start, wrist] of [[132, 15], [195, 16]]) {
      let seen = false;
      for (let i = start; i < start + 63; i++) if (v[i] !== 0) { seen = true; break; }
      TIPS.forEach((t) => push(seen ? start + t * 3 : wrist * 4));      // hand not detected: use the pose wrist
    }
    return out;
  });
}

export function resample(F, n = FRAMES) {
  const out = new Float32Array(n * DIM);
  for (let k = 0; k < n; k++) {
    const idx = (k * (F.length - 1)) / (n - 1), i0 = Math.floor(idx), i1 = Math.min(i0 + 1, F.length - 1), w = idx - i0;
    for (let d = 0; d < DIM; d++) out[k * DIM + d] = F[i0][d] * (1 - w) + F[i1][d] * w;
  }
  return out;
}

// ---- banded DTW between two FRAMES x DIM sequences stored flat
function dtw(a, b, bOff, band = 8) {
  const n = FRAMES;
  let prev = new Float64Array(n + 1).fill(Infinity), cur = new Float64Array(n + 1);
  prev[0] = 0;
  for (let i = 1; i <= n; i++) {
    cur.fill(Infinity);
    for (let j = Math.max(1, i - band); j <= Math.min(n, i + band); j++) {
      let s = 0;
      for (let d = 0, p = (i - 1) * DIM, q = bOff + (j - 1) * DIM; d < DIM; d++) { const x = a[p + d] - b[q + d]; s += x * x; }
      cur[j] = Math.sqrt(s) + Math.min(prev[j], cur[j - 1], prev[j - 1]);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n] / (2 * n);
}

// ---- [[word, distance of its closest template]], nearest first
export const classify = (frames, labels, templates) => classifyQ(resample(feats(frames)), labels, templates);

export function classifyQ(q, labels, templates) {
  const best = new Map();
  labels.forEach((w, k) => {
    const d = dtw(q, templates, k * FRAMES * DIM);
    if (!best.has(w) || d < best.get(w)) best.set(w, d);
  });
  return [...best].sort((a, b) => a[1] - b[1]);
}

export function percents(full) {
  const min = full[0][1], z = full.map(([, d]) => Math.exp(-(d - min) / TAU)), sum = z.reduce((a, b) => a + b, 0);
  return full.map(([w], i) => [w, z[i] / sum]);
}

export function decide(full, gi) {
  const pc = percents(full), [word, pct] = pc[0], d = full[0][1];
  const far = word in gi && (d - gi[word][0]) / Math.max(gi[word][1] - gi[word][0], 1e-6) >= FAR_LIMIT;
  const conf = pct >= MIN_PCT && d < 3.0 && !far;
  const hus = word === "hus" && d < 3.2 && (pct >= MIN_PCT || d / full[1][1] < 0.92);
  return { word, pct, distance: d, top: pc.slice(0, 3), accepted: conf || hus, reason: far && pct >= MIN_PCT ? "too far from the training signs" : "below 50%" };
}

export const earlyHus = (full) => full[0][0] === "hus" && full[0][1] < 3.2 && full[0][1] / full[1][1] < 0.92;

// ---- slow devices: fill the gap between two processed frames so that everything below runs on a 30 fps clock
export function between(a, b, t) {
  if (t >= 1 || !a) return b;
  const out = new Float32Array(VEC);
  const part = (from, to) => {
    const has = (v) => { for (let i = from; i < to; i++) if (v[i] !== 0) return true; return false; };
    const both = has(a) && has(b), near = t < 0.5 ? a : b;       // never blend a detected hand with a missing one
    for (let i = from; i < to; i++) out[i] = both ? a[i] * (1 - t) + b[i] * t : near[i];
  };
  part(0, 132); part(132, 195); part(195, 258);
  return out;
}

// ---- start/stop rule: hands up starts a sign; hands down or a held pose ends it. Frame counts are at 30 fps.
export class Segmenter {
  constructor() {
    this.minFrames = 20; this.maxFrames = 150; this.holdFrames = 20; this.downFrames = 10; this.upFrames = 3; this.holdThr = 0.012;
    this.waitDown = false; this.prev = null; this.reset();
  }
  reset() { this.seg = []; this.up = 0; this.down = 0; this.on = false; this.still = 0; this.sp = null; }
  speed(v) {
    const sw = Math.max(shoulderWidth(v), 1e-3), prev = this.prev;
    let best = null;
    for (const k of [15, 16]) {
      if (prev && v[k * 4 + 3] > 0.3 && prev[k * 4 + 3] > 0.3) {
        const d = Math.hypot(v[k * 4] - prev[k * 4], v[k * 4 + 1] - prev[k * 4 + 1]) / sw;
        best = best === null ? d : Math.max(best, d);
      }
    }
    this.prev = v;
    return best;
  }
  update(v, up) {
    const sp = this.speed(v);
    if (this.waitDown) {
      this.down = up ? 0 : this.down + 1;
      if (this.down >= this.downFrames) this.waitDown = false; else return null;
    }
    if (this.on) this.seg.push(v);
    if (up) { this.up++; this.down = 0; } else { this.down++; this.up = 0; }
    if (!this.on && this.up >= this.upFrames) { this.on = true; this.seg = [v, v, v]; this.still = 0; this.sp = null; return null; }
    if (this.on) {
      this.sp = this.sp === null || sp === null ? sp : 0.7 * this.sp + 0.3 * sp;
      this.still = up && this.sp !== null && this.sp < this.holdThr ? this.still + 1 : 0;
    }
    if (this.on && this.seg.length > this.maxFrames) { this.reset(); return null; }      // hands up too long: not a sign
    if (this.on && this.still >= this.holdFrames && this.seg.length >= this.holdFrames + 10) {
      const frames = this.seg.slice(0, -(this.holdFrames - 4));                          // keep the start of the held pose
      this.reset(); this.waitDown = true; this.down = 0;
      return frames.length >= this.minFrames ? frames : null;
    }
    if (this.on && this.down >= this.downFrames) {
      const frames = this.seg.slice(0, -this.downFrames);
      this.reset();
      return frames.length >= this.minFrames ? frames : null;
    }
    return null;
  }
}
