/* WatchParty client: room signaling, screen sharing, voice and chat. */

const ROOM = (new URLSearchParams(location.search).get("room") || location.hash.slice(1) || "lobby")
  .toString()
  .slice(0, 64);

const video = document.getElementById("shared-screen");
const placeholder = document.getElementById("placeholder");
const modeIndicator = document.getElementById("mode-indicator");
const roomBadge = document.getElementById("room-badge");
const chatLog = document.getElementById("chat-log");
const chatForm = document.getElementById("chat-form");
const chatInput = document.getElementById("chat-input");
const peerCount = document.getElementById("peer-count");
const btnShare = document.getElementById("btn-share");
const btnBrowser = document.getElementById("btn-browser");
const btnMic = document.getElementById("btn-mic");
const btnStop = document.getElementById("btn-stop");
const btnCopy = document.getElementById("btn-copy-link");
const userChip = document.getElementById("user-chip");
const btnLogout = document.getElementById("btn-logout");

const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

let myId = null;
let screenStream = null;
let micStream = null;
let remoteStream = null;
const peers = new Map(); // peerId -> { pc, pending: [] }

roomBadge.textContent = ROOM;

/* ---------- account ---------- */

async function loadAccount() {
  try {
    const res = await fetch("/api/auth/me");
    if (!res.ok) {
      location.replace("/login.html");
      return false;
    }
    const data = await res.json();
    userChip.textContent = data.username;
    userChip.classList.remove("hidden");
    return true;
  } catch {
    location.replace("/login.html");
    return false;
  }
}

btnLogout.addEventListener("click", async () => {
  try {
    await fetch("/api/auth/logout", { method: "POST" });
  } finally {
    location.replace("/login.html");
  }
});

/* ---------- UI helpers ---------- */

function addMessage(text, className, sender) {
  const el = document.createElement("div");
  el.className = `msg ${className || ""}`.trim();
  el.textContent = sender ? `${sender}: ${text}` : text;
  chatLog.appendChild(el);
  chatLog.scrollTop = chatLog.scrollHeight;
}

function setMode(text) {
  if (!text) {
    modeIndicator.classList.add("hidden");
    modeIndicator.textContent = "";
    return;
  }
  modeIndicator.textContent = text;
  modeIndicator.classList.remove("hidden");
}

function setPlaceholder(show) {
  placeholder.classList.toggle("hidden", !show);
}

function updatePeerCount() {
  const total = peers.size + 1;
  peerCount.textContent = `${total} online`;
}

/* ---------- signaling ---------- */

let ws = null;
let pingTimer = null;
let reconnectTimer = null;

function connect() {
  ws = new WebSocket(
    `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}`
  );
  ws.addEventListener("message", handleMessage);
  ws.addEventListener("open", () => {
    send({ type: "join", room: ROOM });
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ type: "ping" }), 25000);
  });
  ws.addEventListener("close", () => {
    clearInterval(pingTimer);
    for (const peerId of [...peers.keys()]) removePeer(peerId);
    if (reconnectTimer) return;
    addMessage("Connection lost — reconnecting…", "system");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, 2000);
  });
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

async function handleMessage(event) {
  let msg;
  try {
    msg = JSON.parse(event.data);
  } catch {
    return;
  }

  try {
    switch (msg.type) {
      case "peers":
        myId = msg.yourId;
        for (const peerId of msg.peers) {
          updatePeerCount();
          await startOffer(peerId);
        }
        updatePeerCount();
        break;
      case "peer-joined":
        addMessage("Someone joined the room.", "system");
        updatePeerCount();
        break;
      case "peer-left":
        removePeer(msg.peerId);
        addMessage("Someone left the room.", "system");
        break;
      case "offer":
        await handleOffer(msg);
        break;
      case "answer":
        await handleAnswer(msg);
        break;
      case "ice-candidate":
        await handleCandidate(msg);
        break;
      case "chat":
        addMessage(msg.text, "", msg.sender);
        break;
    }
  } catch (err) {
    console.error("Signaling error", err);
  }
}

loadAccount().then((signedIn) => {
  if (signedIn) connect();
});

/* ---------- peer connections ---------- */

function ensurePeer(peerId) {
  let peer = peers.get(peerId);
  if (peer) return peer;

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  peer = { pc, pending: [] };
  peers.set(peerId, peer);
  updatePeerCount();

  pc.onicecandidate = (e) => {
    if (e.candidate) {
      send({ type: "ice-candidate", target: peerId, candidate: e.candidate });
    }
  };

  pc.ontrack = (e) => {
    if (!remoteStream) {
      remoteStream = new MediaStream();
      video.srcObject = remoteStream;
    }
    if (!remoteStream.getTracks().some((t) => t.id === e.track.id)) {
      remoteStream.addTrack(e.track);
    }
    video.muted = false;
    setPlaceholder(false);
    setMode("Watching shared stream");
    video.play().catch(() => {});
  };

  pc.onconnectionstatechange = () => {
    if (["failed", "closed"].includes(pc.connectionState)) removePeer(peerId);
  };

  return peer;
}

function removePeer(peerId) {
  const peer = peers.get(peerId);
  if (!peer) return;
  try {
    peer.pc.close();
  } catch {}
  peers.delete(peerId);
  updatePeerCount();
  if (peers.size === 0 && remoteStream) {
    remoteStream = null;
    if (!screenStream) {
      video.srcObject = null;
      setPlaceholder(true);
      setMode(null);
    }
  }
}

function addLocalTracks(pc) {
  const streams = [screenStream, micStream].filter(Boolean);
  for (const stream of streams) {
    for (const track of stream.getTracks()) {
      if (!pc.getSenders().some((s) => s.track === track)) {
        pc.addTrack(track, stream);
      }
    }
  }
}

async function startOffer(peerId) {
  const { pc } = ensurePeer(peerId);
  addLocalTracks(pc);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  send({ type: "offer", target: peerId, sdp: offer.sdp, type: offer.type });
}

async function handleOffer(msg) {
  const peer = ensurePeer(msg.sender);
  await peer.pc.setRemoteDescription({ type: msg.type, sdp: msg.sdp });
  await flushPending(peer);
  addLocalTracks(peer.pc);
  const answer = await peer.pc.createAnswer();
  await peer.pc.setLocalDescription(answer);
  send({ type: "answer", target: msg.sender, sdp: answer.sdp, type: answer.type });
}

async function handleAnswer(msg) {
  const peer = peers.get(msg.sender);
  if (!peer) return;
  await peer.pc.setRemoteDescription({ type: msg.type, sdp: msg.sdp });
  await flushPending(peer);
}

async function handleCandidate(msg) {
  const peer = ensurePeer(msg.sender);
  if (!peer.pc.remoteDescription) {
    peer.pending.push(msg.candidate);
    return;
  }
  await peer.pc.addIceCandidate(msg.candidate);
}

async function flushPending(peer) {
  for (const candidate of peer.pending.splice(0)) {
    try {
      await peer.pc.addIceCandidate(candidate);
    } catch (err) {
      console.warn("Ignoring ICE candidate", err);
    }
  }
}

async function renegotiate(peerId) {
  const peer = peers.get(peerId);
  if (!peer) return;
  const offer = await peer.pc.createOffer();
  await peer.pc.setLocalDescription(offer);
  send({ type: "offer", target: peerId, sdp: offer.sdp, type: offer.type });
}

/* ---------- screen sharing ---------- */

btnShare.addEventListener("click", async () => {
  try {
    screenStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: true,
    });
  } catch {
    addMessage("Screen share was cancelled or blocked by the browser.", "system");
    return;
  }

  const videoTrack = screenStream.getVideoTracks()[0];
  if (videoTrack) videoTrack.addEventListener("ended", stopSharing);

  for (const peerId of peers.keys()) {
    addLocalTracks(peers.get(peerId).pc);
    await renegotiate(peerId);
  }

  showBrowserView(false);
  video.classList.remove("hidden");

  if (!remoteStream) {
    video.srcObject = screenStream;
    video.muted = true;
    video.play().catch(() => {});
    setPlaceholder(false);
  }
  setMode("Sharing your screen");
  btnStop.classList.remove("hidden");
  btnShare.disabled = true;
});

function stopSharing() {
  if (screenStream) {
    const tracks = screenStream.getTracks();
    for (const peer of peers.values()) {
      for (const sender of peer.pc.getSenders()) {
        if (sender.track && tracks.includes(sender.track)) peer.pc.removeTrack(sender);
      }
    }
    tracks.forEach((track) => track.stop());
    screenStream = null;
  }

  if (!remoteStream) {
    video.srcObject = null;
    setPlaceholder(true);
    setMode(null);
  }
  btnStop.classList.add("hidden");
  btnShare.disabled = false;

  for (const peerId of peers.keys()) renegotiate(peerId).catch(() => {});
}

btnStop.addEventListener("click", stopSharing);

/* ---------- microphone ---------- */

btnMic.addEventListener("click", async () => {
  if (micStream) {
    const micTracks = micStream.getTracks();
    for (const peer of peers.values()) {
      peer.pc.getSenders().forEach((s) => {
        if (s.track && micTracks.includes(s.track)) peer.pc.removeTrack(s);
      });
    }
    micTracks.forEach((t) => t.stop());
    micStream = null;
    btnMic.textContent = "Join Voice (Mic)";
    btnMic.classList.remove("accent");
    for (const peerId of peers.keys()) renegotiate(peerId).catch(() => {});
    return;
  }

  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    addMessage("Microphone access was blocked by the browser.", "system");
    return;
  }

  for (const peerId of peers.keys()) {
    addLocalTracks(peers.get(peerId).pc);
    await renegotiate(peerId);
  }
  btnMic.textContent = "Leave Voice";
  btnMic.classList.add("accent");
});

/* ---------- chat ---------- */

chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = chatInput.value.trim().slice(0, 500);
  if (!text) return;
  send({ type: "chat", text });
  chatInput.value = "";
});

/* ---------- invite link ---------- */

btnCopy.addEventListener("click", async () => {
  const url = `${location.origin}${location.pathname}?room=${encodeURIComponent(
    roomBadge.textContent
  )}`;
  try {
    await navigator.clipboard.writeText(url);
    btnCopy.textContent = "Copied!";
  } catch {
    addMessage(url, "system");
    btnCopy.textContent = "Link above";
  }
  setTimeout(() => (btnCopy.textContent = "Copy Invite Link"), 2000);
});

/* ---------- shared cloud browser ---------- */

const canvas = document.getElementById("shared-canvas");
const browserBar = document.getElementById("browser-bar");
const browserUrl = document.getElementById("browser-url");
const browserAudio = document.getElementById("browser-audio");
const btnMute = document.getElementById("btn-mute");
const canvasCtx = canvas.getContext("2d", { alpha: false });

const FRAME_KIND = 0x01;
const AUDIO_KIND = 0x02;

let browserSocket = null;
let lastMove = 0;

/* Decode only the newest frame so a slow decoder never builds a backlog. */
let pendingFrame = null;
let renderingFrame = false;

function renderFrame() {
  const frame = pendingFrame;
  pendingFrame = null;
  if (!frame) {
    renderingFrame = false;
    return;
  }
  createImageBitmap(new Blob([frame], { type: "image/jpeg" }))
    .then((bitmap) => {
      canvasCtx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close();
    })
    .catch(() => {})
    .finally(() => {
      if (pendingFrame) requestAnimationFrame(renderFrame);
      else renderingFrame = false;
    });
}

function queueFrame(buffer) {
  pendingFrame = buffer;
  if (!renderingFrame) {
    renderingFrame = true;
    requestAnimationFrame(renderFrame);
  }
}

/* Audio arrives as a live WebM/Opus stream; a MediaSource decodes and plays it.
   The source is rebuilt when the stream restarts, so timestamps stay sane. */
let mediaSource = null;
let audioBuffer = null;
let audioQueue = [];

function resetAudio() {
  audioQueue = [];
  audioBuffer = null;
  if (mediaSource && mediaSource.readyState === "open") {
    try { mediaSource.endOfStream(); } catch {}
  }
  mediaSource = null;
  if (browserAudio.src) {
    URL.revokeObjectURL(browserAudio.src);
    browserAudio.removeAttribute("src");
  }
}

function ensureAudio() {
  if (mediaSource || typeof MediaSource === "undefined") return;
  mediaSource = new MediaSource();
  browserAudio.src = URL.createObjectURL(mediaSource);
  mediaSource.addEventListener(
    "sourceopen",
    () => {
      try {
        audioBuffer = mediaSource.addSourceBuffer('audio/webm; codecs="opus"');
        audioBuffer.addEventListener("updateend", flushAudio);
        flushAudio();
      } catch {
        resetAudio();
      }
    },
    { once: true }
  );
  browserAudio.play().catch(() => {});
}

function flushAudio() {
  if (!audioBuffer || audioBuffer.updating || !audioQueue.length) return;
  try {
    audioBuffer.appendBuffer(audioQueue.shift());
  } catch {
    // Buffer overflow: drop the backlog and rejoin at the live edge.
    resetAudio();
  }
}

function queueAudio(buffer) {
  ensureAudio();
  audioQueue.push(new Uint8Array(buffer));
  flushAudio();
}

function sendBrowser(payload) {
  if (browserSocket && browserSocket.readyState === WebSocket.OPEN) {
    browserSocket.send(JSON.stringify(payload));
  }
}

function browserPoint(e) {
  // The canvas is letterboxed inside the stage, so map through the fitted box.
  const rect = canvas.getBoundingClientRect();
  const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
  const offsetX = (rect.width - canvas.width * scale) / 2;
  const offsetY = (rect.height - canvas.height * scale) / 2;
  return {
    x: Math.round((e.clientX - rect.left - offsetX) / scale),
    y: Math.round((e.clientY - rect.top - offsetY) / scale),
  };
}

function showBrowserView(show) {
  canvas.classList.toggle("hidden", !show);
  browserBar.classList.toggle("hidden", !show);
  if (!show) video.classList.remove("interactive");
}

async function joinVirtualBrowser() {
  await new Promise((resolve, reject) => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${proto}//${location.host}/api/virtual-browser/ws`);
    socket.binaryType = "arraybuffer";
    let opened = false;

    socket.addEventListener("open", () => {
      opened = true;
      resolve();
    });
    socket.addEventListener("error", () => {
      if (!opened) reject(new Error("the shared browser service is not reachable"));
    });
    socket.addEventListener("close", () => {
      if (!opened) reject(new Error("the shared browser service is not reachable"));
      if (browserSocket === socket) {
        browserSocket = null;
        resetAudio();
        addMessage("Shared browser stream closed.", "system");
      }
    });
    socket.addEventListener("message", (e) => {
      if (typeof e.data === "string") return;
      const bytes = new Uint8Array(e.data);
      if (bytes[0] === AUDIO_KIND) queueAudio(e.data.slice(1));
      else if (bytes[0] === FRAME_KIND) queueFrame(e.data.slice(1));
      else queueFrame(e.data);
    });

    browserSocket = socket;
  });
}

// Pointer and keyboard input for the shared browser
canvas.addEventListener("mousemove", (e) => {
  const now = Date.now();
  if (now - lastMove < 45) return;
  lastMove = now;
  const p = browserPoint(e);
  sendBrowser({ type: "move", x: p.x, y: p.y });
});

canvas.addEventListener("mousedown", (e) => {
  const p = browserPoint(e);
  canvas.focus();
  sendBrowser({ type: "click", x: p.x, y: p.y, button: e.button === 2 ? "right" : "left" });
});

canvas.addEventListener("contextmenu", (e) => e.preventDefault());

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    sendBrowser({ type: "wheel", dy: e.deltaY });
  },
  { passive: false }
);

canvas.addEventListener("keydown", (e) => {
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    sendBrowser({ type: "text", text: e.key });
    e.preventDefault();
    return;
  }
  if (e.key.length === 1) {
    sendBrowser({ type: "key", key: e.key, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey });
    e.preventDefault();
    return;
  }
  sendBrowser({ type: "key", key: e.key, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey });
  if (["Tab", "Backspace", "Enter", " "].includes(e.key)) e.preventDefault();
});

browserBar.addEventListener("submit", (e) => {
  e.preventDefault();
  const url = browserUrl.value.trim();
  if (!url) return;
  sendBrowser({ type: "navigate", url });
});

btnBrowser.addEventListener("click", async () => {
  btnBrowser.disabled = true;
  // Called straight from the click so autoplay is allowed for the audio stream.
  ensureAudio();
  try {
    if (!browserSocket) await joinVirtualBrowser();
    showBrowserView(true);
    video.classList.add("hidden");
    setPlaceholder(false);
    setMode("Shared cloud browser");
    canvas.focus();
  } catch (err) {
    addMessage(`Could not launch the shared browser: ${err.message}.`, "system");
  } finally {
    btnBrowser.disabled = false;
  }
});

btnMute.addEventListener("click", () => {
  browserAudio.muted = !browserAudio.muted;
  btnMute.textContent = browserAudio.muted ? "Sound: off" : "Sound: on";
});

updatePeerCount();
