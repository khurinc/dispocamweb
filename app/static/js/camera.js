document.addEventListener("DOMContentLoaded", () => {
  const config = window.CAMERA_CONFIG || { maxPhotos: 24, cooldownSeconds: 3, secondsUntilReady: 0, remaining: 24 };

  const introScreen = document.getElementById("intro-screen");
  const startBtn = document.getElementById("start-btn");
  const shootingScreen = document.getElementById("shooting-screen");
  const liveVideo = document.getElementById("live-video");
  const placeholder = document.getElementById("viewfinder-placeholder");
  const cameraLoading = document.getElementById("camera-loading");
  const developingOverlay = document.getElementById("developing-overlay");
  const developingText = developingOverlay ? developingOverlay.querySelector(".overlay-text") : null;
  const fileInput = document.getElementById("photo-input");
  const canvas = document.getElementById("capture-canvas");
  const shutterBtn = document.getElementById("shutter-btn");
  const counterEl = document.getElementById("frame-counter");
  const statusEl = document.getElementById("status-message");
  const toastEl = document.getElementById("toast");
  const flashEl = document.getElementById("flash");
  const flashToggle = document.getElementById("flash-toggle");
  const flashIcon = document.getElementById("flash-icon");
  const flipBtn = document.getElementById("flip-camera-btn");
  const guestForm = document.getElementById("guest-form");
  const guestNameInput = document.getElementById("guest-name-input");
  const guestMessageInput = document.getElementById("guest-message-input");
  const guestFormError = document.getElementById("guest-form-error");
  const guestNameDisplay = document.getElementById("guest-name-display");
  const editGuestBtn = document.getElementById("edit-guest-btn");
  const guideScreen = document.getElementById("guide-screen");
  const guideGuestName = document.getElementById("guide-guest-name");
  const launchCameraBtn = document.getElementById("launch-camera-btn");
  const backToGuestBtn = document.getElementById("back-to-guest-btn");
  const zoomControls = document.getElementById("zoom-controls");
  const zoom1xBtn = document.getElementById("zoom-1x-btn");
  const zoom2xBtn = document.getElementById("zoom-2x-btn");
  const viewfinder = document.getElementById("viewfinder");

  if (!startBtn) return; // roll already finished

  let usingLiveCamera = false;
  let mediaStream = null;
  let isBusy = false;
  let flashEnabled = false;  // default mati (bisa diaktifkan manual)
  let torchSupported = false;  // detected after getUserMedia succeeds
  let currentFacingMode = "environment"; // "environment" (belakang) atau "user" (depan)
  let currentZoom = 1.0;
  let hardwareZoomSupported = false;
  let minZoom = 1.0;
  let maxZoom = 3.5;
  let wakeLock = null;
  let toastTimer = null;
  let tapLockTimer = null;
  let tapLocked = false;
  let serverRemaining = Number(config.remaining ?? config.maxPhotos ?? 24);
  let serverFinished = Boolean(serverRemaining <= 0);
  let pendingCount = 0;
  let isProcessingQueue = false;
  let queueHasNetworkError = false;
  let nextAllowedUploadAt = config.secondsUntilReady > 0
    ? Date.now() + Math.round(config.secondsUntilReady * 1000)
    : 0;
  let retryWakeResolver = null;

  const CAPTURE_MAX_DIM = 2560;
  const CAPTURE_JPEG_QUALITY = 0.92;
  const SHOT_TAP_LOCK_MS = 450;

  function effectiveRemaining() {
    return Math.max(0, serverRemaining - pendingCount);
  }

  // ── Persistent IndexedDB Queue (with memory fallback) ────────────
  const PhotoQueueStore = (() => {
    const DB_NAME = "dispocam_upload_queue_v1";
    const STORE_NAME = "pending_shots";
    let dbPromise = null;
    let memIdSeq = 0;
    const memQueue = [];

    function openDB() {
      if (typeof indexedDB === "undefined") {
        return Promise.reject(new Error("IndexedDB unavailable"));
      }
      if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
          let settled = false;
          const timeoutId = setTimeout(() => {
            if (!settled) {
              settled = true;
              dbPromise = null;
              reject(new Error("IndexedDB open timeout"));
            }
          }, 1500);
          const req = indexedDB.open(DB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME, { keyPath: "id", autoIncrement: true });
            }
          };
          req.onsuccess = () => {
            if (!settled) {
              settled = true;
              clearTimeout(timeoutId);
              resolve(req.result);
            }
          };
          req.onerror = () => {
            if (!settled) {
              settled = true;
              clearTimeout(timeoutId);
              dbPromise = null;
              reject(req.error || new Error("IndexedDB open failed"));
            }
          };
          req.onblocked = () => {
            if (!settled) {
              settled = true;
              clearTimeout(timeoutId);
              dbPromise = null;
              reject(new Error("IndexedDB blocked"));
            }
          };
        });
      }
      return dbPromise;
    }

    async function enqueue(blob, filename) {
      try {
        const bytes = await blob.arrayBuffer();
        const db = await openDB();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).add({
            bytes,
            type: blob.type || "image/jpeg",
            filename: filename || "capture.jpg",
            createdAt: Date.now()
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } catch (_) {
        memQueue.push({
          id: ++memIdSeq,
          blob,
          filename: filename || "capture.jpg",
          createdAt: Date.now(),
          _mem: true
        });
      }
    }

    async function listAll() {
      let idbItems = [];
      try {
        const db = await openDB();
        idbItems = await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, "readonly");
          const req = tx.objectStore(STORE_NAME).getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => reject(req.error);
        });
      } catch (_) {
        idbItems = [];
      }
      return idbItems.concat(memQueue).sort((a, b) => a.createdAt - b.createdAt);
    }

    async function remove(item) {
      if (item._mem) {
        const idx = memQueue.findIndex(x => x.id === item.id);
        if (idx !== -1) memQueue.splice(idx, 1);
        return;
      }
      try {
        const db = await openDB();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).delete(item.id);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } catch (_) { }
    }

    async function clear() {
      memQueue.length = 0;
      try {
        const db = await openDB();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } catch (_) { }
    }

    async function count() {
      const items = await listAll();
      return items.length;
    }

    return { enqueue, listAll, remove, clear, count };
  })();

  // ── Counter display ──────────────────────────────────────────────
  function updateCounter(remaining, max) {
    counterEl.textContent = `${remaining} / ${max}`;
    counterEl.classList.toggle("low", remaining > 0 && remaining <= 3);
    counterEl.classList.toggle("critical", remaining === 0);
  }
  updateCounter(config.remaining, config.maxPhotos);

  // ── Flash / torch ─────────────────────────────────────────────────
  // Tries hardware torch (ImageCapture constraint) when the browser and
  // device support it. Falls back silently to the screen-flash overlay.
  // The toggle button stays hidden until we know torch is available --
  // no confusing dead buttons.
  async function setTorch(on) {
    if (!torchSupported || !mediaStream) return;
    try {
      const track = mediaStream.getVideoTracks()[0];
      if (track) await track.applyConstraints({ advanced: [{ torch: on }] });
    } catch (_) { }
  }

  function updateFlashUI() {
    flashIcon.textContent = "⚡";
    flashToggle.classList.toggle("flash-off", !flashEnabled);
    flashToggle.title = flashEnabled ? "Flash aktif" : "Flash nonaktif";
  }
  updateFlashUI();

  flashToggle.addEventListener("click", () => {
    flashEnabled = !flashEnabled;
    updateFlashUI();
    showToast(flashEnabled ? "Flash aktif ⚡" : "Flash nonaktif");
  });

  if (flipBtn) {
    flipBtn.addEventListener("click", async () => {
      if (isBusy || shutterBtn.disabled) return;
      currentFacingMode = currentFacingMode === "environment" ? "user" : "environment";
      fileInput.setAttribute("capture", currentFacingMode);

      if (usingLiveCamera) {
        cameraLoading.classList.remove("hidden");
        stopLiveCamera();
        usingLiveCamera = await tryStartLiveCamera(currentFacingMode);
        cameraLoading.classList.add("hidden");
        if (!usingLiveCamera) {
          placeholder.classList.remove("hidden");
        }
      }
      showToast(currentFacingMode === "user" ? "Kamera Depan (Selfie) 🤳" : "Kamera Belakang 📸");
    });
  }

  async function initTorchSupport() {
    if (!mediaStream) return;
    const track = mediaStream.getVideoTracks()[0];
    if (!track) return;
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    if (caps.torch) {
      torchSupported = true;
      flashToggle.classList.remove("hidden");
      updateFlashUI();
    } else {
      torchSupported = false;
      flashToggle.classList.add("hidden");
    }
  }

  // ── Zoom In / Zoom Out ─────────────────────────────────────────────
  function updateZoomUI() {
    if (zoom1xBtn && zoom2xBtn) {
      const is1x = Math.abs(currentZoom - 1.0) < 0.25;
      const is2x = Math.abs(currentZoom - 2.0) < 0.25;
      zoom1xBtn.classList.toggle("active", is1x);
      zoom2xBtn.classList.toggle("active", is2x);
    }
  }

  async function applyZoom(targetZoom) {
    targetZoom = Math.max(minZoom, Math.min(targetZoom, maxZoom));
    currentZoom = Math.round(targetZoom * 10) / 10;

    // 1. Try hardware camera sensor zoom if supported (Android Chrome)
    if (hardwareZoomSupported && mediaStream) {
      const track = mediaStream.getVideoTracks()[0];
      if (track) {
        try {
          await track.applyConstraints({ advanced: [{ zoom: currentZoom }] });
        } catch (_) { }
      }
    }

    // 2. Viewfinder visual zoom (universal smooth scaling for iOS Safari & Android)
    if (liveVideo) {
      if (hardwareZoomSupported) {
        liveVideo.style.transform = currentFacingMode === "user" ? "scaleX(-1)" : "none";
      } else {
        liveVideo.style.transform = currentFacingMode === "user"
          ? `scale(${-currentZoom}, ${currentZoom})`
          : `scale(${currentZoom})`;
      }
    }

    updateZoomUI();
  }

  function initZoomSupport() {
    if (!mediaStream) return;
    const track = mediaStream.getVideoTracks()[0];
    if (!track) return;
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    if (caps.zoom) {
      hardwareZoomSupported = true;
      minZoom = caps.zoom.min || 1.0;
      maxZoom = Math.min(caps.zoom.max || 4.0, 5.0);
    } else {
      hardwareZoomSupported = false;
      minZoom = 1.0;
      maxZoom = 3.5;
    }
    currentZoom = 1.0;
    if (zoomControls) zoomControls.classList.remove("hidden");
    applyZoom(1.0);
  }

  if (zoom1xBtn) {
    zoom1xBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      applyZoom(1.0);
    });
  }

  if (zoom2xBtn) {
    zoom2xBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      applyZoom(2.0);
    });
  }

  // ── Pinch to Zoom Gesture on Viewfinder ──────────────────────────
  if (viewfinder) {
    let pinchStartDistance = 0;
    let pinchStartZoom = 1.0;

    viewfinder.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) {
        pinchStartDistance = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        pinchStartZoom = currentZoom;
      }
    }, { passive: true });

    viewfinder.addEventListener("touchmove", (e) => {
      if (e.touches.length === 2 && pinchStartDistance > 0) {
        e.preventDefault();
        const currentDistance = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const factor = currentDistance / pinchStartDistance;
        applyZoom(pinchStartZoom * factor);
      }
    }, { passive: false });

    viewfinder.addEventListener("touchend", (e) => {
      if (e.touches.length < 2) {
        pinchStartDistance = 0;
      }
    }, { passive: true });
  }

  // ── Toast ─────────────────────────────────────────────────────────
  function showToast(msg, duration = 1800) {
    if (!toastEl) return;
    if (toastTimer) clearTimeout(toastTimer);
    toastEl.textContent = msg;
    toastEl.classList.remove("hidden");
    toastTimer = setTimeout(() => toastEl.classList.add("hidden"), duration);
  }

  // ── Sound (synthesised, no files) ────────────────────────────────
  function playShutterSound() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const now = ctx.currentTime;

      const click = ctx.createOscillator();
      const cGain = ctx.createGain();
      click.type = "square";
      click.frequency.setValueAtTime(1100, now);
      cGain.gain.setValueAtTime(0.14, now);
      cGain.gain.exponentialRampToValueAtTime(0.001, now + 0.04);
      click.connect(cGain).connect(ctx.destination);
      click.start(now); click.stop(now + 0.05);

      const thud = ctx.createOscillator();
      const tGain = ctx.createGain();
      thud.type = "sine";
      thud.frequency.setValueAtTime(200, now + 0.04);
      tGain.gain.setValueAtTime(0.11, now + 0.04);
      tGain.gain.exponentialRampToValueAtTime(0.001, now + 0.13);
      thud.connect(tGain).connect(ctx.destination);
      thud.start(now + 0.04); thud.stop(now + 0.14);

      setTimeout(() => ctx.close(), 400);
    } catch (_) { }
  }

  function hapticBuzz() {
    try { navigator.vibrate && navigator.vibrate(30); } catch (_) { }
  }

  // ── Screen wake lock (keep screen on while shooting) ─────────────
  async function requestWakeLock() {
    try {
      if ("wakeLock" in navigator) {
        wakeLock = await navigator.wakeLock.request("screen");
      }
    } catch (_) { }
  }

  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "visible") {
      wakeUploadWorker();
      if (
        shootingScreen &&
        !shootingScreen.classList.contains("hidden") &&
        !mediaStream &&
        effectiveRemaining() > 0
      ) {
        cameraLoading.classList.remove("hidden");
        usingLiveCamera = await tryStartLiveCamera(currentFacingMode);
        if (!usingLiveCamera) {
          cameraLoading.classList.add("hidden");
          placeholder.classList.remove("hidden");
        }
      }
      if (usingLiveCamera) {
        await requestWakeLock();
      }
    }
    if (document.visibilityState === "hidden") {
      stopLiveCamera();
    }
  });
  window.addEventListener("pagehide", stopLiveCamera);

  // ── Live camera ───────────────────────────────────────────────────
  async function tryStartLiveCamera(facingMode = currentFacingMode) {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      return false;
    }
    const attempts = [
      { video: { facingMode: { exact: facingMode }, width: { ideal: CAPTURE_MAX_DIM }, height: { ideal: CAPTURE_MAX_DIM } }, audio: false },
      { video: { facingMode: { ideal: facingMode }, width: { ideal: CAPTURE_MAX_DIM }, height: { ideal: CAPTURE_MAX_DIM } }, audio: false },
      { video: { facingMode: facingMode }, audio: false },
      { video: true, audio: false },
    ];
    for (const constraints of attempts) {
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
        liveVideo.srcObject = mediaStream;
        await liveVideo.play().catch(() => { });
        liveVideo.classList.remove("hidden");
        liveVideo.classList.toggle("mirrored", facingMode === "user");
        cameraLoading.classList.add("hidden");
        placeholder.classList.add("hidden");
        await initTorchSupport();
        initZoomSupport();
        return true;
      } catch (_) { }
    }
    return false;
  }

  function stopLiveCamera() {
    mediaStream?.getTracks().forEach(t => t.stop());
    mediaStream = null;
    if (zoomControls) zoomControls.classList.add("hidden");
  }

  // ── Capture from live video ───────────────────────────────────────
  function captureFromLiveVideo() {
    const track = mediaStream.getVideoTracks()[0];
    const settings = track?.getSettings?.() ?? {};
    let w = settings.width || liveVideo.videoWidth || 1920;
    let h = settings.height || liveVideo.videoHeight || 1080;

    // Cap resolution at Full HD (1920px) for fast encoding & upload over mobile networks
    if (w > CAPTURE_MAX_DIM || h > CAPTURE_MAX_DIM) {
      if (w > h) {
        h = Math.round((h * CAPTURE_MAX_DIM) / w);
        w = CAPTURE_MAX_DIM;
      } else {
        w = Math.round((w * CAPTURE_MAX_DIM) / h);
        h = CAPTURE_MAX_DIM;
      }
    }

    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { alpha: false }) || canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.save();

    if (hardwareZoomSupported || currentZoom <= 1.05) {
      ctx.drawImage(liveVideo, 0, 0, w, h);
    } else {
      // Precise center crop for digital zoom (e.g. on iPhone / iOS Safari)
      const srcW = liveVideo.videoWidth || w;
      const srcH = liveVideo.videoHeight || h;
      const cropW = srcW / currentZoom;
      const cropH = srcH / currentZoom;
      const cropX = (srcW - cropW) / 2;
      const cropY = (srcH - cropH) / 2;
      ctx.drawImage(liveVideo, cropX, cropY, cropW, cropH, 0, 0, w, h);
    }

    ctx.restore();
    return new Promise(res => canvas.toBlob(blob => res(blob), "image/jpeg", CAPTURE_JPEG_QUALITY));
  }

  // Compress oversized fallback camera files before upload
  async function compressImageFile(file) {
    if (file.type === "image/jpeg" && file.size <= 2.5 * 1024 * 1024) {
      return { blob: file, filename: file.name || "capture.jpg" };
    }
    try {
      let source;
      let width;
      let height;
      let cleanup = () => {};

      if (typeof createImageBitmap === "function") {
        const bitmap = await createImageBitmap(file);
        source = bitmap;
        width = bitmap.width;
        height = bitmap.height;
        cleanup = () => bitmap.close();
      } else {
        const url = URL.createObjectURL(file);
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = url;
        });
        source = img;
        width = img.naturalWidth;
        height = img.naturalHeight;
        cleanup = () => URL.revokeObjectURL(url);
      }

      try {
        let w = width;
        let h = height;
        if (w > CAPTURE_MAX_DIM || h > CAPTURE_MAX_DIM) {
          if (w > h) {
            h = Math.round((h * CAPTURE_MAX_DIM) / w);
            w = CAPTURE_MAX_DIM;
          } else {
            w = Math.round((w * CAPTURE_MAX_DIM) / h);
            h = CAPTURE_MAX_DIM;
          }
        }
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d", { alpha: false }) || canvas.getContext("2d");
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(source, 0, 0, w, h);

        const blob = await new Promise(res => canvas.toBlob(b => res(b), "image/jpeg", CAPTURE_JPEG_QUALITY));
        if (blob) {
          const baseName = (file.name || "capture").replace(/\.[^/.]+$/, "");
          return { blob, filename: `${baseName}.jpg` };
        }
      } finally {
        cleanup();
      }
    } catch (_) {
      // Fall back to uploading original file if client-side decode fails
    }
    return { blob: file, filename: file.name || "capture.jpg" };
  }

  // ── Shot effects ──────────────────────────────────────────────────
  async function fireShotEffects() {
    if (flashEnabled) {
      if (torchSupported) {
        // Hardware torch: on for ~300ms around the shot
        await setTorch(true);
        setTimeout(() => setTorch(false), 300);
      } else {
        // Fallback: white screen flash overlay
        flashEl.classList.add("flash-active");
        setTimeout(() => flashEl.classList.remove("flash-active"), 200);
      }
    }
    playShutterSound();
    hapticBuzz();
  }

  // ── Shutter press ─────────────────────────────────────────────────
  async function handleShutterPress() {
    if (isBusy || tapLocked || shutterBtn.disabled || effectiveRemaining() <= 0) return;
    if (usingLiveCamera) {
      isBusy = true;
      try {
        await fireShotEffects();
        const blob = await captureFromLiveVideo();
        if (blob) {
          await enqueueCapturedPhoto(blob, "capture.jpg");
        } else {
          showToast("Gagal mengambil gambar, coba lagi.", 2000);
        }
      } finally {
        isBusy = false;
      }
    } else {
      fileInput.click();
    }
  }

  fileInput.addEventListener("change", async () => {
    if (!fileInput.files.length) return;
    isBusy = true;
    try {
      await fireShotEffects();
      const file = fileInput.files[0];
      statusEl.textContent = "Menyiapkan foto...";
      const { blob, filename } = await compressImageFile(file);
      fileInput.value = "";
      await enqueueCapturedPhoto(blob, filename);
    } finally {
      isBusy = false;
    }
  });

  shutterBtn.addEventListener("click", handleShutterPress);

  // ── Hardware / Remote Shutter & Keyboard Listeners ─────────────────
  // Mendukung tongsis Bluetooth, remote shutter, dan tombol fisik (VolumeUp, VolumeDown, Space, Enter)
  window.addEventListener("keydown", (e) => {
    const tag = document.activeElement?.tagName?.toLowerCase();
    if (tag === "input" || tag === "textarea") return;

    const triggerKeys = [
      "VolumeUp", "VolumeDown",
      "AudioVolumeUp", "AudioVolumeDown",
      "MediaPlayPause", "MediaTrackNext", "MediaTrackPrevious",
      " ", "Enter", "Spacebar"
    ];

    if (triggerKeys.includes(e.key) || triggerKeys.includes(e.code)) {
      if (usingLiveCamera && !shutterBtn.disabled && !isBusy) {
        e.preventDefault();
        handleShutterPress();
      }
    }
  });

  // ── Background Upload Queue & UI Sync ─────────────────────────────
  function sleepInterruptible(ms) {
    if (ms <= 0) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        retryWakeResolver = null;
        resolve();
      }, ms);
      retryWakeResolver = () => {
        clearTimeout(timer);
        retryWakeResolver = null;
        resolve();
      };
    });
  }

  function wakeUploadWorker() {
    if (retryWakeResolver) {
      retryWakeResolver();
    } else if (pendingCount > 0 && !isProcessingQueue) {
      processUploadQueue();
    }
  }

  function renderQueueUI() {
    const rem = effectiveRemaining();
    updateCounter(rem, config.maxPhotos);

    if (rem <= 0 && pendingCount > 0) {
      shutterBtn.disabled = true;
      shutterBtn.classList.add("winding");
      if (developingOverlay) {
        developingOverlay.classList.remove("hidden");
      }
      if (developingText) {
        developingText.textContent = queueHasNetworkError
          ? `Menunggu koneksi... (${pendingCount} foto lagi)`
          : `Menyimpan ${pendingCount} foto terakhir...`;
      }
      statusEl.textContent = `Menyimpan ${pendingCount} foto...`;
      return;
    }

    if (developingOverlay) {
      developingOverlay.classList.add("hidden");
    }

    shutterBtn.disabled = tapLocked || rem <= 0;
    shutterBtn.classList.toggle("winding", tapLocked);

    if (pendingCount > 0) {
      statusEl.textContent = queueHasNetworkError
        ? `Menunggu koneksi (${pendingCount} foto tersimpan di HP)...`
        : `Menyimpan ${pendingCount} foto di latar...`;
    } else {
      statusEl.textContent = "";
    }
  }

  function triggerShortTapLock() {
    if (tapLockTimer) clearTimeout(tapLockTimer);
    tapLocked = true;
    renderQueueUI();
    tapLockTimer = setTimeout(() => {
      tapLocked = false;
      tapLockTimer = null;
      renderQueueUI();
    }, SHOT_TAP_LOCK_MS);
  }

  async function enqueueCapturedPhoto(blob, filename) {
    await PhotoQueueStore.enqueue(blob, filename);
    pendingCount = await PhotoQueueStore.count();
    queueHasNetworkError = false;

    const rem = effectiveRemaining();
    if (rem <= 0) {
      showToast("Rol penuh! Menyimpan foto... 🎞️", 2000);
    } else if (rem === 1) {
      showToast("Jepret! Sisa 1 foto terakhir ✨", 1800);
    } else {
      showToast("Jepret! 📸", 800);
    }

    triggerShortTapLock();
    processUploadQueue();
  }

  async function processUploadQueue() {
    if (isProcessingQueue) return;
    isProcessingQueue = true;
    let retryAttempt = 0;

    try {
      while (true) {
        const items = await PhotoQueueStore.listAll();
        pendingCount = items.length;
        renderQueueUI();

        if (items.length === 0) {
          if (serverFinished || serverRemaining <= 0) {
            showFinishedState();
          }
          break;
        }

        const waitMs = nextAllowedUploadAt - Date.now();
        if (waitMs > 0) {
          await sleepInterruptible(waitMs);
          continue;
        }

        const item = items[0];
        const blob = item.blob || new Blob([item.bytes], { type: item.type || "image/jpeg" });
        const fd = new FormData();
        fd.append("photo", blob, item.filename || "capture.jpg");

        try {
          const res = await fetch("/capture", { method: "POST", body: fd });
          let data = {};
          try {
            data = await res.json();
          } catch (_) { }

          if (res.ok && data.success) {
            await PhotoQueueStore.remove(item);
            serverRemaining = data.remaining;
            config.remaining = data.remaining;
            serverFinished = Boolean(data.finished);
            queueHasNetworkError = false;
            retryAttempt = 0;

            const cdSec = data.cooldown_seconds ?? config.cooldownSeconds ?? 0;
            nextAllowedUploadAt = Date.now() + Math.max(0, Math.round(cdSec * 1000));

            pendingCount = await PhotoQueueStore.count();
            renderQueueUI();

            if (pendingCount === 0 && !serverFinished) {
              showToast("Semua foto tersimpan! 🎞️", 1200);
            }
          } else if (res.status === 429) {
            queueHasNetworkError = false;
            const waitSec = typeof data.cooldown_remaining === "number"
              ? data.cooldown_remaining
              : (config.cooldownSeconds || 2);
            nextAllowedUploadAt = Date.now() + Math.ceil((waitSec + 0.15) * 1000);
          } else if (res.status === 409 || data.finished) {
            await PhotoQueueStore.clear();
            serverRemaining = 0;
            config.remaining = 0;
            serverFinished = true;
            pendingCount = 0;
            queueHasNetworkError = false;
            renderQueueUI();
            showFinishedState();
            break;
          } else if (res.status === 400 || res.status === 413) {
            // Unrecoverable bad/oversized payload; drop it so queue doesn't stall
            await PhotoQueueStore.remove(item);
            retryAttempt = 0;
            pendingCount = await PhotoQueueStore.count();
            renderQueueUI();
          } else {
            throw new Error(`HTTP ${res.status}`);
          }
        } catch (err) {
          console.warn("Background upload retry scheduled:", err);
          queueHasNetworkError = true;
          pendingCount = await PhotoQueueStore.count();
          renderQueueUI();
          const backoffMs = Math.min(10000, 1500 * Math.pow(2, retryAttempt));
          retryAttempt = Math.min(retryAttempt + 1, 4);
          nextAllowedUploadAt = Date.now() + backoffMs;
          await sleepInterruptible(backoffMs);
        }
      }
    } finally {
      isProcessingQueue = false;
      if (pendingCount > 0) {
        setTimeout(() => {
          if (!isProcessingQueue) processUploadQueue();
        }, 250);
      }
    }
  }

  window.addEventListener("online", wakeUploadWorker);
  window.addEventListener("beforeunload", (e) => {
    if (pendingCount > 0) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  function escapeHtml(str) {
    if (!str) return "";
    return str.replace(/[&<>"']/g, m => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[m]);
  }

  // ── Finished state ────────────────────────────────────────────────
  function showFinishedState(guestName, voiceFile) {
    stopLiveCamera();
    if (introScreen) introScreen.classList.add("hidden");
    if (guideScreen) guideScreen.classList.add("hidden");
    if (shootingScreen) shootingScreen.classList.remove("hidden");
    const name = guestName || config.guestName || "";
    const nameHtml = name ? `, <strong>${escapeHtml(name)}</strong>` : "";
    const audioPath = voiceFile || config.voiceFile;
    const voiceHtml = audioPath
      ? `<div class="finished-voice-box">
           <span class="voice-box-label">🎙️ Pesan Suara Anda:</span>
           <audio controls src="/voice/${encodeURIComponent(audioPath)}" playsinline></audio>
         </div>`
      : "";

    shootingScreen.innerHTML =
      '<div class="intro-screen finished-screen">' +
      '<div class="wedding-crest">' +
      '<span class="crest-icon">🌸</span>' +
      '<span class="crest-subtitle">SYIFA &amp; FATKHUR</span>' +
      '</div>' +
      '<h1 class="intro-title">Rol Foto Telah Lengkap</h1>' +
      `<p class="intro-lead">Terima kasih banyak${nameHtml}! Seluruh momen berharga dan doa restu Anda telah tersimpan rapi dan menjadi kenangan terindah bagi Syifa &amp; Fatkhur.</p>` +
      voiceHtml +
      '<div class="finished-badge">🌸 Kenangan Indah Bersama Syifa &amp; Fatkhur 🌸</div>' +
      '</div>';
  }

  // ── Voice wishes recording ───────────────────────────────────────
  const recordVoiceBtn = document.getElementById("record-voice-btn");
  const stopVoiceBtn = document.getElementById("stop-voice-btn");
  const voiceTimer = document.getElementById("voice-timer");
  const voicePreview = document.getElementById("voice-preview");
  const voiceAudioPlayer = document.getElementById("voice-audio-player");
  const deleteVoiceBtn = document.getElementById("delete-voice-btn");
  const recordBtnText = document.getElementById("record-btn-text");

  let audioMediaStream = null;
  let audioMediaRecorder = null;
  let audioChunks = [];
  let recordedAudioBlob = null;
  let audioRecordTimer = null;
  let audioSeconds = 0;
  const MAX_AUDIO_SECONDS = 60;

  function formatAudioTime(sec) {
    const m = Math.floor(sec / 60).toString().padStart(2, "0");
    const s = (sec % 60).toString().padStart(2, "0");
    return `${m}:${s}`;
  }

  function stopAudioRecording() {
    if (audioRecordTimer) {
      clearInterval(audioRecordTimer);
      audioRecordTimer = null;
    }
    if (audioMediaRecorder && audioMediaRecorder.state !== "inactive") {
      audioMediaRecorder.stop();
    }
  }

  if (recordVoiceBtn) {
    recordVoiceBtn.addEventListener("click", async () => {
      try {
        audioMediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        alert("Mohon izinkan akses mikrofon di browser Anda untuk merekam ucapan suara.");
        return;
      }

      let mimeType = "";
      if (typeof MediaRecorder !== "undefined") {
        if (MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) {
          mimeType = "audio/webm;codecs=opus";
        } else if (MediaRecorder.isTypeSupported("audio/mp4")) {
          mimeType = "audio/mp4";
        } else if (MediaRecorder.isTypeSupported("audio/webm")) {
          mimeType = "audio/webm";
        }
      }

      audioChunks = [];
      try {
        audioMediaRecorder = new MediaRecorder(audioMediaStream, mimeType ? { mimeType } : undefined);
      } catch (e) {
        audioMediaRecorder = new MediaRecorder(audioMediaStream);
      }

      audioMediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          audioChunks.push(e.data);
        }
      };

      audioMediaRecorder.onstop = () => {
        recordedAudioBlob = new Blob(audioChunks, { type: audioMediaRecorder.mimeType || "audio/webm" });
        const audioUrl = URL.createObjectURL(recordedAudioBlob);
        voiceAudioPlayer.src = audioUrl;
        voicePreview.classList.remove("hidden");
        recordVoiceBtn.classList.add("hidden");
        stopVoiceBtn.classList.add("hidden");
        voiceTimer.classList.add("hidden");

        if (audioMediaStream) {
          audioMediaStream.getTracks().forEach(track => track.stop());
          audioMediaStream = null;
        }
      };

      audioMediaRecorder.start(200);
      recordVoiceBtn.classList.add("hidden");
      stopVoiceBtn.classList.remove("hidden");
      voiceTimer.classList.remove("hidden");
      voicePreview.classList.add("hidden");

      audioSeconds = 0;
      voiceTimer.textContent = `00:00 / 01:00`;
      if (audioRecordTimer) clearInterval(audioRecordTimer);
      audioRecordTimer = setInterval(() => {
        audioSeconds++;
        voiceTimer.textContent = `${formatAudioTime(audioSeconds)} / 01:00`;
        if (audioSeconds >= MAX_AUDIO_SECONDS) {
          stopAudioRecording();
        }
      }, 1000);
    });
  }

  if (stopVoiceBtn) {
    stopVoiceBtn.addEventListener("click", stopAudioRecording);
  }

  if (deleteVoiceBtn) {
    deleteVoiceBtn.addEventListener("click", () => {
      stopAudioRecording();
      recordedAudioBlob = null;
      voiceAudioPlayer.pause();
      voiceAudioPlayer.src = "";
      voicePreview.classList.add("hidden");
      recordVoiceBtn.classList.remove("hidden");
      stopVoiceBtn.classList.add("hidden");
      voiceTimer.classList.add("hidden");
      if (recordBtnText) {
        recordBtnText.textContent = "Rekam Ulang Suara";
      }
    });
  }

  // ── Guestbook form submission & Start Camera ──────────────────────
  if (guestForm) {
    guestForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = (guestNameInput.value || "").trim();
      const message = (guestMessageInput ? guestMessageInput.value : "").trim();

      if (!name) {
        if (guestFormError) {
          guestFormError.textContent = "Mohon masukkan nama Anda terlebih dahulu.";
          guestFormError.classList.remove("hidden");
        }
        guestNameInput.focus();
        return;
      }

      if (guestFormError) {
        guestFormError.classList.add("hidden");
      }

      const originalBtnHtml = startBtn.innerHTML;
      startBtn.disabled = true;
      startBtn.innerHTML = '<span>Menyimpan ucapan...</span>';

      try {
        const fd = new FormData();
        fd.append("name", name);
        fd.append("message", message);
        if (recordedAudioBlob) {
          const ext = (recordedAudioBlob.type && recordedAudioBlob.type.includes("mp4")) ? "mp4" : "webm";
          fd.append("voice_audio", recordedAudioBlob, `voice_${Date.now()}.${ext}`);
        }

        const res = await fetch("/register-guest", {
          method: "POST",
          body: fd
        });
        const data = await res.json();

        if (data.success) {
          config.guestName = data.guest_name;
          config.guestMessage = data.guest_message;
          config.voiceFile = data.voice_file || config.voiceFile;
          config.remaining = data.remaining;
          config.maxPhotos = data.max_photos;
          serverRemaining = data.remaining;
          serverFinished = Boolean(data.finished);
          pendingCount = await PhotoQueueStore.count();
          updateCounter(effectiveRemaining(), data.max_photos);

          if (guestNameDisplay) {
            guestNameDisplay.textContent = data.guest_name;
          }

          const adminLinkBtn = document.getElementById("admin-link-btn");
          if (adminLinkBtn) {
            adminLinkBtn.classList.remove("hidden");
          }

          if (data.finished) {
            introScreen.classList.add("hidden");
            if (guideScreen) guideScreen.classList.add("hidden");
            shootingScreen.classList.remove("hidden");
            showFinishedState(data.guest_name, data.voice_file);
            return;
          }

          // Transition to Step 2: Moment Inspiration Guide Screen
          introScreen.classList.add("hidden");
          if (guideScreen) {
            if (guideGuestName) {
              guideGuestName.textContent = data.guest_name;
            }
            guideScreen.classList.remove("hidden");
            guideScreen.scrollTop = 0;
            if (typeof startCarouselAutoPlay === "function") {
              startCarouselAutoPlay();
            }
          } else {
            // Fallback directly to camera if guide screen is not present
            startShootingScreen();
          }
        } else {
          if (guestFormError) {
            guestFormError.textContent = data.error || "Gagal menyimpan data tamu.";
            guestFormError.classList.remove("hidden");
          }
        }
      } catch (err) {
        if (guestFormError) {
          guestFormError.textContent = "Koneksi terputus. Silakan coba lagi.";
          guestFormError.classList.remove("hidden");
        }
      } finally {
        startBtn.disabled = false;
        startBtn.innerHTML = originalBtnHtml;
      }
    });
  }

  // ── Helper to start live shooting screen ──────────────────────────
  async function startShootingScreen() {
    if (introScreen) introScreen.classList.add("hidden");
    if (guideScreen) guideScreen.classList.add("hidden");
    shootingScreen.classList.remove("hidden");

    cameraLoading.classList.remove("hidden");
    usingLiveCamera = await tryStartLiveCamera(currentFacingMode);

    if (!usingLiveCamera) {
      cameraLoading.classList.add("hidden");
      placeholder.classList.remove("hidden");
    }

    if (effectiveRemaining() > 0) {
      shutterBtn.disabled = false;
    }
    await requestWakeLock();
    pendingCount = await PhotoQueueStore.count();
    renderQueueUI();
    if (pendingCount > 0) {
      processUploadQueue();
    }
  }

  // Resume any leftover queued uploads from an earlier session on load
  (async () => {
    pendingCount = await PhotoQueueStore.count();
    if (pendingCount > 0) {
      renderQueueUI();
      processUploadQueue();
    }
  })();

  // ── Guide Moments Horizontal Carousel ────────────────────────────
  const guideGallery = document.getElementById("guide-gallery");
  const guidePrevBtn = document.getElementById("guide-prev-btn");
  const guideNextBtn = document.getElementById("guide-next-btn");
  const guideDots = document.querySelectorAll(".guide-dot");
  const guideCounterPill = document.getElementById("guide-counter-pill");

  let carouselTimer = null;
  let carouselResumeTimer = null;
  let isUserInteracting = false;
  const AUTO_PLAY_INTERVAL = 3200; // 3.2 detik berganti pelan-pelan

  function startCarouselAutoPlay() {
    stopCarouselAutoPlay();
    if (!guideGallery || !guideScreen || guideScreen.classList.contains("hidden")) return;

    carouselTimer = setInterval(() => {
      if (isUserInteracting) return;
      const cards = guideGallery.querySelectorAll(".guide-card");
      if (!cards.length) return;
      const cardWidth = cards[0].offsetWidth + 12;
      const activeIndex = Math.round(guideGallery.scrollLeft / cardWidth);
      let nextIndex = activeIndex + 1;
      if (nextIndex >= cards.length) {
        nextIndex = 0; // kembali ke kartu pertama secara halus
      }
      scrollToIndex(nextIndex);
    }, AUTO_PLAY_INTERVAL);
  }

  function stopCarouselAutoPlay() {
    if (carouselTimer) {
      clearInterval(carouselTimer);
      carouselTimer = null;
    }
    if (carouselResumeTimer) {
      clearTimeout(carouselResumeTimer);
      carouselResumeTimer = null;
    }
  }

  function pauseAndResumeAutoPlay(delay = 4500) {
    stopCarouselAutoPlay();
    carouselResumeTimer = setTimeout(() => {
      startCarouselAutoPlay();
    }, delay);
  }

  if (guideGallery) {
    const cards = guideGallery.querySelectorAll(".guide-card");
    const totalCards = cards.length;

    function updateCarouselState() {
      if (!cards.length) return;
      const scrollLeft = guideGallery.scrollLeft;
      const cardWidth = cards[0].offsetWidth + 12;
      let activeIndex = Math.round(scrollLeft / cardWidth);
      activeIndex = Math.max(0, Math.min(activeIndex, totalCards - 1));

      guideDots.forEach((dot, idx) => {
        dot.classList.toggle("active", idx === activeIndex);
      });

      if (guidePrevBtn) guidePrevBtn.disabled = activeIndex <= 0;
      if (guideNextBtn) guideNextBtn.disabled = activeIndex >= totalCards - 1;

      if (guideCounterPill) {
        guideCounterPill.textContent = `Momen ${activeIndex + 1} dari ${totalCards}`;
      }
    }

    let ticking = false;
    guideGallery.addEventListener("scroll", () => {
      if (!ticking) {
        window.requestAnimationFrame(() => {
          updateCarouselState();
          ticking = false;
        });
        ticking = true;
      }
    }, { passive: true });

    function scrollToIndex(idx) {
      if (idx < 0 || idx >= totalCards) return;
      const card = cards[idx];
      if (card) {
        card.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
      }
    }

    // Pause on manual touch / mouse drag so it doesn't fight the user
    guideGallery.addEventListener("touchstart", () => {
      isUserInteracting = true;
      stopCarouselAutoPlay();
    }, { passive: true });

    guideGallery.addEventListener("touchend", () => {
      isUserInteracting = false;
      pauseAndResumeAutoPlay(3500);
    }, { passive: true });

    guideGallery.addEventListener("mouseenter", () => {
      isUserInteracting = true;
      stopCarouselAutoPlay();
    });

    guideGallery.addEventListener("mouseleave", () => {
      isUserInteracting = false;
      pauseAndResumeAutoPlay(3000);
    });

    if (guidePrevBtn) {
      guidePrevBtn.addEventListener("click", () => {
        const scrollLeft = guideGallery.scrollLeft;
        const cardWidth = cards[0].offsetWidth + 12;
        const activeIndex = Math.round(scrollLeft / cardWidth);
        scrollToIndex(activeIndex - 1);
        pauseAndResumeAutoPlay(4500);
      });
    }

    if (guideNextBtn) {
      guideNextBtn.addEventListener("click", () => {
        const scrollLeft = guideGallery.scrollLeft;
        const cardWidth = cards[0].offsetWidth + 12;
        const activeIndex = Math.round(scrollLeft / cardWidth);
        scrollToIndex(activeIndex + 1);
        pauseAndResumeAutoPlay(4500);
      });
    }

    guideDots.forEach((dot) => {
      dot.addEventListener("click", () => {
        const idx = parseInt(dot.getAttribute("data-index"), 10);
        if (!isNaN(idx)) {
          scrollToIndex(idx);
          pauseAndResumeAutoPlay(4500);
        }
      });
    });

    // Start auto-play if guide screen is already visible on initial load
    if (guideScreen && !guideScreen.classList.contains("hidden")) {
      startCarouselAutoPlay();
    }

    // Pause when tab is hidden, resume when tab is active
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        stopCarouselAutoPlay();
      } else if (guideScreen && !guideScreen.classList.contains("hidden")) {
        startCarouselAutoPlay();
      }
    });
  }

  // ── Launch Camera from Guide Screen ───────────────────────────────
  if (launchCameraBtn) {
    launchCameraBtn.addEventListener("click", () => {
      stopCarouselAutoPlay();
      startShootingScreen();
    });
  }

  // ── Back to Guestbook from Guide Screen ───────────────────────────
  if (backToGuestBtn) {
    backToGuestBtn.addEventListener("click", () => {
      stopCarouselAutoPlay();
      if (guideScreen) guideScreen.classList.add("hidden");
      if (introScreen) {
        introScreen.classList.remove("hidden");
        introScreen.scrollTop = 0;
      }
    });
  }

  // ── Edit Guest / Wishes button on Camera Screen ───────────────────
  if (editGuestBtn) {
    editGuestBtn.addEventListener("click", () => {
      stopLiveCamera();
      shootingScreen.classList.add("hidden");
      if (guideScreen) guideScreen.classList.add("hidden");
      if (introScreen) {
        introScreen.classList.remove("hidden");
        introScreen.scrollTop = 0;
      }
      if (guestNameInput) {
        guestNameInput.focus();
      }
    });
  }
});
