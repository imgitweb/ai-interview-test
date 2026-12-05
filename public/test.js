(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const LK = () => window.LivekitClient;

  // LiveKit Agents 1.x sends captions as text streams on this topic. The old
  // RoomEvent.TranscriptionReceived path is only used for very old clients, so the
  // previous page never got captions and the SDK logged
  // "ignoring incoming text stream due to no handler for topic lk.transcription".
  const TOPIC_TRANSCRIPTION = "lk.transcription";
  const ATTR_FINAL = "lk.transcription_final";
  const ATTR_SEGMENT = "lk.segment_id";
  const ATTR_AGENT_STATE = "lk.agent.state";

  const state = {
    room: null,
    micEnabled: true,
    camEnabled: false,
    interviewId: null,
    timer: null,
    remainingSec: 0,
    audioCtx: null,
    chimePlayed: false,
    hasAvatarVideo: false,
    hasAvatarAudio: false,
    agentState: "connecting",
    largeText: false,
    overlayCaptions: true,
    meters: [],
    segments: new Map(), // segmentId -> { who, text, final, el }
    order: [],
    subtitleTimer: null,
    lastUserVoiceAt: 0,
    userSpokeSinceReply: false,
    latencies: [],
  };

  // ---------- helpers ----------
  function getDeviceId() {
    let id = localStorage.getItem("test_device_id");
    if (!id || id.length < 16) {
      id = crypto.randomUUID ? crypto.randomUUID() : `device-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem("test_device_id", id);
    }
    return id;
  }

  function escapeHtml(str) {
    return String(str ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  }

  let toastTimer = null;
  function showError(msg) {
    const t = $("toast");
    clearTimeout(toastTimer);
    if (!msg) { t.classList.remove("visible"); return; }
    $("toastText").textContent = msg;
    t.classList.add("visible");
    toastTimer = setTimeout(() => t.classList.remove("visible"), 8000);
  }

  async function request(method, url, options = {}) {
    const headers = { "x-device-id": getDeviceId(), ...(options.headers || {}) };
    if (options.json !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(url, {
      method,
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok) throw new Error(data?.error?.message || data?.error?.code || `Request failed (${res.status})`);
    return data;
  }

  function audioCtx() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!state.audioCtx) state.audioCtx = new Ctx();
    if (state.audioCtx.state === "suspended") state.audioCtx.resume().catch(() => {});
    return state.audioCtx;
  }

  function playChime(type) {
    if (type === "avatar") { if (state.chimePlayed) return; state.chimePlayed = true; }
    const ctx = audioCtx();
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const notes = type === "self"
        ? [[523.25, 0, 0.14], [659.25, 0.1, 0.24]]
        : [[587.33, 0, 0.16], [880.0, 0.11, 0.34]];
      for (const [freq, start, dur] of notes) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + start);
        gain.gain.setValueAtTime(0.001, now + start);
        gain.gain.exponentialRampToValueAtTime(0.18, now + start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
        osc.connect(gain).connect(ctx.destination);
        osc.start(now + start);
        osc.stop(now + start + dur + 0.02);
      }
    } catch {}
  }

  /** Polls an analyser on a track; cb gets a 0..1 level. Cheap: one rAF loop per meter. */
  function meter(mediaStreamTrack, cb) {
    const ctx = audioCtx();
    if (!ctx || !mediaStreamTrack) return;
    try {
      const src = ctx.createMediaStreamSource(new MediaStream([mediaStreamTrack]));
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      const data = new Uint8Array(an.fftSize);
      const m = { stop: false };
      const tick = () => {
        if (m.stop) return;
        an.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
        cb(Math.min(1, Math.sqrt(sum / data.length) * 4));
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      state.meters.push(m);
    } catch {}
  }

  function stopMeters() { state.meters.forEach((m) => (m.stop = true)); state.meters = []; }

  const fmt = (sec) => {
    const s = Math.max(0, Math.floor(sec));
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  };

  function startTimer(seconds) {
    stopTimer();
    state.remainingSec = seconds || 600;
    const pill = $("timerPill");
    pill.textContent = `⏱ ${fmt(state.remainingSec)}`;
    pill.classList.remove("hidden", "rose");
    state.timer = setInterval(() => {
      state.remainingSec = Math.max(0, state.remainingSec - 1);
      pill.textContent = `⏱ ${fmt(state.remainingSec)}`;
      pill.classList.toggle("rose", state.remainingSec <= 60);
    }, 1000);
  }

  function stopTimer() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    $("timerPill").classList.add("hidden");
  }

  // ---------- agent state / status ----------
  const STATE_LABEL = {
    connecting: "Connecting", initializing: "Joining", listening: "Listening",
    thinking: "Thinking", speaking: "Speaking", idle: "Ready",
  };

  function setAgentState(s) {
    const prev = state.agentState;
    state.agentState = s || "listening";
    $("stateDot").className = `state-dot ${state.agentState}`;
    $("stateLabel").textContent = STATE_LABEL[state.agentState] || state.agentState;
    $("stage").classList.toggle("speaking", state.agentState === "speaking");
    const badge = $("captionBadge");
    badge.className = `pill ${state.agentState === "speaking" ? "green" : state.agentState === "listening" ? "blue" : state.agentState === "thinking" ? "amber" : ""}`;
    badge.innerHTML = `<span class="dot"></span>${state.agentState === "speaking" ? "Aria speaking" : state.agentState === "listening" ? "Your turn" : STATE_LABEL[state.agentState] || "Waiting"}`;

    // Response latency: from the last moment we heard the student to Aria starting to speak.
    if (s === "speaking" && prev !== "speaking" && state.userSpokeSinceReply && state.lastUserVoiceAt) {
      const ms = Date.now() - state.lastUserVoiceAt;
      if (ms > 0 && ms < 15000) {
        state.latencies.push(ms);
        const avg = state.latencies.reduce((a, b) => a + b, 0) / state.latencies.length;
        $("latencyVal").textContent = `${(ms / 1000).toFixed(1)}s · avg ${(avg / 1000).toFixed(1)}s`;
        $("latencyPill").classList.remove("hidden");
      }
      state.userSpokeSinceReply = false;
    }
    updateMediaStatus();
  }

  function updateMediaStatus() {
    const parts = [
      `Mic ${state.micEnabled ? "on" : "muted"}`,
      state.hasAvatarVideo ? "Avatar video ✓" : state.hasAvatarAudio ? "Voice mode ✓" : "Avatar connecting…",
      `Audio ${state.hasAvatarAudio ? "✓" : "…"}`,
    ];
    $("mediaStatus").textContent = parts.join(" · ");
    const btn = $("btnMic");
    btn.classList.toggle("off", !state.micEnabled);
    btn.setAttribute("aria-pressed", String(state.micEnabled));
  }

  function readAgentState(room) {
    for (const p of room.remoteParticipants.values()) {
      const s = p.attributes?.[ATTR_AGENT_STATE];
      if (s) { setAgentState(s); return; }
    }
  }

  // ---------- captions ----------
  function resetCaptions() {
    state.segments.clear();
    state.order = [];
    $("transcript").innerHTML = `<div class="empty" id="transcriptEmpty">Captions will appear here as Aria and you speak.</div>`;
    $("subtitle").innerHTML = "";
    $("subtitle").classList.add("faded");
  }

  function upsertSegment(id, who, text, final) {
    const box = $("transcript");
    const empty = $("transcriptEmpty");
    if (empty) empty.remove();
    let seg = state.segments.get(id);
    if (!seg) {
      const el = document.createElement("div");
      el.className = `msg ${who}`;
      el.innerHTML = `<span class="meta">${who === "agent" ? "Aria" : "You"}</span><span class="body"></span>`;
      seg = { who, text: "", final: false, el };
      state.segments.set(id, seg);
      state.order.push(id);
      box.appendChild(el);
    }
    seg.text = text;
    seg.final = final;
    seg.el.classList.toggle("interim", !final);
    seg.el.querySelector(".body").textContent = text;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    if (nearBottom) box.scrollTop = box.scrollHeight;
    if (who === "user" && text.trim()) state.userSpokeSinceReply = true;
    renderSubtitle(seg);
  }

  function renderSubtitle(seg) {
    if (!state.overlayCaptions || !seg.text.trim()) return;
    const sub = $("subtitle");
    // Keep the overlay short: last ~22 words so it never covers the face.
    const words = seg.text.trim().split(/\s+/);
    const shown = (words.length > 22 ? "… " : "") + words.slice(-22).join(" ");
    const whoCls = seg.who === "agent" ? "who" : "who you";
    sub.innerHTML = `<span class="line"><span class="${whoCls}">${seg.who === "agent" ? "Aria" : "You"}</span><span class="${seg.final ? "" : "interim"}">${escapeHtml(shown)}</span></span>`;
    sub.classList.remove("faded");
    clearTimeout(state.subtitleTimer);
    if (seg.final) state.subtitleTimer = setTimeout(() => sub.classList.add("faded"), 3500);
  }

  function registerCaptionHandler(room) {
    if (typeof room.registerTextStreamHandler !== "function") {
      showError("This LiveKit client is too old for live captions. Hard-refresh the page.");
      return;
    }
    room.registerTextStreamHandler(TOPIC_TRANSCRIPTION, async (reader, participantInfo) => {
      try {
        const attrs = reader.info?.attributes || {};
        // User transcripts are published by the agent on our behalf: match on sender identity,
        // or on the transcribed track being one of our own tracks.
        const trackId = attrs["lk.transcribed_track_id"];
        const ownTrack = !!trackId && [...room.localParticipant.trackPublications.values()].some((p) => p.trackSid === trackId);
        const isUser = participantInfo?.identity === room.localParticipant.identity || ownTrack;
        const who = isUser ? "user" : "agent";
        const id = attrs[ATTR_SEGMENT] || reader.info?.id || `${who}-${Date.now()}`;
        const finalAttr = attrs[ATTR_FINAL] === "true";
        const existing = state.segments.get(id)?.text || "";

        if (isUser) {
          // Speech-to-text: every stream carries the full current text of the segment.
          const text = await reader.readAll();
          upsertSegment(id, who, text, finalAttr);
          return;
        }

        if (finalAttr) {
          // Agent final stream: full text (non-delta mode) or the last remaining delta.
          const text = await reader.readAll();
          const full = !existing || text.startsWith(existing) ? text || existing : existing + text;
          upsertSegment(id, who, full, true);
          return;
        }

        // Agent delta stream: words arrive in sync with the avatar's audio.
        let acc = existing;
        for await (const chunk of reader) {
          acc += chunk;
          upsertSegment(id, who, acc, false);
        }
        upsertSegment(id, who, acc, true);
      } catch (err) {
        console.warn("caption stream error", err);
      }
    });
  }

  // ---------- media ----------
  function clearStageMedia() {
    $("stage").querySelectorAll("video.avatar-video").forEach((el) => el.remove());
    $("audioContainer").innerHTML = "";
    $("selfPip").querySelectorAll("video").forEach((el) => el.remove());
    $("pipPlaceholder").style.display = "block";
    $("stagePlaceholder").style.display = "grid";
    $("placeholderText").textContent = "Connecting to Aria…";
  }

  function setEq(level) {
    const bars = $("eq").children;
    for (let i = 0; i < bars.length; i++) {
      const jitter = 0.6 + 0.4 * Math.abs(Math.sin(Date.now() / 90 + i * 1.7));
      bars[i].style.height = `${Math.max(3, Math.round(level * 12 * jitter))}px`;
    }
  }

  function attachTrack(track) {
    const Track = LK().Track;
    if (track.kind === Track.Kind.Video) {
      state.hasAvatarVideo = true;
      $("stagePlaceholder").style.display = "none";
      $("stage").querySelectorAll("video.avatar-video").forEach((el) => el.remove());
      const v = track.attach();
      v.className = "avatar-video";
      v.autoplay = true;
      v.playsInline = true;
      $("stage").prepend(v);
    } else if (track.kind === Track.Kind.Audio) {
      state.hasAvatarAudio = true;
      if (!state.hasAvatarVideo) $("placeholderText").textContent = "Aria is live (voice)";
      const a = track.attach();
      a.autoplay = true;
      const sink = $("speakerSelect").value;
      if (sink && typeof a.setSinkId === "function") a.setSinkId(sink).catch(() => {});
      $("audioContainer").appendChild(a);
      a.play().catch(() => $("btnEnableAudio").classList.remove("hidden"));
      meter(track.mediaStreamTrack, setEq);
    }
    updateMediaStatus();
  }

  function attachMicMeter(room) {
    const pub = room.localParticipant.getTrackPublication(LK().Track.Source.Microphone);
    const t = pub?.track?.mediaStreamTrack;
    if (!t) return;
    const ring = $("micRing");
    meter(t, (level) => {
      const on = state.micEnabled && level > 0.06;
      ring.style.opacity = on ? String(Math.min(1, level * 2)) : "0";
      ring.style.transform = `scale(${1 + (on ? level * 0.25 : 0)})`;
      if (on && level > 0.1) state.lastUserVoiceAt = Date.now();
    });
  }

  async function populateSpeakers() {
    const sel = $("speakerSelect");
    const wrap = $("speakerWrap");
    const sep = $("speakerSep");
    const hide = () => { sel.classList.add("hidden"); wrap?.classList.add("hidden"); sep?.classList.add("hidden"); };
    if (!navigator.mediaDevices?.enumerateDevices) { hide(); return; }
    try {
      const outputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audiooutput");
      sel.innerHTML = "";
      if (!outputs.length || typeof HTMLMediaElement.prototype.setSinkId !== "function") { hide(); return; }
      sel.classList.remove("hidden");
      wrap?.classList.remove("hidden");
      sep?.classList.remove("hidden");
      for (const d of outputs) {
        const o = document.createElement("option");
        o.value = d.deviceId;
        o.textContent = d.label || `Speaker ${d.deviceId.slice(0, 6)}`;
        sel.appendChild(o);
      }
    } catch { hide(); }
  }

  function setLiveMode(live) {
    $("setupView").classList.toggle("hidden", live);
    $("liveView").classList.toggle("hidden", !live);
    $("btnTogglePast").classList.toggle("hidden", live);
    if (live) $("pastView").classList.add("hidden");
  }

  async function connectToRoom(serverUrl, token, maxDurationSec) {
    const lk = LK();
    if (!lk) throw new Error("LiveKit client failed to load. Please refresh.");
    if (state.room) { await state.room.disconnect(); state.room = null; }

    clearStageMedia();
    resetCaptions();
    stopMeters();
    Object.assign(state, { chimePlayed: false, hasAvatarVideo: false, hasAvatarAudio: false, latencies: [], userSpokeSinceReply: false, lastUserVoiceAt: 0 });
    $("latencyPill").classList.add("hidden");
    $("btnEnableAudio").classList.add("hidden");
    setAgentState("connecting");
    setLiveMode(true);

    const room = new lk.Room({ adaptiveStream: true, dynacast: true });
    state.room = room;
    registerCaptionHandler(room); // must be registered before connect so the greeting isn't missed

    room
      .on(lk.RoomEvent.AudioPlaybackStatusChanged, () => $("btnEnableAudio").classList.toggle("hidden", room.canPlaybackAudio))
      .on(lk.RoomEvent.TrackSubscribed, (track) => { attachTrack(track); playChime("avatar"); })
      .on(lk.RoomEvent.TrackUnsubscribed, (track) => track.detach().forEach((el) => el.remove()))
      .on(lk.RoomEvent.ParticipantAttributesChanged, (changed, p) => {
        if (p && !p.isLocal && changed[ATTR_AGENT_STATE]) setAgentState(changed[ATTR_AGENT_STATE]);
      })
      .on(lk.RoomEvent.ParticipantConnected, () => readAgentState(room))
      .on(lk.RoomEvent.Reconnecting, () => showError("Connection dropped, reconnecting…"))
      .on(lk.RoomEvent.Reconnected, () => showError(null))
      .on(lk.RoomEvent.Disconnected, onDisconnected);

    $("placeholderText").textContent = "Joining the studio…";
    await room.connect(serverUrl, token);
    await room.startAudio().catch(() => {});
    if (!room.canPlaybackAudio) $("btnEnableAudio").classList.remove("hidden");
    playChime("self");
    $("placeholderText").textContent = "Waiting for Aria to join…";

    for (const p of room.remoteParticipants.values()) {
      for (const pub of p.trackPublications.values()) {
        if (pub.isSubscribed && pub.track) { attachTrack(pub.track); playChime("avatar"); }
      }
    }
    readAgentState(room);

    try {
      await room.localParticipant.setMicrophoneEnabled(true, { echoCancellation: true, noiseSuppression: true, autoGainControl: true });
      state.micEnabled = true;
      attachMicMeter(room);
    } catch (err) {
      state.micEnabled = false;
      showError(`Microphone access failed: ${err.message}`);
    }
    state.camEnabled = false;
    $("btnCam").classList.add("off");
    $("btnCam").setAttribute("aria-pressed", "false");
    await populateSpeakers();
    updateMediaStatus();
    startTimer(maxDurationSec);
  }

  function onDisconnected() {
    stopTimer();
    stopMeters();
    clearStageMedia();
    setLiveMode(false);
    state.room = null;
    $("headerSubtitle").textContent = "AI Interview Practice";
    resetStartButton();
    $("pastView").classList.remove("hidden");
    loadHistory();
    if (state.interviewId) loadReport(state.interviewId);
  }

  function resetStartButton() {
    const btn = $("btnStart");
    btn.disabled = false;
    btn.textContent = "Start interview";
    $("startSteps").innerHTML = "";
  }

  function step(text) {
    $("btnStart").innerHTML = `<span class="spinner"></span> ${escapeHtml(text)}`;
  }

  async function startNewInterview() {
    audioCtx(); // unlock audio inside the click gesture
    showError(null);
    const role = $("roleInput").value.trim();
    const level = $("levelSelect").value;
    const language = $("langSelect").value;
    const cvFile = $("cvInput").files[0];
    if (role.length < 2) return showError("Please enter a target role.");
    if (!$("consentCheck").checked) return showError("Please accept the recording notice.");

    $("btnStart").disabled = true;
    try {
      step("Creating interview…");
      const created = await request("POST", "/api/interviews", { json: { role, level, language } });
      state.interviewId = created.interviewId;
      $("headerSubtitle").textContent = `${role} · ${level} · ${language}`;

      // CV upload and consent are independent: run them together to shave startup time.
      step(cvFile ? "Uploading CV…" : "Preparing studio…");
      const tasks = [request("POST", `/api/interviews/${state.interviewId}/consent`, { json: { accepted: true, noticeVersion: "1.0" } })];
      if (cvFile) {
        const fd = new FormData();
        fd.append("file", cvFile);
        tasks.unshift(request("POST", `/api/interviews/${state.interviewId}/cv`, { body: fd }));
      }
      await Promise.all(tasks);

      step("Joining…");
      const join = await request("POST", `/api/interviews/${state.interviewId}/join`);
      loadQuota();
      await connectToRoom(join.serverUrl, join.token, join.maxDurationSec);
    } catch (err) {
      showError(err.message);
      resetStartButton();
    }
  }

  async function joinExistingInterview(item) {
    audioCtx();
    showError(null);
    try {
      state.interviewId = item.id;
      $("headerSubtitle").textContent = `${item.role} · ${item.level} · ${item.language}`;
      if (item.status === "draft") {
        await request("POST", `/api/interviews/${item.id}/consent`, { json: { accepted: true, noticeVersion: "1.0" } });
      }
      const join = await request("POST", `/api/interviews/${item.id}/join`);
      await connectToRoom(join.serverUrl, join.token, join.maxDurationSec);
    } catch (err) {
      showError(err.message);
    }
  }

  // ---------- history / report ----------
  async function loadQuota() {
    try {
      const q = (await request("GET", "/api/me")).quota || {};
      $("quotaPill").textContent = q.limit === 0 || q.limit == null ? `Sessions: ${q.used ?? 0}` : `Sessions: ${q.used ?? 0}/${q.limit}`;
    } catch {
      $("quotaPill").textContent = "Sessions: —";
    }
  }

  const STATUS_CLS = { completed: "green", live: "blue", starting: "blue", ready: "blue", failed: "rose", cancelled: "rose", processing: "amber" };

  async function loadHistory() {
    const list = $("historyList");
    try {
      const data = await request("GET", "/api/interviews");
      if (!data.items?.length) { list.innerHTML = "No interviews yet. Start one above."; return; }
      list.innerHTML = "";
      for (const item of data.items) {
        const div = document.createElement("div");
        div.className = "history-item";
        div.dataset.id = item.id;
        const when = item.createdAt ? new Date(item.createdAt).toLocaleString() : "";
        div.innerHTML = `
          <div><strong>${escapeHtml(item.role)}</strong><br><small>${escapeHtml(item.level)} · ${escapeHtml(item.language)}${when ? ` · ${escapeHtml(when)}` : ""}</small></div>
          <div class="row"></div>`;
        const right = div.querySelector(".row");
        if (item.overallScore != null) right.insertAdjacentHTML("beforeend", `<span class="pill green">${escapeHtml(item.overallScore)}/10</span>`);
        right.insertAdjacentHTML("beforeend", `<span class="pill ${STATUS_CLS[item.status] || ""}">${escapeHtml(item.status)}</span>`);
        if (["draft", "ready", "starting", "live"].includes(item.status)) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "btn primary sm";
          b.textContent = "Join";
          b.addEventListener("click", (e) => { e.stopPropagation(); joinExistingInterview(item); });
          right.appendChild(b);
        }
        div.addEventListener("click", () => loadReport(item.id));
        list.appendChild(div);
      }
    } catch (err) {
      list.textContent = err.message;
    }
  }

  const scoreBox = (val, lbl) => {
    const n = Number(val);
    const pct = Number.isFinite(n) ? Math.max(0, Math.min(100, n * 10)) : 0;
    return `<div class="score"><div class="val">${val ?? "—"}<small>/10</small></div><div class="lbl">${lbl}</div><div class="bar"><i style="width:${pct}%"></i></div></div>`;
  };

  let reportPoll = null;
  async function loadReport(id) {
    clearTimeout(reportPoll);
    const box = $("reportBox"), body = $("reportBody"), rec = $("btnWatchRecording");
    document.querySelectorAll(".history-item").forEach((el) => el.classList.toggle("active", el.dataset.id === id));
    box.classList.remove("hidden");
    rec.classList.add("hidden");
    if (!body.innerHTML) body.innerHTML = `<div class="muted"><span class="spinner"></span> Loading report…</div>`;
    try {
      const iv = await request("GET", `/api/interviews/${id}`);
      $("reportTitle").textContent = `${iv.role} · ${iv.level}`;
      if (iv.recordingStatus === "EGRESS_COMPLETE") {
        rec.classList.remove("hidden");
        rec.onclick = async () => {
          try { window.open((await request("GET", `/api/interviews/${id}/recording-url`)).url, "_blank"); }
          catch (err) { showError(err.message); }
        };
      }
      if (!iv.feedbackReady || !iv.report) {
        body.innerHTML = `<div class="muted"><span class="spinner"></span> Status: <strong>${escapeHtml(iv.status)}</strong>. Your feedback is being prepared, this refreshes automatically.</div>`;
        if (!["failed", "cancelled"].includes(iv.status)) reportPoll = setTimeout(() => loadReport(id), 5000);
        return;
      }
      const r = iv.report, s = r.scores || {};
      let html = `<div class="score-grid">${scoreBox(r.overallScore, "Overall")}${scoreBox(s.communication, "Communication")}${scoreBox(s.technicalDepth, "Technical")}${scoreBox(s.confidence, "Confidence")}</div>`;
      if (r.summary) html += `<p style="font-size:14px">${escapeHtml(r.summary)}</p>`;
      if (r.strengths?.length) html += `<h4>Strengths</h4><ul>${r.strengths.map((x) => `<li>${escapeHtml(x)}</li>`).join("")}</ul>`;
      if (r.gaps?.length) html += `<h4>Areas to improve</h4><ul>${r.gaps.map((x) => `<li>${escapeHtml(x)}</li>`).join("")}</ul>`;
      if (r.modelAnswers?.length) {
        html += `<h4>Suggested answers</h4>`;
        for (const ma of r.modelAnswers) html += `<div class="qa"><strong>Q: ${escapeHtml(ma.question)}</strong><div style="margin-top:4px">${escapeHtml(ma.betterAnswer)}</div></div>`;
      }
      body.innerHTML = html;
    } catch (err) {
      body.innerHTML = `<div style="color:var(--rose); font-size:13px">${escapeHtml(err.message)}</div>`;
    }
  }

  // ---------- controls ----------
  async function toggleMic() {
    if (!state.room) return;
    state.micEnabled = !state.micEnabled;
    await state.room.localParticipant.setMicrophoneEnabled(state.micEnabled).catch((e) => showError(e.message));
    updateMediaStatus();
  }

  async function toggleCam() {
    const room = state.room;
    if (!room) return;
    state.camEnabled = !state.camEnabled;
    try {
      await room.localParticipant.setCameraEnabled(state.camEnabled);
    } catch (e) {
      state.camEnabled = false;
      showError(`Camera failed: ${e.message}`);
    }
    $("btnCam").classList.toggle("off", !state.camEnabled);
    $("btnCam").setAttribute("aria-pressed", String(state.camEnabled));
    const pip = $("selfPip");
    pip.querySelectorAll("video").forEach((el) => el.remove());
    const pub = room.localParticipant.getTrackPublication(LK().Track.Source.Camera);
    if (state.camEnabled && pub?.track) {
      const v = pub.track.attach();
      v.autoplay = true; v.muted = true; v.playsInline = true;
      $("pipPlaceholder").style.display = "none";
      pip.prepend(v);
    } else {
      $("pipPlaceholder").style.display = "block";
    }
  }

  function toggleCaptions() {
    state.overlayCaptions = !state.overlayCaptions;
    $("btnCaptions").classList.toggle("on", state.overlayCaptions);
    $("btnCaptions").setAttribute("aria-pressed", String(state.overlayCaptions));
    if (!state.overlayCaptions) $("subtitle").classList.add("faded");
  }

  $("btnStart").addEventListener("click", startNewInterview);
  $("btnRefresh").addEventListener("click", loadHistory);
  $("btnTogglePast").addEventListener("click", () => {
    const hidden = $("pastView").classList.toggle("hidden");
    if (!hidden) loadHistory();
  });
  $("cvInput").addEventListener("change", () => {
    const f = $("cvInput").files[0];
    $("cvLabel").innerHTML = f ? `<strong>${escapeHtml(f.name)}</strong> · ${(f.size / 1024).toFixed(0)} KB (click to change)` : `<strong>Add your CV</strong> (optional PDF) so the questions match your experience`;
  });
  $("btnMic").addEventListener("click", toggleMic);
  $("btnCam").addEventListener("click", toggleCam);
  $("btnCaptions").addEventListener("click", toggleCaptions);
  $("btnTextSize").addEventListener("click", () => {
    state.largeText = !state.largeText;
    $("subtitle").classList.toggle("large", state.largeText);
    $("btnTextSize").classList.toggle("on", state.largeText);
    $("btnTextSize").setAttribute("aria-pressed", String(state.largeText));
  });
  $("btnEnableAudio").addEventListener("click", async () => {
    if (!state.room) return;
    await state.room.startAudio().catch(() => {});
    document.querySelectorAll("#audioContainer audio").forEach((el) => el.play().catch(() => {}));
    $("btnEnableAudio").classList.add("hidden");
  });
  $("speakerSelect").addEventListener("change", () => {
    const id = $("speakerSelect").value;
    document.querySelectorAll("#audioContainer audio").forEach((el) => el.setSinkId?.(id).catch(() => {}));
  });
  $("btnCopy").addEventListener("click", async () => {
    const text = state.order.map((id) => state.segments.get(id)).filter((s) => s?.text.trim()).map((s) => `${s.who === "agent" ? "Aria" : "You"}: ${s.text.trim()}`).join("\n");
    try { await navigator.clipboard.writeText(text); $("btnCopy").textContent = "Copied ✓"; setTimeout(() => ($("btnCopy").textContent = "Copy"), 1500); }
    catch { showError("Could not copy the transcript."); }
  });
  $("btnEnd").addEventListener("click", async () => {
    $("btnEnd").disabled = true;
    try { if (state.room) await state.room.disconnect(); } finally { $("btnEnd").disabled = false; }
  });
  $("toastClose").addEventListener("click", () => showError(null));

  document.addEventListener("keydown", (e) => {
    if (!state.room || e.target.matches("input, select, textarea") || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === "m") toggleMic();
    else if (k === "c") toggleCaptions();
    else if (k === "v") toggleCam();
  });

  loadQuota();
})();
