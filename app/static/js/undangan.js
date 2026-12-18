document.addEventListener("DOMContentLoaded", () => {
  const cfg = window.UNDANGAN_CONFIG || {
    guestName: "Tamu Undangan",
    likes: 54,
    audioUrl: "",
    cameraBaseUrl: "/"
  };

  let guestName = cfg.guestName || "Tamu Undangan";
  let isOpened = false;
  let isPlaying = false;
  let isDarkMode = document.documentElement.classList.contains("dark");
  let likesCount = Number(cfg.likes || 54);
  let hasLiked = false;
  try {
    hasLiked = localStorage.getItem("wedding_liked_fatkhur_syifa") === "true";
  } catch (_) { }

  // Elements
  const coverSection = document.getElementById("cover-section");
  const mainContent = document.getElementById("invitation-main");
  const openBtn = document.getElementById("open-invitation-btn");
  const themeToggleBtn = document.getElementById("theme-toggle-btn");
  const themeLabel = document.getElementById("theme-label");
  const sunIcon = document.getElementById("theme-icon-sun");
  const moonIcon = document.getElementById("theme-icon-moon");

  // Guest name displays & editors
  const guestDisplays = document.querySelectorAll(".js-guest-name");
  const cameraLinks = document.querySelectorAll(".js-camera-link");

  function syncGuestName(newName) {
    guestName = (newName || "").trim() || "Tamu Undangan";
    guestDisplays.forEach(el => { el.textContent = guestName; });
    const camHref = `${cfg.cameraBaseUrl}?to=${encodeURIComponent(guestName)}`;
    cameraLinks.forEach(a => { a.setAttribute("href", camHref); });

    try {
      const nextUrl = `${window.location.pathname}?to=${encodeURIComponent(guestName)}`;
      window.history.replaceState({ path: nextUrl }, "", nextUrl);
    } catch (_) { }

    const wishNameInput = document.getElementById("wish-name");
    if (wishNameInput && !wishNameInput.dataset.userEdited) {
      wishNameInput.value = guestName === "Tamu Undangan" ? "" : guestName;
    }
  }

  document.querySelectorAll(".js-guest-editor").forEach(box => {
    const viewRow = box.querySelector(".js-guest-view");
    const editForm = box.querySelector(".js-guest-form");
    const editBtn = box.querySelector(".js-guest-edit-btn");
    const input = box.querySelector(".js-guest-input");

    if (editBtn && viewRow && editForm && input) {
      editBtn.addEventListener("click", () => {
        input.value = guestName;
        viewRow.classList.add("hidden");
        editForm.classList.remove("hidden");
        input.focus();
      });

      editForm.addEventListener("submit", (e) => {
        e.preventDefault();
        if (input.value.trim()) {
          syncGuestName(input.value.trim());
        }
        editForm.classList.add("hidden");
        viewRow.classList.remove("hidden");
      });
    }
  });
  syncGuestName(guestName);

  // ── Theme toggle (Day Floral / Midnight Velvet) ──────────────────
  function renderThemeUI() {
    document.documentElement.classList.toggle("dark", isDarkMode);
    if (themeLabel) {
      themeLabel.textContent = isDarkMode ? "Mode Terang" : "Mode Gelap";
    }
    if (sunIcon) sunIcon.classList.toggle("hidden", !isDarkMode);
    if (moonIcon) moonIcon.classList.toggle("hidden", isDarkMode);
    if (themeToggleBtn) {
      themeToggleBtn.title = isDarkMode
        ? "Beralih ke Mode Terang (Day Floral)"
        : "Beralih ke Mode Gelap (Midnight Velvet)";
    }
  }
  renderThemeUI();

  if (themeToggleBtn) {
    themeToggleBtn.addEventListener("click", () => {
      isDarkMode = !isDarkMode;
      try {
        localStorage.setItem("wedding_theme", isDarkMode ? "dark" : "light");
      } catch (_) { }
      renderThemeUI();
    });
  }

  // ── Lightweight Canvas Confetti ──────────────────────────────────
  const confettiCanvas = document.getElementById("confetti-canvas");
  let particles = [];
  let confettiAnimId = null;

  function fireConfetti(count = 90, originY = 0.6) {
    if (!confettiCanvas) return;
    const ctx = confettiCanvas.getContext("2d");
    confettiCanvas.width = window.innerWidth;
    confettiCanvas.height = window.innerHeight;
    const colors = ["#9bc4ae", "#f7afc5", "#294738", "#c5ded0", "#ffffff"];

    for (let i = 0; i < count; i++) {
      const angle = (Math.random() * Math.PI) - Math.PI / 2;
      const speed = 4 + Math.random() * 9;
      particles.push({
        x: confettiCanvas.width * (0.3 + Math.random() * 0.4),
        y: confettiCanvas.height * originY,
        vx: Math.sin(angle) * speed + (Math.random() - 0.5) * 6,
        vy: -Math.cos(angle) * speed - Math.random() * 4,
        size: 5 + Math.random() * 6,
        color: colors[Math.floor(Math.random() * colors.length)],
        rot: Math.random() * Math.PI * 2,
        vRot: (Math.random() - 0.5) * 0.25,
        alpha: 1
      });
    }

    if (!confettiAnimId) {
      const tick = () => {
        ctx.clearRect(0, 0, confettiCanvas.width, confettiCanvas.height);
        particles = particles.filter(p => p.alpha > 0.03 && p.y < confettiCanvas.height + 40);
        for (const p of particles) {
          p.x += p.vx;
          p.y += p.vy;
          p.vy += 0.24;
          p.vx *= 0.99;
          p.rot += p.vRot;
          p.alpha -= 0.008;
          ctx.save();
          ctx.globalAlpha = Math.max(0, p.alpha);
          ctx.translate(p.x, p.y);
          ctx.rotate(p.rot);
          ctx.fillStyle = p.color;
          ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size * 0.55);
          ctx.restore();
        }
        if (particles.length > 0) {
          confettiAnimId = requestAnimationFrame(tick);
        } else {
          ctx.clearRect(0, 0, confettiCanvas.width, confettiCanvas.height);
          confettiAnimId = null;
        }
      };
      confettiAnimId = requestAnimationFrame(tick);
    }
  }

  // Music Player Elements
  const musicBtn = document.getElementById("music-toggle-btn");
  const musicPill = document.getElementById("music-pill");
  const musicPingRing = document.getElementById("music-ping-ring");
  const musicIconWrap = document.getElementById("music-icon-wrap");
  const musicOnIcon = document.getElementById("music-icon-on");
  const musicOffIcon = document.getElementById("music-icon-off");
  let bgAudio = null;
  let fallbackInterval = null;
  let synthCtx = null;

  function playGentleChime() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!synthCtx) synthCtx = new Ctx();
      if (synthCtx.state === "suspended") synthCtx.resume();
      const notes = [261.63, 329.63, 392, 523.25, 440, 349.23, 293.66];
      const freq = notes[Math.floor(Math.random() * notes.length)];
      const osc = synthCtx.createOscillator();
      const gain = synthCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, synthCtx.currentTime);
      gain.gain.setValueAtTime(0.001, synthCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.07, synthCtx.currentTime + 0.3);
      gain.gain.exponentialRampToValueAtTime(0.0001, synthCtx.currentTime + 3.0);
      osc.connect(gain).connect(synthCtx.destination);
      osc.start();
      osc.stop(synthCtx.currentTime + 3.1);
    } catch (_) { }
  }

  function renderMusicUI() {
    if (musicPill) musicPill.classList.toggle("playing", isPlaying);
    if (musicPingRing) musicPingRing.classList.toggle("hidden", !isPlaying);
    if (musicIconWrap) musicIconWrap.classList.toggle("animate-spin-slow", isPlaying);
    if (musicOnIcon) musicOnIcon.classList.toggle("hidden", !isPlaying);
    if (musicOffIcon) musicOffIcon.classList.toggle("hidden", isPlaying);
  }

  function setMusicPlaying(play) {
    isPlaying = Boolean(play);
    if (!bgAudio && cfg.audioUrl) {
      bgAudio = new Audio(cfg.audioUrl);
      bgAudio.loop = true;
      bgAudio.volume = 0.55;
      bgAudio.preload = "auto";
    }
    if (isPlaying) {
      if (synthCtx && synthCtx.state === "suspended") {
        synthCtx.resume().catch(() => { });
      }
      if (bgAudio) {
        bgAudio.muted = false;
        const playPromise = bgAudio.play();
        if (playPromise && typeof playPromise.then === "function") {
          playPromise
            .then(() => {
              if (!isPlaying) {
                bgAudio.muted = true;
                bgAudio.pause();
              }
            })
            .catch(() => {
              if (isPlaying && !fallbackInterval) {
                fallbackInterval = setInterval(playGentleChime, 1800);
              }
            });
        }
      } else if (!fallbackInterval) {
        fallbackInterval = setInterval(playGentleChime, 1800);
      }
    } else {
      if (bgAudio) {
        bgAudio.muted = true;
        bgAudio.pause();
      }
      if (fallbackInterval) {
        clearInterval(fallbackInterval);
        fallbackInterval = null;
      }
      if (synthCtx && synthCtx.state === "running") {
        synthCtx.suspend().catch(() => { });
      }
    }
    renderMusicUI();
  }

  if (musicBtn) {
    musicBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      setMusicPlaying(!isPlaying);
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (!isOpened) return;
    if (document.hidden) {
      if (bgAudio) bgAudio.pause();
      if (fallbackInterval) {
        clearInterval(fallbackInterval);
        fallbackInterval = null;
      }
    } else if (isPlaying) {
      setMusicPlaying(true);
    }
  });

  // ── Scroll reveal animations ─────────────────────────────────────
  function initScrollReveal() {
    const revealEls = document.querySelectorAll(".reveal-section");
    if (!revealEls.length) return;
    if (typeof IntersectionObserver === "undefined") {
      revealEls.forEach(el => el.classList.add("is-visible"));
      return;
    }
    const revObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          revObserver.unobserve(entry.target);
        }
      });
    }, { threshold: 0.06 });
    revealEls.forEach(el => revObserver.observe(el));
  }

  // ── Open Invitation Flow ─────────────────────────────────────────
  if (openBtn) {
    openBtn.addEventListener("click", () => {
      if (isOpened) return;
      isOpened = true;
      if (coverSection) coverSection.classList.add("hidden");
      if (mainContent) mainContent.classList.remove("hidden");
      initScrollReveal();
      setMusicPlaying(true);
      fireConfetti(120, 0.5);
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }

  const openInsideBtn = document.getElementById("open-inside-btn");
  if (openInsideBtn) {
    openInsideBtn.addEventListener("click", () => {
      const target = document.getElementById("isi-undangan");
      if (target) target.scrollIntoView({ behavior: "smooth" });
    });
  }

  // ── Countdown to Kamis, 31 Desember 2026 09:00 WIB ───────────────
  const targetTime = new Date("2026-12-31T09:00:00+07:00").getTime();
  const cdDays = document.getElementById("cd-days");
  const cdHours = document.getElementById("cd-hours");
  const cdMins = document.getElementById("cd-mins");
  const cdSecs = document.getElementById("cd-secs");

  function updateCountdown() {
    const diff = Math.max(0, targetTime - Date.now());
    const days = Math.floor(diff / 86400000);
    const hours = Math.floor((diff / 3600000) % 24);
    const mins = Math.floor((diff / 60000) % 60);
    const secs = Math.floor((diff / 1000) % 60);
    if (cdDays) cdDays.textContent = String(days);
    if (cdHours) cdHours.textContent = String(hours).padStart(2, "0");
    if (cdMins) cdMins.textContent = String(mins).padStart(2, "0");
    if (cdSecs) cdSecs.textContent = String(secs).padStart(2, "0");
  }
  updateCountdown();
  setInterval(updateCountdown, 1000);

  // ── Kirim Doa & Restu (Like Button) ──────────────────────────────
  const likeBtn = document.getElementById("like-prayer-btn");
  const likeCountEl = document.getElementById("like-count");
  const floatingHeartsBox = document.getElementById("floating-hearts-box");

  function renderLikeBtn() {
    if (likeCountEl) likeCountEl.textContent = String(likesCount);
    if (likeBtn) likeBtn.classList.toggle("liked", hasLiked);
  }
  renderLikeBtn();

  if (likeBtn) {
    likeBtn.addEventListener("click", async () => {
      if (floatingHeartsBox) {
        const heart = document.createElement("div");
        heart.innerHTML = `<svg viewBox="0 0 40 40" width="28" height="28" fill="none"><path d="M20 34 C13 27, 3 20, 4 11 C5 4, 13 3, 18 8 C19 9, 21 9, 22 8 C27 3, 35 4, 36 11 C37 20, 27 27, 21 34 L20 34 Z" stroke="#f07f9f" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
        heart.style.position = "absolute";
        heart.style.bottom = "96px";
        heart.style.left = `${30 + Math.random() * 40}%`;
        heart.style.pointerEvents = "none";
        heart.style.zIndex = "30";
        heart.style.animation = "floatUp 2s ease-out forwards";
        floatingHeartsBox.appendChild(heart);
        setTimeout(() => heart.remove(), 2000);
      }

      if (!hasLiked) {
        hasLiked = true;
        likesCount += 1;
        renderLikeBtn();
        try { localStorage.setItem("wedding_liked_fatkhur_syifa", "true"); } catch (_) { }
        try {
          const res = await fetch("/undangan/like", { method: "POST" });
          const data = await res.json();
          if (res.ok && typeof data.likes === "number") {
            likesCount = data.likes;
            renderLikeBtn();
          }
        } catch (_) { }
      }
    });
  }

  // ── Copy Buttons (Alamat & No Rekening) ──────────────────────────
  async function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) { }
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (_) { }
    document.body.removeChild(ta);
    return ok;
  }

  const CHECK_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" class="icon-svg" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;

  document.querySelectorAll(".js-copy-btn").forEach(btn => {
    const defaultLabel = btn.getAttribute("data-default-label") || btn.textContent;
    const copiedLabel = btn.getAttribute("data-copied-label") || "Tersalin!";
    const iconWrap = btn.querySelector(".js-copy-icon");
    const defaultIconHtml = iconWrap ? iconWrap.innerHTML : "";
    let timer = null;
    btn.addEventListener("click", async () => {
      const text = btn.getAttribute("data-copy-text") || "";
      await copyText(text);
      const labelSpan = btn.querySelector(".js-copy-label");
      if (labelSpan) labelSpan.textContent = copiedLabel;
      if (iconWrap) iconWrap.innerHTML = CHECK_SVG;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (labelSpan) labelSpan.textContent = defaultLabel;
        if (iconWrap) iconWrap.innerHTML = defaultIconHtml;
      }, 2400);
    });
  });

  // ── RSVP & Buku Tamu Form ────────────────────────────────────────
  const wishForm = document.getElementById("wish-form");
  const wishNameInput = document.getElementById("wish-name");
  const wishAttendance = document.getElementById("wish-attendance");
  const wishPax = document.getElementById("wish-pax");
  const wishSession = document.getElementById("wish-session");
  const wishMessage = document.getElementById("wish-message");
  const wishSubmitBtn = document.getElementById("wish-submit-btn");
  const wishSubmitIcon = document.getElementById("wish-submit-icon");
  const wishSubmitSpinner = document.getElementById("wish-submit-spinner");
  const wishSubmitLabel = document.getElementById("wish-submit-label");
  const wishError = document.getElementById("wish-error");
  const wishErrorText = document.getElementById("wish-error-text");
  const wishSuccess = document.getElementById("wish-success");
  const wishesList = document.getElementById("wishes-list");
  const wishesCountEl = document.getElementById("wishes-count");

  if (wishNameInput) {
    wishNameInput.addEventListener("input", () => {
      wishNameInput.dataset.userEdited = "1";
    });
  }

  function escapeHtml(str) {
    return String(str || "").replace(/[&<>"']/g, c => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  function attendanceLabel(att) {
    if (att === "ragu") return "Belum Pasti";
    if (att === "tidak_hadir") return "Berhalangan";
    return "Hadir";
  }

  function buildWishHtml(w) {
    const initial = (w.name || "T").trim().charAt(0).toUpperCase();
    const attClass = w.attendance === "ragu" ? "ragu" : (w.attendance === "tidak_hadir" ? "tidak_hadir" : "");
    return `
      <div class="wish-bubble">
        <div class="wish-head">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="wish-avatar">${escapeHtml(initial)}</span>
            <strong style="font-size:13.5px;">${escapeHtml(w.name)}</strong>
          </div>
          <span class="wish-status-pill ${attClass}">${attendanceLabel(w.attendance)}</span>
        </div>
        <p style="font-size:13px;line-height:1.55;margin-top:8px;opacity:0.9;">“${escapeHtml(w.message)}”</p>
        <div style="display:flex;justify-content:space-between;font-size:11px;opacity:0.68;margin-top:8px;padding-top:6px;border-top:1px solid rgba(155,196,174,0.3);">
          <span>${escapeHtml(w.session)}</span>
          <span>${escapeHtml(w.time || "Baru saja")}</span>
        </div>
      </div>
    `;
  }

  if (wishForm) {
    wishForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = (wishNameInput?.value || "").trim();
      const message = (wishMessage?.value || "").trim();
      if (!name || !message) return;

      if (wishError) wishError.classList.add("hidden");
      if (wishSuccess) wishSuccess.classList.add("hidden");
      if (wishSubmitBtn) wishSubmitBtn.disabled = true;
      if (wishSubmitIcon) wishSubmitIcon.classList.add("hidden");
      if (wishSubmitSpinner) wishSubmitSpinner.classList.remove("hidden");
      if (wishSubmitLabel) wishSubmitLabel.textContent = "Mengirim...";

      try {
        const res = await fetch("/undangan/wishes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            attendance: wishAttendance?.value || "hadir",
            pax: wishPax?.value || "1",
            session: wishSession?.value || "Resepsi, Kamis 31 Des 2026",
            message
          })
        });
        const data = await res.json();
        if (res.ok && data.success && data.wish) {
          const emptyPlaceholder = document.getElementById("wishes-empty");
          if (emptyPlaceholder) emptyPlaceholder.remove();
          if (wishesList) {
            wishesList.insertAdjacentHTML("afterbegin", buildWishHtml(data.wish));
          }
          if (wishesCountEl) {
            const nextCount = (parseInt(wishesCountEl.textContent || "0", 10) || 0) + 1;
            wishesCountEl.textContent = String(nextCount);
          }
          if (wishMessage) wishMessage.value = "";
          if (wishSuccess) {
            wishSuccess.classList.remove("hidden");
            setTimeout(() => wishSuccess.classList.add("hidden"), 4000);
          }
          fireConfetti(70, 0.6);
        } else if (wishError) {
          if (wishErrorText) wishErrorText.textContent = data.error || "Gagal menyimpan ucapan.";
          wishError.classList.remove("hidden");
        }
      } catch (_) {
        if (wishError) {
          if (wishErrorText) wishErrorText.textContent = "Koneksi terputus. Silakan coba lagi.";
          wishError.classList.remove("hidden");
        }
      } finally {
        if (wishSubmitBtn) wishSubmitBtn.disabled = false;
        if (wishSubmitIcon) wishSubmitIcon.classList.remove("hidden");
        if (wishSubmitSpinner) wishSubmitSpinner.classList.add("hidden");
        if (wishSubmitLabel) wishSubmitLabel.textContent = "Kirim Konfirmasi & Doa";
      }
    });
  }

  // ── Share to WhatsApp & Back to Top ──────────────────────────────
  const shareWaBtn = document.getElementById("share-wa-btn");
  if (shareWaBtn) {
    shareWaBtn.addEventListener("click", () => {
      const greetingName = guestName && guestName !== "Tamu Undangan" ? `*${guestName}*` : "";
      const link = `${window.location.origin}/undangan?to=${encodeURIComponent(guestName || "Tamu Undangan")}`;
      const text = encodeURIComponent(
        `Assalamu'alaikum Wr. Wb.\n\nTanpa mengurangi rasa hormat, perkenankan kami mengundang Bapak/Ibu/Saudara/i ${greetingName} untuk menghadiri acara Resepsi Pernikahan kami:\n\n*Syifa Novita Ningrum, S.Pd. & Fatkhur Rohman, S.Kom.*\nKamis, 31 Desember 2026 (Resepsi: Pukul 09.00 WIB - Selesai)\nLokasi: Dusun Jl. Kliwonan I, Susukan, Grabag, Magelang\n\nDetail undangan dapat diakses melalui tautan:\n${link}\n\nMerupakan suatu kehormatan dan kebahagiaan bagi kami apabila Bapak/Ibu/Saudara/i berkenan hadir dan memberikan doa restu.\n\nWassalamu'alaikum Wr. Wb.`
      );
      window.open(`https://api.whatsapp.com/send?text=${text}`, "_blank");
    });
  }

  const backToTopBtn = document.getElementById("back-to-top-btn");
  if (backToTopBtn) {
    backToTopBtn.addEventListener("click", () => {
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }

  // ── Bottom Navigation & Celebrate Confetti ───────────────────────
  const navBtns = document.querySelectorAll(".js-nav-target");
  navBtns.forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-target");
      const target = id ? document.getElementById(id) : null;
      if (target) target.scrollIntoView({ behavior: "smooth" });
    });
  });

  if (typeof IntersectionObserver !== "undefined") {
    const sections = [...navBtns]
      .map(b => document.getElementById(b.getAttribute("data-target")))
      .filter(Boolean);
    const io = new IntersectionObserver((entries) => {
      const visible = entries.find(en => en.isIntersecting);
      if (visible && visible.target && visible.target.id) {
        navBtns.forEach(b => {
          b.classList.toggle("active", b.getAttribute("data-target") === visible.target.id);
        });
      }
    }, { rootMargin: "-35% 0px -45% 0px", threshold: 0 });
    sections.forEach(sec => io.observe(sec));
  }

  const celebrateBtn = document.getElementById("celebrate-btn");
  if (celebrateBtn) {
    celebrateBtn.addEventListener("click", () => fireConfetti(100, 0.8));
  }
});
