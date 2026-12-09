const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });
const browserWss = new WebSocket.Server({ noServer: true });

const PORT = process.env.PORT || 3000;
const VIRTUAL_BROWSER_WS = process.env.VIRTUAL_BROWSER_WS || 'ws://localhost:8080/ws';

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// Bridge a viewer to the virtual browser's screencast/input socket.
function bridgeBrowser(client) {
  const upstream = new WebSocket(VIRTUAL_BROWSER_WS);
  const pending = [];

  upstream.on('open', () => {
    for (const message of pending.splice(0)) upstream.send(message);
  });
  upstream.on('message', (data, isBinary) => {
    if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
  });

  client.on('message', (data, isBinary) => {
    if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
    else if (upstream.readyState === WebSocket.CONNECTING) pending.push(data);
  });

  const closeBoth = () => {
    try { client.close(); } catch {}
    try { upstream.close(); } catch {}
  };
  upstream.on('close', closeBoth);
  upstream.on('error', (err) => {
    // Expected when the virtual-browser service is not running.
    console.warn('Virtual browser not available:', err.message);
    closeBoth();
  });
  client.on('close', closeBoth);
  client.on('error', closeBoth);
}

server.on('upgrade', (req, socket, head) => {
  if (req.url.startsWith('/api/virtual-browser/ws')) {
    browserWss.handleUpgrade(req, socket, head, bridgeBrowser);
  } else {
    wss.handleUpgrade(req, socket, head, (client) => wss.emit('connection', client, req));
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
