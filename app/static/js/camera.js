document.addEventListener("DOMContentLoaded", () => {
  const config = window.CAMERA_CONFIG || { maxPhotos: 24, cooldownSeconds: 3, secondsUntilReady: 0, remaining: 24 };

  const introScreen = document.getElementById("intro-screen");
  const startBtn = document.getElementById("start-btn");
  const shootingScreen = document.getElementById("shooting-screen");
  const liveVideo = document.getElementById("live-video");
  const placeholder = document.getElementById("viewfinder-placeholder");
  const cameraLoading = document.getElementById("camera-loading");
  const developingOverlay = document.getElementById("developing-overlay");
  const fileInput = document.getElementById("photo-input");
  const canvas = document.getElementById("capture-canvas");
  const shutterBtn = document.getElementById("shutter-btn");
  const counterEl = document.getElementById("frame-counter");
  const statusEl = document.getElementById("status-message");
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
  let cooldownTimer = null;
  let uploadInFlight = false;
  let cooldownActive = false;

  const CAPTURE_MAX_DIM = 1920;
  const CAPTURE_JPEG_QUALITY = 0.85;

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
    if (document.visibilityState === "visible" && usingLiveCamera) {
      await requestWakeLock();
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
    if (file.type === "image/jpeg" && file.size <= 1.2 * 1024 * 1024) {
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
    if (isBusy || uploadInFlight || cooldownActive || shutterBtn.disabled) return;
    if (usingLiveCamera) {
      isBusy = true;
      try {
        await fireShotEffects();
        const blob = await captureFromLiveVideo();
        if (blob) {
          uploadPhotoInBackground(blob, "capture.jpg");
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
      uploadPhotoInBackground(blob, filename);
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

  // ── Upload (runs concurrently with film-winding cooldown) ─────────
  function syncShutterState() {
    if (!uploadInFlight && !cooldownActive) {
      shutterBtn.disabled = false;
      shutterBtn.classList.remove("winding");
      statusEl.textContent = "";
    } else if (!cooldownActive && uploadInFlight) {
      shutterBtn.disabled = true;
      shutterBtn.classList.add("winding");
      statusEl.textContent = "Menyimpan foto...";
    }
  }

  function clearCooldownTimer() {
    if (cooldownTimer) {
      clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
    cooldownActive = false;
  }

  async function uploadPhotoInBackground(blob, filename) {
    uploadInFlight = true;
    shutterBtn.disabled = true;
    shutterBtn.classList.add("winding");

    // Start the film-winding animation immediately so upload latency is hidden
    startCooldown(config.cooldownSeconds);
    syncShutterState();

    const fd = new FormData();
    fd.append("photo", blob, filename);

    try {
      const res = await fetch("/capture", { method: "POST", body: fd });
      let data = {};
      try {
        data = await res.json();
      } catch (_) { }

      uploadInFlight = false;

      if (res.ok && data.success) {
        updateCounter(data.remaining, data.max_photos);
        if (data.finished) {
          clearCooldownTimer();
          showFinishedState();
          return;
        }
        if (data.remaining === 1) {
          showToast("Sisa 1 foto terakhir! ✨", 2500);
        } else {
          showToast("Foto tersimpan! 🎞️", 1000);
        }
        syncShutterState();
      } else if (res.status === 429 && typeof data.cooldown_remaining === "number") {
        startCooldown(data.cooldown_remaining);
      } else if (data.finished) {
        clearCooldownTimer();
        showFinishedState();
      } else {
        clearCooldownTimer();
        statusEl.textContent = data.error || (res.status === 413 ? "Ukuran foto terlalu besar." : "Gagal menyimpan foto. Silakan coba lagi.");
        shutterBtn.disabled = false;
        shutterBtn.classList.remove("winding");
      }
    } catch (err) {
      console.error("Upload error:", err);
      uploadInFlight = false;
      clearCooldownTimer();
      statusEl.textContent = "Koneksi terputus. Silakan tekan tombol jepret lagi.";
      shutterBtn.disabled = false;
      shutterBtn.classList.remove("winding");
    }
  }

  // ── Cooldown (winding film) ───────────────────────────────────────
  function startCooldown(seconds) {
    clearCooldownTimer();
    let remMs = Math.round(seconds * 1000);
    if (remMs <= 80) {
      cooldownActive = false;
      syncShutterState();
      return;
    }

    cooldownActive = true;
    shutterBtn.disabled = true;
    shutterBtn.classList.add("winding");
    statusEl.textContent = `Menggulung rol film... ${Math.ceil(remMs / 1000)}s`;

    const start = Date.now();
    const duration = remMs;

    cooldownTimer = setInterval(() => {
      const elapsed = Date.now() - start;
      const left = duration - elapsed;
      if (left <= 0) {
        clearCooldownTimer();
        syncShutterState();
      } else {
        statusEl.textContent = `Menggulung rol film... ${Math.ceil(left / 1000)}s`;
      }
    }, 100);
  }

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
          updateCounter(data.remaining, data.max_photos);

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

    await requestWakeLock();
    shutterBtn.disabled = false;

    if (config.secondsUntilReady > 0) {
      startCooldown(config.secondsUntilReady);
    }
  }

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
