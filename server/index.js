const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 3000;
const VIRTUAL_BROWSER_URL = process.env.VIRTUAL_BROWSER_URL || 'http://localhost:8080';

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// Proxy SDP offer/answer handshake to the virtual browser container
app.post('/api/virtual-browser/offer', async (req, res) => {
  try {
    const response = await fetch(`${VIRTUAL_BROWSER_URL}/offer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body),
    });
    if (!response.ok) {
      const errText = await response.text();
      return res.status(response.status).json({ error: errText });
    }
    const data = await response.json();
    res.json(data);
  } catch (err) {
    // Expected when the optional virtual-browser container is not deployed.
    console.warn('Virtual browser not available:', err.message);
    res.status(502).json({
      error: 'Virtual browser container unreachable. Ensure docker compose is running.',
    });
  }
});

// Map<roomId, Map<clientId, WebSocket>>
const rooms = new Map();

wss.on('connection', (ws) => {
  let currentRoom = null;
  const clientId = Math.random().toString(36).substring(2, 9);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'join') {
      currentRoom = (msg.room || 'lobby').toString().slice(0, 64);
      if (!rooms.has(currentRoom)) rooms.set(currentRoom, new Map());
      const room = rooms.get(currentRoom);

      const existingPeers = Array.from(room.keys());
      ws.send(JSON.stringify({ type: 'peers', peers: existingPeers, yourId: clientId }));

      room.forEach((peerWs) => {
        if (peerWs.readyState === WebSocket.OPEN) {
          peerWs.send(JSON.stringify({ type: 'peer-joined', peerId: clientId }));
        }
      });

      room.set(clientId, ws);
    }

    if (msg.type === 'chat' && currentRoom) {
      const text = String(msg.text || '').slice(0, 500).trim();
      if (!text) return;
      rooms.get(currentRoom)?.forEach((peerWs) => {
        if (peerWs.readyState === WebSocket.OPEN) {
          peerWs.send(JSON.stringify({ type: 'chat', text, sender: clientId }));
        }
      });
    }

    if (['offer', 'answer', 'ice-candidate'].includes(msg.type) && currentRoom) {
      const targetWs = rooms.get(currentRoom)?.get(msg.target);
      if (targetWs && targetWs.readyState === WebSocket.OPEN) {
        targetWs.send(JSON.stringify({ ...msg, sender: clientId }));
      }
    }
  });

  ws.on('close', () => {
    if (currentRoom && rooms.has(currentRoom)) {
      const room = rooms.get(currentRoom);
      room.delete(clientId);
      room.forEach((peerWs) => {
        if (peerWs.readyState === WebSocket.OPEN) {
          peerWs.send(JSON.stringify({ type: 'peer-left', peerId: clientId }));
        }
      });
      if (room.size === 0) rooms.delete(currentRoom);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Watch Party server running on http://localhost:${PORT}`);
});
