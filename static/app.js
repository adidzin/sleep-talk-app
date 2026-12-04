const DB_NAME = "SleepTalkDB";
const STORE_NAME = "recordings";
const SILENCE_TIMEOUT_MS = 4000;
const MIN_CLIP_MS = 1200;

let audioCtx = null;
let analyser = null;
let micStream = null;
let mediaRecorder = null;
let chunks = [];
let isListening = false;
let isNightMode = false;
let isRecording = false;
let recordStartTime = 0;
let lastLoudTime = 0;
let currentClipPeak = 0;
let wakeLock = null;
let animFrameId = null;
let sessionTimerId = null;
let nightStartTs = 0;
let nightStartActiveTs = 0;
let delayMinutes = 0;
let sessionClipsCount = 0;
let activeFilter = "all";
let ignoreSnoring = true;
const snoreFilterBtn = document.getElementById("snoreFilterBtn");

snoreFilterBtn.addEventListener("click", () => {
  ignoreSnoring = !ignoreSnoring;
  snoreFilterBtn.textContent = ignoreSnoring ? "Uključeno" : "Isključeno";
  snoreFilterBtn.classList.toggle("active", ignoreSnoring);
});

const bars = new Array(28).fill(4);

const thresholdSlider = document.getElementById("thresholdSlider");
const thresholdValue = document.getElementById("thresholdValue");
const levelValue = document.getElementById("levelValue");
const liveBadge = document.getElementById("liveBadge");
const statusText = document.getElementById("statusText");
const startBtn = document.getElementById("startBtn");
const testMicBtn = document.getElementById("testMicBtn");
const calibrateBtn = document.getElementById("calibrateBtn");
const clearAllBtn = document.getElementById("clearAllBtn");
const recordingsList = document.getElementById("recordingsList");
const canvas = document.getElementById("waveformCanvas");
const ctx = canvas.getContext("2d");

const nightOverlay = document.getElementById("nightOverlay");
const nightClock = document.getElementById("nightClock");
const nightSessionTime = document.getElementById("nightSessionTime");
const nightPulse = document.getElementById("nightPulse");
const nightStatus = document.getElementById("nightStatus");
const nightClipsCount = document.getElementById("nightClipsCount");
const stopNightBtn = document.getElementById("stopNightBtn");

let threshold = Number(thresholdSlider.value);

thresholdSlider.addEventListener("input", () => {
  threshold = Number(thresholdSlider.value);
  thresholdValue.textContent = `${threshold}%`;
  drawWaveform(0);
});

// --- Navigacija tabovima ---
document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(btn.dataset.tab).classList.add("active");
    if (btn.dataset.tab === "tab-stats") renderStats();
  });
});

// --- Odgoda (Sleep Timer) ---
document.querySelectorAll("#delayChips .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("#delayChips .chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    delayMinutes = Number(chip.dataset.min);
  });
});

// --- Filter snimaka ---
document.querySelectorAll(".filter-pills .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll(".filter-pills .chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    activeFilter = chip.dataset.filter;
    renderRecordings();
  });
});

// --- Vizualizator ---
function drawWaveform(level) {
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  if (level > 0) {
    bars.shift();
    bars.push(Math.max(4, level));
  }

  const barWidth = (w / bars.length) * 0.62;
  const gap = (w / bars.length) * 0.38;

  bars.forEach((val, i) => {
    const barH = Math.max(4, (val / 100) * (h - 12));
    const x = i * (barWidth + gap);
    const y = (h - barH) / 2;

    ctx.fillStyle = val >= threshold ? "#f43f5e" : "#6366f1";
    ctx.beginPath();
    ctx.roundRect(x, y, barWidth, barH, 4);
    ctx.fill();
  });

  // Linija praga
  const threshY = h - (threshold / 100) * (h - 12) - 6;
  ctx.strokeStyle = "rgba(255,255,255,0.28)";
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(0, threshY);
  ctx.lineTo(w, threshY);
  ctx.stroke();
  ctx.setLineDash([]);
}
drawWaveform(0);

// --- IndexedDB ---
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE_NAME, { keyPath: "id", autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getAllRecordings() {
  const db = await openDB();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => resolve(req.result.sort((a, b) => b.createdAt - a.createdAt));
  });
}

async function saveRecording(blob, mimeType, durationSec, peakLevel) {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, "readwrite");
  tx.objectStore(STORE_NAME).add({
    createdAt: Date.now(),
    durationSec,
    mimeType,
    peakLevel: peakLevel || 0,
    favorite: false,
    blob
  });
  return new Promise((resolve) => {
    tx.oncomplete = () => {
      renderRecordings();
      resolve();
    };
  });
}

async function toggleFavorite(id) {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, "readwrite");
  const store = tx.objectStore(STORE_NAME);
  const req = store.get(id);
  req.onsuccess = () => {
    const item = req.result;
    if (item) {
      item.favorite = !item.favorite;
      store.put(item);
    }
  };
  tx.oncomplete = () => renderRecordings();
}

async function deleteRecording(id) {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, "readwrite");
  tx.objectStore(STORE_NAME).delete(id);
  tx.oncomplete = () => renderRecordings();
}

async function clearAllRecordings() {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, "readwrite");
  tx.objectStore(STORE_NAME).clear();
  tx.oncomplete = () => renderRecordings();
}

async function renderRecordings() {
  const items = await getAllRecordings();
  const filtered = activeFilter === "fav" ? items.filter((i) => i.favorite) : items;

  if (!filtered.length) {
    recordingsList.innerHTML = `<p class="empty">${activeFilter === "fav" ? "Nema označenih favorita." : "Još nema snimaka."}</p>`;
    return;
  }

  recordingsList.innerHTML = "";
  for (const item of filtered) {
    const date = new Date(item.createdAt);
    const timeStr = date.toLocaleTimeString("bs-BA", { hour: "2-digit", minute: "2-digit" });
    const dateStr = date.toLocaleDateString("bs-BA");
    const url = URL.createObjectURL(item.blob);
    const ext = item.mimeType && item.mimeType.includes("webm") ? "webm" : "m4a";

    const div = document.createElement("div");
    div.className = "recording-item";
    div.innerHTML = `
      <div class="recording-top">
        <div>
          <div class="recording-time">${timeStr}</div>
          <div class="recording-sub">${dateStr}</div>
        </div>
        <div class="recording-badges">
          <span class="mini-pill">${item.durationSec}s</span>
          ${item.peakLevel ? `<span class="mini-pill">Max ${item.peakLevel}%</span>` : ""}
        </div>
      </div>
      <div class="clip-viz-wrap">
        <div class="clip-legend">
          <span class="legend-item"><span class="legend-dot dot-speech"></span>Govor</span>
          <span class="legend-item"><span class="legend-dot dot-snore"></span>Hrkanje</span>
        </div>
        <canvas class="clip-viz" width="300" height="44"></canvas>
      </div>
      <audio controls src="${url}"></audio>
      <div class="recording-actions">
        <button class="action-link ${item.favorite ? "fav-active" : ""}" data-fav="${item.id}">
          ${item.favorite ? "★ Favorit" : "☆ Sačuvaj"}
        </button>
        <div style="display:flex; gap:8px;">
          <a class="action-link" href="${url}" download="sleeptalk-${timeStr.replace(":", "-")}.${ext}">Preuzmi</a>
          <button class="btn-danger-text" data-del="${item.id}">Obriši</button>
        </div>
      </div>
    `;
    attachClipVisualizer(div.querySelector("audio"), div.querySelector(".clip-viz"));
    div.querySelector("[data-fav]").addEventListener("click", () => toggleFavorite(item.id));
    div.querySelector("[data-del]").addEventListener("click", () => deleteRecording(item.id));
    recordingsList.appendChild(div);
  }
}

async function renderStats() {
  const items = await getAllRecordings();
  const totalClips = items.length;
  const totalSec = items.reduce((acc, i) => acc + (i.durationSec || 0), 0);
  const maxPeak = items.reduce((max, i) => Math.max(max, i.peakLevel || 0), 0);
  const favCount = items.filter((i) => i.favorite).length;

  document.getElementById("statTotalClips").textContent = totalClips;
  document.getElementById("statTotalTime").textContent = totalSec >= 60 ? `${Math.round(totalSec / 60)}m` : `${totalSec}s`;
  document.getElementById("statMaxPeak").textContent = `${maxPeak}%`;
  document.getElementById("statFavs").textContent = favCount;

  // Raspodjela po noćnim satima (22h - 08h)
  const hours = [22, 23, 0, 1, 2, 3, 4, 5, 6, 7];
  const counts = {};
  hours.forEach((h) => (counts[h] = 0));
  items.forEach((i) => {
    const h = new Date(i.createdAt).getHours();
    if (counts[h] !== undefined) counts[h]++;
  });

  const maxVal = Math.max(1, ...Object.values(counts));
  const chart = document.getElementById("hourChart");
  chart.innerHTML = "";
  hours.forEach((h) => {
    const pct = Math.round((counts[h] / maxVal) * 100);
    const col = document.createElement("div");
    col.className = "hour-col";
    col.innerHTML = `
      <div class="hour-bar" style="height: ${Math.max(5, pct)}%;"></div>
      <span class="hour-label">${String(h).padStart(2, "0")}h</span>
    `;
    chart.appendChild(col);
  });
}

// --- Wake Lock ---
async function requestWakeLock() {
  if ("wakeLock" in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request("screen");
    } catch (err) {}
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && isNightMode) requestWakeLock();
});

// --- Audio & Detekcija ---
function getSupportedMimeType() {
  const types = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"];
  for (const t of types) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(t)) return t;
  }
  return "";
}

async function initAudio() {
  if (micStream) return;
  micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AudioContextClass();
  const source = audioCtx.createMediaStreamSource(micStream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser);
}

function getSoundLevel() {
  const data = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const norm = (data[i] - 128) / 128;
    sum += norm * norm;
  }
  const rms = Math.sqrt(sum / data.length);
  const db = 20 * Math.log10(rms || 1e-5);
  return Math.max(0, Math.min(100, Math.round(((db + 60) / 55) * 100)));
}

function isLikelySpeech() {
  if (!ignoreSnoring) return true;
  const freq = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(freq);
  const binHz = (audioCtx.sampleRate || 48000) / analyser.fftSize;

  const lowStart = Math.max(1, Math.floor(60 / binHz));
  const lowEnd = Math.floor(250 / binHz);
  const midStart = Math.floor(300 / binHz);
  const midEnd = Math.min(freq.length - 1, Math.floor(3000 / binHz));

  let lowSum = 0;
  for (let i = lowStart; i <= lowEnd; i++) lowSum += freq[i];
  const lowAvg = lowSum / Math.max(1, lowEnd - lowStart + 1);

  let midSum = 0;
  for (let i = midStart; i <= midEnd; i++) midSum += freq[i];
  const midAvg = midSum / Math.max(1, midEnd - midStart + 1);

  return midAvg >= lowAvg * 0.45 && midAvg > 8;
}

function startClipRecording() {
  if (isRecording || !micStream) return;
  const mimeType = getSupportedMimeType();
  chunks = [];
  currentClipPeak = 0;
  mediaRecorder = mimeType ? new MediaRecorder(micStream, { mimeType }) : new MediaRecorder(micStream);

  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  mediaRecorder.onstop = async () => {
    const durationMs = Date.now() - recordStartTime;
    if (durationMs >= MIN_CLIP_MS && chunks.length > 0) {
      const finalType = mediaRecorder.mimeType || mimeType || "audio/mp4";
      const blob = new Blob(chunks, { type: finalType });
      sessionClipsCount++;
      nightClipsCount.textContent = `Uhvaćeno klipova: ${sessionClipsCount}`;
      await saveRecording(blob, finalType, Math.round(durationMs / 1000), currentClipPeak);
    }
    chunks = [];
  };

  mediaRecorder.start();
  isRecording = true;
  recordStartTime = Date.now();
  lastLoudTime = Date.now();
  nightStatus.textContent = "Snimam govor...";
  nightStatus.classList.add("recording");
  nightPulse.classList.add("recording");
}

function stopClipRecording() {
  if (!isRecording || !mediaRecorder) return;
  isRecording = false;
  if (mediaRecorder.state !== "inactive") mediaRecorder.stop();
  nightStatus.textContent = "Slušam tišinu...";
  nightStatus.classList.remove("recording");
  nightPulse.classList.remove("recording");
}

function monitorLoop() {
  if (!isListening) return;
  const level = getSoundLevel();
  levelValue.textContent = `${level}%`;
  drawWaveform(level);

  if (isNightMode) {
    const now = Date.now();
    if (now < nightStartActiveTs) {
      const leftMin = Math.ceil((nightStartActiveTs - now) / 60000);
      nightStatus.textContent = `Odgoda aktivna (još ${leftMin} min)...`;
    } else {
      if (!isRecording) nightStatus.textContent = "Slušam tišinu...";
      if (level >= threshold && isLikelySpeech()) {
        lastLoudTime = now;
        if (level > currentClipPeak) currentClipPeak = level;
        if (!isRecording) startClipRecording();
      } else if (isRecording && now - lastLoudTime > SILENCE_TIMEOUT_MS) {
        stopClipRecording();
      }
    }
  }

  animFrameId = requestAnimationFrame(monitorLoop);
}

function updateNightTimers() {
  nightClock.textContent = new Date().toLocaleTimeString("bs-BA", {
    hour: "2-digit",
    minute: "2-digit"
  });
  const sec = Math.floor((Date.now() - nightStartTs) / 1000);
  const h = String(Math.floor(sec / 3600)).padStart(2, "0");
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
  const s = String(sec % 60).padStart(2, "0");
  nightSessionTime.textContent = `Sesija: ${h}:${m}:${s}`;
}

// --- Kontrole ---
testMicBtn.addEventListener("click", async () => {
  try {
    if (isListening && !isNightMode) {
      stopAll();
      return;
    }
    await initAudio();
    if (audioCtx.state === "suspended") await audioCtx.resume();
    isListening = true;
    testMicBtn.textContent = "Zaustavi test";
    liveBadge.textContent = "Testiranje";
    statusText.textContent = "Podesi prag tako da crtkana linija bude malo iznad buke.";
    monitorLoop();
  } catch (err) {
    statusText.textContent = "Greška: dozvoli pristup mikrofonu u Safariju.";
  }
});

calibrateBtn.addEventListener("click", async () => {
  try {
    await initAudio();
    if (audioCtx.state === "suspended") await audioCtx.resume();
    calibrateBtn.disabled = true;
    calibrateBtn.textContent = "Mjerim tišinu...";
    statusText.textContent = "Budi tih 5 sekundi...";

    const samples = [];
    const start = Date.now();
    const timer = setInterval(() => {
      samples.push(getSoundLevel());
      if (Date.now() - start >= 5000) {
        clearInterval(timer);
        const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
        const suggested = Math.min(85, Math.max(20, Math.round(avg + 14)));
        threshold = suggested;
        thresholdSlider.value = suggested;
        thresholdValue.textContent = `${suggested}%`;
        drawWaveform(0);
        calibrateBtn.disabled = false;
        calibrateBtn.textContent = "Kalibriši (5s)";
        statusText.textContent = `Kalibrisano! Prag postavljen na ${suggested}%.`;
      }
    }, 150);
  } catch (err) {
    calibrateBtn.disabled = false;
    calibrateBtn.textContent = "Kalibriši (5s)";
    statusText.textContent = "Greška: dozvoli pristup mikrofonu.";
  }
});

startBtn.addEventListener("click", async () => {
  try {
    await initAudio();
    if (audioCtx.state === "suspended") await audioCtx.resume();
    await requestWakeLock();
    isListening = true;
    isNightMode = true;
    sessionClipsCount = 0;
    nightStartTs = Date.now();
    nightStartActiveTs = nightStartTs + delayMinutes * 60000;
    nightClipsCount.textContent = "Uhvaćeno klipova: 0";
    nightOverlay.classList.remove("hidden");
    updateNightTimers();
    sessionTimerId = setInterval(updateNightTimers, 1000);
    monitorLoop();
  } catch (err) {
    statusText.textContent = "Greška: dozvoli pristup mikrofonu u Safariju.";
  }
});

function stopAll() {
  if (isRecording) stopClipRecording();
  isListening = false;
  isNightMode = false;
  cancelAnimationFrame(animFrameId);
  clearInterval(sessionTimerId);
  nightOverlay.classList.add("hidden");
  testMicBtn.textContent = "Testiraj mikrofon";
  liveBadge.textContent = "Spremno";
  levelValue.textContent = "0%";
  bars.fill(4);
  drawWaveform(0);
  statusText.textContent = "Sesija završena.";

  if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
}

stopNightBtn.addEventListener("click", stopAll);
clearAllBtn.addEventListener("click", () => {
  if (confirm("Obrisati sve snimke?")) clearAllRecordings();
});

renderRecordings();

document.addEventListener("gesturestart", (e) => e.preventDefault());
document.addEventListener("gesturechange", (e) => e.preventDefault());
document.addEventListener("gestureend", (e) => e.preventDefault());
document.addEventListener("touchmove", (e) => {
  if (e.touches.length > 1) e.preventDefault();
}, { passive: false });

let playbackCtx = null;

function attachClipVisualizer(audioEl, canvasEl) {
  const cCtx = canvasEl.getContext("2d");
  const history = Array.from({ length: 36 }, () => ({ h: 4, type: "idle" }));
  let clipAnalyser = null;
  let rafId = null;

  function draw() {
    const w = canvasEl.width;
    const h = canvasEl.height;
    cCtx.clearRect(0, 0, w, h);
    const barW = (w / history.length) * 0.62;
    const gap = (w / history.length) * 0.38;

    history.forEach((bar, i) => {
      const barH = Math.max(4, (bar.h / 100) * (h - 8));
      const x = i * (barW + gap);
      const y = (h - barH) / 2;

      if (bar.type === "speech") {
        cCtx.fillStyle = "#38bdf8"; // Plava - govor
      } else if (bar.type === "snore") {
        cCtx.fillStyle = "#fbbf24"; // Zlatna - hrkanje
      } else {
        cCtx.fillStyle = "rgba(148, 163, 184, 0.22)";
      }

      cCtx.beginPath();
      cCtx.roundRect(x, y, barW, barH, 3);
      cCtx.fill();
    });
  }

  draw();

  function tick() {
    if (audioEl.paused || audioEl.ended) return;

    const freq = new Uint8Array(clipAnalyser.frequencyBinCount);
    clipAnalyser.getByteFrequencyData(freq);
    const timeData = new Uint8Array(clipAnalyser.fftSize);
    clipAnalyser.getByteTimeDomainData(timeData);

    let sum = 0;
    for (let i = 0; i < timeData.length; i++) {
      const norm = (timeData[i] - 128) / 128;
      sum += norm * norm;
    }
    const rms = Math.sqrt(sum / timeData.length);
    const db = 20 * Math.log10(rms || 1e-5);
    const level = Math.max(4, Math.min(100, Math.round(((db + 60) / 55) * 100)));

    const binHz = (playbackCtx.sampleRate || 48000) / clipAnalyser.fftSize;
    const lowStart = Math.max(1, Math.floor(60 / binHz));
    const lowEnd = Math.floor(250 / binHz);
    const midStart = Math.floor(300 / binHz);
    const midEnd = Math.min(freq.length - 1, Math.floor(3000 / binHz));

    let lowSum = 0;
    for (let i = lowStart; i <= lowEnd; i++) lowSum += freq[i];
    const lowAvg = lowSum / Math.max(1, lowEnd - lowStart + 1);

    let midSum = 0;
    for (let i = midStart; i <= midEnd; i++) midSum += freq[i];
    const midAvg = midSum / Math.max(1, midEnd - midStart + 1);

    let type = "idle";
    if (level > 12) {
      type = midAvg >= lowAvg * 0.45 && midAvg > 8 ? "speech" : "snore";
    }

    history.shift();
    history.push({ h: level, type });
    draw();
    rafId = requestAnimationFrame(tick);
  }

  audioEl.addEventListener("play", async () => {
    document.querySelectorAll(".recording-item audio").forEach((other) => {
      if (other !== audioEl && !other.paused) other.pause();
    });

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!playbackCtx) playbackCtx = new AudioContextClass();
    if (playbackCtx.state === "suspended") await playbackCtx.resume();

    if (!clipAnalyser) {
      const source = playbackCtx.createMediaElementSource(audioEl);
      clipAnalyser = playbackCtx.createAnalyser();
      clipAnalyser.fftSize = 1024;
      source.connect(clipAnalyser);
      clipAnalyser.connect(playbackCtx.destination);
    }

    cancelAnimationFrame(rafId);
    tick();
  });

  audioEl.addEventListener("pause", () => cancelAnimationFrame(rafId));
  audioEl.addEventListener("ended", () => cancelAnimationFrame(rafId));
}