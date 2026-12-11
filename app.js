import { frameVector, toWide, handsUp, between, feats, resample, classify, classifyQ, decide, percents, earlyHus, Segmenter, DIM, FRAMES } from "./core.js";
import { merge, SIZE } from "./gate.js";

const $ = (id) => document.getElementById(id);
const video = $("video"), overlay = $("overlay"), ctx = overlay.getContext("2d");

let data, seed, labels, templates, stream = null, running = false, tab = "translate";
const seg = new Segmenter();
let segId = 0, earlyDone = -1, earlyHits = 0, earlyLen = 0, fps = 0, lastT = 0, lastV = null, lastAt = 0, owed = 0;
let rec = null;                 // Contribute recording: {phase: "countdown" | "sign", since, frames}
let chosen = null, sample = null, lastLabel = "", shared = null, version = "";   // shared: number of community samples, null = no server

const word = (label) => data.words.find((w) => w.label === label) || { label, km: "", en: label };
const el = (tag, text) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; return e; };
const pressed = (id) => $(id).getAttribute("aria-pressed") === "true";

// the sign library, grouped so people can find a word quickly
const GROUPS = {
  "Greetings": ["how_are_you", "sorry", "thank", "congratulations", "never_mind"],
  "Understanding": ["understand", "not_understand", "correct", "incorrect", "again", "think", "remember"],
  "Questions": ["what", "where", "who"],
  "People & life": ["deaf", "hearing_person", "drink", "delicious", "beautiful"],
  "Fun": ["hus"],
};
let group = "All", opened = null;
const examples = (label) => labels.filter((l) => l === label).length;

function setStep(n) {
  [...$("steps").children].forEach((li, i) => li.classList.toggle("now", i === n - 1));
}

// ---- voice: one at a time, never cut off, no duplicates
const queue = [], ended = {};
let playing = null;
function say(label, force = false) {
  if (!word(label).audio || (!force && !pressed("voice"))) return;
  if (label === playing || queue.includes(label) || queue.length >= 3) return;
  if (!force && Date.now() - (ended[label] || 0) < 2000) return;
  queue.push(label);
  nextSound();
}
function nextSound() {
  if (playing || !queue.length) return;
  const label = queue.shift(), audio = new Audio(`audio/${label}.wav`);
  const done = () => { playing = null; ended[label] = Date.now(); nextSound(); };
  playing = label;
  audio.onended = done; audio.onerror = done;
  audio.play().catch(done);
}

function status(text, live = false) {
  const s = $("status");
  s.hidden = !text; s.textContent = text; s.className = live ? "live" : "";
}

// ---- Translate
function showResult(r) {
  const w = word(r.word);
  lastLabel = r.word;
  $("result").className = r.accepted ? "ok" : "low";
  $("rkm").textContent = r.accepted ? w.km || w.en : "Not sure, try again";
  $("ren").textContent = r.accepted ? `${w.en} · ${Math.round(r.pct * 100)}% sure` : `Closest: ${w.en}`;
  $("conf").hidden = false;
  $("conf").firstElementChild.style.width = `${Math.round(r.pct * 100)}%`;
  $("replay").hidden = !(r.accepted && w.audio);
  $("more").hidden = false;
  $("top").replaceChildren(...r.top.map(([label, p]) => {
    const li = el("li"), bar = el("meter");
    bar.value = p;
    li.append(el("span", label === "idle" ? "no sign" : word(label).en), bar, el("span", Math.round(p * 100) + "%"));
    return li;
  }));
  setStep(3);
}

function clearResult() {
  lastLabel = "";
  $("result").className = "";
  $("rkm").textContent = "Waiting for a sign";
  $("ren").textContent = "The Khmer word appears here";
  for (const id of ["conf", "replay", "more"]) $(id).hidden = true;
}

function finish(frames, id) {
  const r = decide(classify(frames, labels, templates), data.gi);
  window.lastResult = { ...r, frames: frames.length };
  if (r.word === "idle") return;                                   // "not a sign" is never shown
  showResult(r);
  if (r.accepted && !(r.word === "hus" && earlyDone === id)) say(r.word);
}

function checkEarlyHus() {                                           // early check so "hus" is not late
  if (!seg.on) { earlyHits = 0; earlyLen = 0; return; }
  if (earlyDone === segId || seg.seg.length < 12 || seg.seg.length - earlyLen < 6) return;
  earlyLen = seg.seg.length;
  const full = classify(seg.seg, labels, templates);
  earlyHits = earlyHus(full) ? earlyHits + 1 : 0;
  if (earlyHits < 2) return;
  earlyDone = segId; say("hus");
  showResult({ ...decide(full, data.gi), word: "hus", accepted: true, top: percents(full).slice(0, 3) });
}

// ---- one processed camera frame -> as many 30 fps steps as the time since the previous one
function feed(v, now) {
  owed += lastV ? Math.min(0.5, (now - lastAt) / 1000) * 30 : 1;
  const n = Math.max(1, Math.floor(owed));
  owed = Math.max(0, owed - n);
  for (let k = 1; k <= n; k++) {
    const x = between(lastV, v, k / n);
    if (rec) { if (rec.phase === "sign") rec.frames.push(x); }
    else if (tab === "translate") {
      const done = seg.update(x, handsUp(x));
      if (done) { finish(done, segId++); earlyHits = 0; earlyLen = 0; }
      else if (seg.on && seg.seg.length === 3) setStep(2);
    }
  }
  lastV = v; lastAt = now;
}

// ---- Contribute: countdown, a fixed signing window, trim to where the hands were up
function recordStep(now) {
  const since = (now - rec.since) / 1000;
  if (rec.phase === "countdown") {
    const left = Math.ceil(3 - since);
    $("count").hidden = left < 1; $("count").textContent = left;
    status("Get ready");
    if (since >= 3) rec = { phase: "sign", since: now, frames: [] };
    return;
  }
  $("count").hidden = true;
  status(`Sign now · ${Math.max(0, 4 - since).toFixed(0)}s`, true);
  if (since < 4) return;
  const ups = rec.frames.flatMap((v, i) => (handsUp(v) ? [i] : []));
  const frames = ups.length ? rec.frames.slice(Math.max(0, ups[0] - 3), ups[ups.length - 1] + 5) : [];
  rec = null;
  $("record").hidden = false;
  updateRecord();
  if (frames.length < 20) { $("thanks").textContent = "I could not see a sign. Keep your hands and shoulders in view and try again."; return; }
  sample = resample(feats(frames));
  const r = decide(classifyQ(sample, labels, templates), data.gi);
  $("heard").textContent = r.word === chosen && r.accepted
    ? `Nice, the demo recognised “${word(chosen).en}”.`
    : `The demo heard “${r.word === "idle" ? "no sign" : word(r.word).en}”. If you did the sign correctly, share it anyway: a person will check it.`;
  $("after").hidden = false;
  $("record").hidden = true;
  $("after").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function resetContribute(message = "") {
  rec = null; sample = null;
  $("count").hidden = true; $("after").hidden = true; $("record").hidden = false;
  $("thanks").textContent = message;
  updateRecord();
}

function updateRecord() {
  const b = $("record");
  b.disabled = !$("consent").checked || shared === null || !!rec;
  b.textContent = shared === null ? "Sharing is not available right now" : running ? "Record" : "Start camera and record";
}

async function send() {
  $("send").disabled = true;
  try {
    const q = Array.from(sample, (x) => Math.round(x * 1e4) / 1e4);
    const res = await fetch("api/samples", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: chosen, q, consent: true }) });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error || res.status);
    resetContribute({
      approved: `Thank you! It is now part of the demo. Reference: ${out.id}`,
      pending: `Thank you! A person will check it before it is used. Reference: ${out.id}`,
      duplicate: "We already have that exact recording. Try signing it again.",
    }[out.status]);
    if (out.status === "approved") refreshCommunity();
  } catch (e) {
    $("thanks").textContent = `Could not share it: ${e.message}`;
  }
  $("send").disabled = false;
}

// ---- how to sign: a stick figure replaying one of the example recordings
const figureOf = (label) => { const i = data.labels.indexOf(label); return i < 0 ? null : seed.subarray(i * SIZE, (i + 1) * SIZE); };
function pickWord(label) {
  chosen = label;
  $("pick").value = label;
  if (tab === "contribute") openSign(label);
  resetContribute();
}

function drawFigure(id, frames, now) {
  const c = $(id), g = c.getContext("2d"), t = Math.min(FRAMES - 1, Math.floor((now / 70) % (FRAMES + 10)));
  g.clearRect(0, 0, c.width, c.height);
  if (!frames) return;
  const at = (i) => { const o = t * DIM + i * 3; return [c.width / 2 - frames[o] * 70, 112 + frames[o + 1] * 70]; };   // mirrored, like looking in a mirror
  const line = (a, b) => { g.beginPath(); g.moveTo(...a); g.lineTo(...b); g.stroke(); };
  g.lineCap = "round"; g.lineWidth = 7; g.strokeStyle = getComputedStyle(c).color;
  g.beginPath(); g.arc(...at(0), 26, 0, 7); g.stroke();
  line(at(1), at(2)); line(at(1), at(3)); line(at(2), at(4));
  for (const [elbow, start, color] of [[3, 7, "#3b82f6"], [4, 13, "#ef4444"]]) {
    line(at(elbow), at(start));
    g.save(); g.strokeStyle = color; g.lineWidth = 4;
    for (let tip = 1; tip < 6; tip++) line(at(start), at(start + tip));
    g.restore();
  }
}

// ---- sign library and the "learn this sign" window
function renderWords() {
  const order = Object.values(GROUPS).flat(), rank = (w) => (order.indexOf(w.label) + 1) || 99;
  const shown = data.words.filter((w) => group === "All" || GROUPS[group].includes(w.label)).sort((a, b) => rank(a) - rank(b));
  $("words").replaceChildren(...shown.map((w) => {
    const li = el("li"), b = el("button"), km = el("b", w.km);
    km.lang = "km"; b.type = "button"; b.onclick = () => openSign(w.label);
    b.append(km, el("span", w.en));
    if (examples(w.label) < 5) b.append(el("em", "needs examples"));
    b.dataset.label = w.label;
    b.setAttribute("aria-pressed", w.label === opened && !$("coach").hidden);
    li.append(b);
    return li;
  }));
  for (const f of $("filters").children) f.setAttribute("aria-pressed", f.textContent === group);
}

// the coach shows the sign beside your own picture, so you can copy it while watching yourself
function openSign(label) {
  const w = word(label);
  opened = label;
  $("lkm").textContent = w.km; $("len").textContent = w.en;
  $("hear").hidden = !w.audio;
  $("teach").hidden = tab === "contribute";
  $("close").hidden = tab === "contribute";
  $("coach").hidden = false;
  markOpened();
}

function closeSign() { $("coach").hidden = true; markOpened(); }

function markOpened() {
  for (const b of $("words").querySelectorAll("button")) b.setAttribute("aria-pressed", b.dataset.label === opened && !$("coach").hidden);
}

// ---- camera and model
function fitCamera() {                                  // runs when the camera starts and when a phone is turned
  if (!video.videoWidth) return;
  $("viewport").style.setProperty("--ratio", video.videoWidth / video.videoHeight);
  $("viewport").classList.add("live");
}

// Shoulders wider than this part of a 16:9 picture mean the signer is too close for the hands to be in view
const tooClose = (v) => Math.abs(v[44] - v[48]) > 0.42;

// ---- dots: the model answers a few times a second, so they glide towards each new answer on every screen frame
let targets = null, shown = null, drawnAt = 0;
function setPoints(r) {
  const first = (l) => (l && l.length && Array.isArray(l[0]) ? l[0] : l || []);
  targets = [first(r.poseLandmarks).slice(0, 25), first(r.leftHandLandmarks).slice(0, 21), first(r.rightHandLandmarks).slice(0, 21)];
}

function drawPoints(now) {
  if (!targets) return;
  if (overlay.width !== video.videoWidth) { overlay.width = video.videoWidth; overlay.height = video.videoHeight; }
  const k = 1 - Math.exp(-(now - drawnAt) / 20);        // just enough to hide the steps without adding delay
  drawnAt = now;
  shown = targets.map((list, i) => list.map((p, j) => {
    const s = shown?.[i]?.[j];
    return s ? { x: s.x + (p.x - s.x) * k, y: s.y + (p.y - s.y) * k } : { x: p.x, y: p.y };
  }));
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  ctx.fillStyle = "#a5b4fc";
  const radius = Math.max(2.5, overlay.width / 240);
  for (const p of shown.flat()) { ctx.beginPath(); ctx.arc(p.x * overlay.width, p.y * overlay.height, radius, 0, 7); ctx.fill(); }
}

// ---- tracking runs in detector.js, a background thread; one frame is in flight at a time
let worker = null, busy = false, session = 0;

function createDetector() {
  return new Promise((resolve, reject) => {
    const w = new Worker("detector.js", { type: "module" });
    const fail = (message) => {
      w.terminate();
      if (worker === w) { worker = null; stop("The recognition model stopped. Press Start camera to try again."); }
      reject(new Error(message));
    };
    w.onerror = (e) => fail(e.message || "the tracking thread could not start");
    w.onmessage = ({ data: msg }) => {
      if (msg.type === "ready") { worker = w; resolve(); }
      else if (msg.type === "error") { console.error(msg.message); fail(msg.message); }
      else if (running && msg.session === session) { busy = false; handle(msg.result, msg.time); }
    };
    w.postMessage({ type: "init", model: new URL("models/holistic_landmarker.task", location.href).href });
  });
}

function handle(r, now) {
  if (lastV) fps = 0.9 * fps + 0.1 * Math.min(60, 1000 / (now - lastAt));
  setPoints(r);
  const v = toWide(frameVector(r), video.videoWidth / video.videoHeight), close = tooClose(v);
  if (close && !rec) resetMotion();                    // no guessing from a face-only picture
  else feed(v, now);
  if (rec) recordStep(now);
  if (close) status("Move back: show your shoulders and hands");
  else if (!rec) {
    if (tab === "translate") { checkEarlyHus(); status(seg.on ? "Signing…" : "Raise your hands to begin", seg.on); }
    else status("");
  }
  $("fps").textContent = fps >= 1 && fps < 8 ? "Slow device: results may be less accurate" : "";
}

function tick() {
  if (!running) return;
  if (!busy && video.readyState >= 2 && video.videoWidth > 0 && video.currentTime !== lastT) {   // an empty frame would crash the model
    lastT = video.currentTime;
    busy = true;
    const time = performance.now(), mine = session;
    createImageBitmap(video).then(
      (frame) => worker?.postMessage({ type: "frame", frame, time, session: mine }, [frame]),
      () => { busy = false; },
    );
  }
  drawPoints(performance.now());
  requestAnimationFrame(tick);
}

function resetMotion() { seg.reset(); seg.waitDown = false; seg.prev = null; lastV = null; owed = 0; }

function stop(message = "Your video stays on this device.") {
  running = false;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null; video.srcObject = null;
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  targets = shown = null;
  $("viewport").classList.remove("live");
  resetMotion(); fps = 0; status(""); $("fps").textContent = "";
  $("cover").hidden = false; $("stop").hidden = true; $("covertext").textContent = message;
  clearResult();
  setStep(1);
  resetContribute();
}

async function start() {
  const button = $("start");
  button.disabled = true;
  try {
    $("covertext").textContent = "Please allow the camera…";
    const height = matchMedia("(max-width: 620px)").matches ? 480 : 360;      // phones show a 4:3 box
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: height }, facingMode: "user" }, audio: false });
    video.srcObject = stream;
    await video.play();
    $("covertext").textContent = "Getting ready (about 14 MB, only the first time)…";
    if (!worker) await createDetector();
    running = true; busy = false; session++;
    $("cover").hidden = true; $("stop").hidden = false;
    setStep(2);
    updateRecord();
    tick();
  } catch (e) {
    console.error(e);
    stop(e.name === "NotAllowedError" ? "Camera permission was refused. Allow it in your browser, then try again." : `Could not start: ${e.message || e.name}`);
  }
  button.disabled = false;
  return running;
}

// ---- data, and the training loop's last step: pick up newly approved samples
async function refreshCommunity() {
  if ($("tab-contribute").hidden) return;              // static hosting: there is no server to ask
  try {
    const res = await fetch(`api/community?version=${version}`, { cache: "no-store" });
    if (!res.ok) throw new Error(res.status);
    const community = await res.json();
    if (community.unchanged) return;
    version = community.version;
    const live = merge(data.labels, seed, community.samples.map((s) => ({ label: s.label, q: Float32Array.from(s.q) })));
    labels = live.labels; templates = live.templates; shared = community.total;
    renderWords();
    $("total").textContent = `${shared} recording${shared === 1 ? "" : "s"} shared by visitors so far.`;
  } catch {
    shared = null; version = ""; $("total").textContent = "";
  }
  updateRecord();
}

function show(name) {
  tab = name;
  for (const t of ["translate", "contribute"]) {
    $(t).hidden = t !== name;
    $(`tab-${t}`).setAttribute("aria-pressed", t === name);
  }
  $("title").textContent = name === "translate" ? "Sign. Hear it in Khmer." : "Teach it a sign.";
  $("lead").hidden = name !== "contribute";
  $("steps").hidden = name !== "translate";
  $("app").dataset.tab = name;
  $("result").hidden = name !== "translate";
  if (name === "contribute") openSign(chosen); else closeSign();
  resetMotion(); resetContribute();
}

async function load() {
  const [model, bin] = await Promise.all([fetch("data/model.json"), fetch("data/templates.bin")]);
  if (!model.ok || !bin.ok) throw new Error("data files are missing");
  data = await model.json();
  seed = new Float32Array(await bin.arrayBuffer());
  labels = data.labels; templates = seed;
  $("filters").replaceChildren(...["All", ...Object.keys(GROUPS)].map((name) => {
    const b = el("button", name);
    b.type = "button"; b.onclick = () => { group = name; renderWords(); };
    return b;
  }));
  $("pick").replaceChildren(...data.words.map((w) => new Option(`${w.km} · ${w.en}`, w.label)));
  renderWords();
  pickWord(data.words[0].label);
  await refreshCommunity();
  setInterval(refreshCommunity, 60000);
  $("start").disabled = false;
}

$("start").onclick = start;
video.addEventListener("resize", fitCamera);
video.addEventListener("loadedmetadata", fitCamera);
$("stop").onclick = () => stop();
$("tab-translate").onclick = () => show("translate");
$("tab-contribute").onclick = () => show("contribute");
for (const id of ["voice", "mirror"]) $(id).onclick = () => {
  $(id).setAttribute("aria-pressed", !pressed(id));
  if (id === "mirror") $("stage").classList.toggle("mirror", pressed(id));
};
$("pick").onchange = (e) => pickWord(e.target.value);
$("close").onclick = closeSign;
$("hear").onclick = () => say(opened, true);
$("teach").onclick = () => { const label = opened; show("contribute"); pickWord(label); };
$("replay").onclick = () => say(lastLabel, true);
$("consent").onchange = updateRecord;
$("record").onclick = async () => {
  if (!running && !(await start())) return;
  $("thanks").textContent = ""; $("record").hidden = true;
  rec = { phase: "countdown", since: performance.now(), frames: [] };
  $("stage").scrollIntoView({ behavior: "smooth", block: "nearest" });
};
$("redo").onclick = () => resetContribute();
$("send").onclick = send;
const animate = (now) => {
  if (data && !$("coach").hidden) drawFigure("learnfig", figureOf(opened), now);
  requestAnimationFrame(animate);
};
requestAnimationFrame(animate);
load().catch((e) => { $("covertext").textContent = `Could not load: ${e.message}`; });
