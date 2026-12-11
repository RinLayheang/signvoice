// The "training loop" rules, shared by the page and the server: what a contributed sample must look like,
// whether it can join the model automatically, and how approved samples are merged with the original templates.
import { FRAMES, DIM, classifyQ, decide } from "./core.js";

export const SIZE = FRAMES * DIM;
export const PER_WORD = 10;                     // newest approved community samples used per word

export function parseSample(body, words) {
  const { label, q, consent } = body || {};
  if (consent !== true) throw new Error("consent is required");
  if (!words.includes(label)) throw new Error("unknown word");
  if (!Array.isArray(q) || q.length !== SIZE || !q.every((x) => Number.isFinite(x) && Math.abs(x) < 20)) throw new Error("bad sample");
  return { label, q: Float32Array.from(q) };
}

// "approved": the model already recognises it as that word. "pending": a person has to look first.
export function review(q, label, labels, templates, gi) {
  const full = classifyQ(q, labels, templates), r = decide(full, gi);
  if (full[0][1] < 0.05) return { status: "duplicate", heard: r.word, distance: r.distance };
  return { status: r.word === label && r.accepted ? "approved" : "pending", heard: r.word, distance: r.distance };
}

// samples: oldest first, [{label, q}]
export function newestPerWord(samples) {
  const used = {};
  return [...samples].reverse().filter((s) => (used[s.label] = (used[s.label] || 0) + 1) <= PER_WORD).reverse();
}

export function merge(labels, templates, samples) {
  const extra = newestPerWord(samples), out = new Float32Array(templates.length + extra.length * SIZE);
  out.set(templates);
  extra.forEach((s, i) => out.set(s.q, templates.length + i * SIZE));
  return { labels: [...labels, ...extra.map((s) => s.label)], templates: out };
}
