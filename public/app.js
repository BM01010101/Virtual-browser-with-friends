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

const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

let myId = null;
let screenStream = null;
let micStream = null;
let remoteStream = null;
const peers = new Map(); // peerId -> { pc, pending: [] }

roomBadge.textContent = ROOM;

/* ---------- UI helpers ---------- */

function addMessage(text, className) {
  const el = document.createElement("div");
  el.className = `msg ${className || ""}`.trim();
  el.textContent = text;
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
        addMessage(msg.text);
        break;
    }
  } catch (err) {
    console.error("Signaling error", err);
  }
}

connect();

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

async function joinVirtualBrowser(videoEl) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const controlChannel = pc.createDataChannel("remote-control");

  pc.addTransceiver("video", { direction: "recvonly" });
  pc.addTransceiver("audio", { direction: "recvonly" });

  pc.ontrack = (e) => {
    if (e.track.kind === "video") {
      videoEl.srcObject = e.streams[0] || new MediaStream([e.track]);
      videoEl.muted = false;
      videoEl.play().catch(() => {});
    }
  };

  // Forward mouse & keyboard events to the cloud browser
  videoEl.addEventListener("mousemove", (e) => {
    if (controlChannel.readyState !== "open") return;
    const rect = videoEl.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * 1280;
    const y = ((e.clientY - rect.top) / rect.height) * 720;
    controlChannel.send(JSON.stringify({ type: "mousemove", x, y }));
  });

  videoEl.addEventListener("click", () => {
    if (controlChannel.readyState === "open") {
      controlChannel.send(JSON.stringify({ type: "click" }));
    }
  });

  window.addEventListener("keydown", (e) => {
    if (document.activeElement.tagName === "INPUT") return;
    if (controlChannel.readyState === "open") {
      controlChannel.send(JSON.stringify({ type: "type", text: e.key }));
    }
  });

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

  const res = await fetch("/api/virtual-browser/offer", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sdp: pc.localDescription.sdp,
      type: pc.localDescription.type,
    }),
  });
  if (!res.ok) {
    throw new Error("the shared browser service is not reachable");
  }
  const answer = await res.json();
  await pc.setRemoteDescription(answer);
}

btnBrowser.addEventListener("click", async () => {
  btnBrowser.disabled = true;
  try {
    await joinVirtualBrowser(video);
    video.classList.add("interactive");
    setPlaceholder(false);
    setMode("Shared cloud browser");
  } catch (err) {
    addMessage(`Could not launch the shared browser: ${err.message}.`, "system");
  } finally {
    btnBrowser.disabled = false;
  }
});

updatePeerCount();
