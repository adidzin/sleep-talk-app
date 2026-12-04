const DB_NAME = "SleepTalkDB";
const STORE_NAME = "recordings";
const SILENCE_TIMEOUT_MS = 4000; // Zaustavlja snimanje nakon 4s tišine
const MIN_CLIP_MS = 1200;        // Ignoriše kratke šumove ispod 1.2s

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
let wakeLock = null;
let animFrameId = null;
let clockInterval = null;

const thresholdSlider = document.getElementById("thresholdSlider");
const thresholdValue = document.getElementById("thresholdValue");
const thresholdMarker = document.getElementById("thresholdMarker");
const meterFill = document.getElementById("meterFill");
const levelValue = document.getElementById("levelValue");
const statusText = document.getElementById("statusText");
const startBtn = document.getElementById("startBtn");
const testMicBtn = document.getElementById("testMicBtn");
const clearAllBtn = document.getElementById("clearAllBtn");
const recordingsList = document.getElementById("recordingsList");
const nightOverlay = document.getElementById("nightOverlay");
const nightClock = document.getElementById("nightClock");
const nightStatus = document.getElementById("nightStatus");
const stopNightBtn = document.getElementById("stopNightBtn");

let threshold = Number(thresholdSlider.value);
thresholdMarker.style.left = `${threshold}%`;

thresholdSlider.addEventListener("input", () => {
  threshold = Number(thresholdSlider.value);
  thresholdValue.textContent = `${threshold}%`;
  thresholdMarker.style.left = `${threshold}%`;
});

// --- IndexedDB za lokalno čuvanje snimaka ---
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

async function saveRecording(blob, mimeType, durationSec) {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, "readwrite");
  tx.objectStore(STORE_NAME).add({
    createdAt: Date.now(),
    durationSec,
    mimeType,
    blob
  });
  return new Promise((resolve) => {
    tx.oncomplete = () => {
      renderRecordings();
      resolve();
    };
  });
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
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, "readonly");
  const req = tx.objectStore(STORE_NAME).getAll();

  req.onsuccess = () => {
    const items = req.result.sort((a, b) => b.createdAt - a.createdAt);
    if (!items.length) {
      recordingsList.innerHTML = `<p class="empty">Još nema snimaka.</p>`;
      return;
    }

    recordingsList.innerHTML = "";
    for (const item of items) {
      const date = new Date(item.createdAt);
      const timeStr = date.toLocaleTimeString("bs-BA", { hour: "2-digit", minute: "2-digit" });
      const dateStr = date.toLocaleDateString("bs-BA");
      const url = URL.createObjectURL(item.blob);

      const div = document.createElement("div");
      div.className = "recording-item";
      div.innerHTML = `
        <div class="recording-meta">
          <span>${dateStr} u <strong>${timeStr}</strong></span>
          <span>${item.durationSec}s</span>
        </div>
        <audio controls src="${url}"></audio>
        <div class="recording-actions">
          <button class="btn-text" data-id="${item.id}">Obriši</button>
        </div>
      `;
      div.querySelector("button").addEventListener("click", () => deleteRecording(item.id));
      recordingsList.appendChild(div);
    }
  };
}

// --- Wake Lock da se ekran ne ugasi ---
async function requestWakeLock() {
  if ("wakeLock" in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request("screen");
    } catch (err) {
      console.warn("Wake Lock nije dostupan:", err);
    }
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && isNightMode) {
    requestWakeLock();
  }
});

// --- Audio i detekcija glasa ---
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

function startClipRecording() {
  if (isRecording || !micStream) return;
  const mimeType = getSupportedMimeType();
  chunks = [];
  mediaRecorder = mimeType ? new MediaRecorder(micStream, { mimeType }) : new MediaRecorder(micStream);

  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  mediaRecorder.onstop = async () => {
    const durationMs = Date.now() - recordStartTime;
    if (durationMs >= MIN_CLIP_MS && chunks.length > 0) {
      const finalType = mediaRecorder.mimeType || mimeType || "audio/mp4";
      const blob = new Blob(chunks, { type: finalType });
      await saveRecording(blob, finalType, Math.round(durationMs / 1000));
    }
    chunks = [];
  };

  mediaRecorder.start();
  isRecording = true;
  recordStartTime = Date.now();
  lastLoudTime = Date.now();
  nightStatus.textContent = "Snimam govor...";
  nightStatus.classList.add("recording");
}

function stopClipRecording() {
  if (!isRecording || !mediaRecorder) return;
  isRecording = false;
  if (mediaRecorder.state !== "inactive") {
    mediaRecorder.stop();
  }
  nightStatus.textContent = "Slušam tišinu...";
  nightStatus.classList.remove("recording");
}

function monitorLoop() {
  if (!isListening) return;
  const level = getSoundLevel();
  meterFill.style.width = `${level}%`;
  levelValue.textContent = `${level}%`;

  if (isNightMode) {
    const now = Date.now();
    if (level >= threshold) {
      lastLoudTime = now;
      if (!isRecording) startClipRecording();
    } else if (isRecording && now - lastLoudTime > SILENCE_TIMEOUT_MS) {
      stopClipRecording();
    }
  }

  animFrameId = requestAnimationFrame(monitorLoop);
}

function updateClock() {
  nightClock.textContent = new Date().toLocaleTimeString("bs-BA", {
    hour: "2-digit",
    minute: "2-digit"
  });
}

// --- Dugmad ---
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
    statusText.textContent = "Podesi prag tako da bijela linija bude malo iznad buke u sobi.";
    monitorLoop();
  } catch (err) {
    statusText.textContent = "Greška: dozvoli pristup mikrofonu u Safariju.";
  }
});

startBtn.addEventListener("click", async () => {
  try {
    await initAudio();
    if (audioCtx.state === "suspended") await audioCtx.resume();
    await requestWakeLock();
    isListening = true;
    isNightMode = true;
    nightOverlay.classList.remove("hidden");
    updateClock();
    clockInterval = setInterval(updateClock, 15000);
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
  clearInterval(clockInterval);
  nightOverlay.classList.add("hidden");
  testMicBtn.textContent = "Testiraj mikrofon";
  meterFill.style.width = "0%";
  levelValue.textContent = "0%";
  statusText.textContent = "Snimanje zaustavljeno.";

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