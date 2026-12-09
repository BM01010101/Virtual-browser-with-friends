"""Shared cloud browser: JPEG screencast + remote input over WebSocket.

Frames are captured from the virtual X display with ffmpeg and pushed as binary
JPEG messages; input arrives as JSON text messages on the same socket. Everything
stays on plain HTTP/WebSocket, so it works through HTTPS preview proxies where
WebRTC media (private ICE candidates) never reaches the viewer.
"""

import asyncio
import json

from aiohttp import ClientSession, WSMsgType, web

DISPLAY = ":99.0"
WIDTH, HEIGHT = 1280, 720
FPS = 10
CDP_URL = "http://127.0.0.1:9222"

KEY_MAP = {
    "Enter": "Return",
    "Backspace": "BackSpace",
    "Escape": "Escape",
    "ArrowUp": "Up",
    "ArrowDown": "Down",
    "ArrowLeft": "Left",
    "ArrowRight": "Right",
    "PageUp": "Prior",
    "PageDown": "Next",
    " ": "space",
}

clients = set()
capture_task = None


async def xdotool(*args):
    try:
        proc = await asyncio.create_subprocess_exec(
            "xdotool", *args,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        await asyncio.wait_for(proc.wait(), timeout=5)
    except Exception as exc:  # input must never kill the stream
        print("xdotool failed:", exc, flush=True)


async def navigate(url):
    """Drive Chromium's own navigation through the DevTools protocol."""
    if "://" not in url:
        url = "https://" + url
    try:
        async with ClientSession() as session:
            async with session.get(f"{CDP_URL}/json", timeout=4) as resp:
                targets = await resp.json()
            pages = [t for t in targets if t.get("type") == "page"]
            # Prefer the visible web page: Chromium also keeps a chrome://newtab
            # target around, and navigating that one changes nothing on screen.
            page = next(
                (t for t in pages if str(t.get("url", "")).startswith(("http://", "https://"))),
                pages[0] if pages else None,
            )
            if not page:
                return
            async with session.ws_connect(page["webSocketDebuggerUrl"], timeout=4) as ws:
                await ws.send_json(
                    {"id": 1, "method": "Page.navigate", "params": {"url": url}}
                )
                await asyncio.sleep(0.3)
    except Exception as exc:
        print("navigate failed:", exc, flush=True)


async def handle_input(data):
    kind = data.get("type")
    if kind == "move":
        await xdotool("mousemove", str(int(data["x"])), str(int(data["y"])))
    elif kind == "click":
        await xdotool("mousemove", str(int(data["x"])), str(int(data["y"])))
        await xdotool("click", "3" if data.get("button") == "right" else "1")
    elif kind == "wheel":
        button = "4" if float(data.get("dy", 0)) < 0 else "5"
        steps = min(5, max(1, abs(int(float(data.get("dy", 0)))) // 120))
        for _ in range(steps):
            await xdotool("click", button)
    elif kind == "key":
        combo = []
        if data.get("ctrl"):
            combo.append("ctrl")
        if data.get("alt"):
            combo.append("alt")
        if data.get("shift"):
            combo.append("shift")
        combo.append(KEY_MAP.get(data.get("key", ""), str(data.get("key", ""))[:20]))
        await xdotool("key", "--clearmodifiers", "+".join(combo))
    elif kind == "text":
        text = str(data.get("text", ""))[:32]
        if text:
            await xdotool("type", "--delay", "0", "--clearmodifiers", "--", text)
    elif kind == "navigate":
        await navigate(str(data.get("url", ""))[:2048])


async def broadcast(frame):
    for ws in list(clients):
        try:
            await ws.send_bytes(frame)
        except Exception:
            clients.discard(ws)


async def capture_loop():
    args = [
        "ffmpeg", "-loglevel", "error",
        "-f", "x11grab", "-draw_mouse", "1",
        "-framerate", str(FPS), "-video_size", f"{WIDTH}x{HEIGHT}",
        "-i", DISPLAY,
        "-vf", f"scale={WIDTH}:{HEIGHT}",
        "-f", "mjpeg", "-q:v", "6", "-",
    ]
    while True:
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        buffer = bytearray()
        try:
            while True:
                chunk = await proc.stdout.read(1 << 16)
                if not chunk:
                    break
                buffer += chunk
                while True:
                    start = buffer.find(b"\xff\xd8")
                    end = buffer.find(b"\xff\xd9", start + 2) if start >= 0 else -1
                    if start < 0 or end < 0:
                        break
                    frame = bytes(buffer[start:end + 2])
                    del buffer[: end + 2]
                    if clients:
                        await broadcast(frame)
        except Exception as exc:
            print("capture error:", exc, flush=True)
        finally:
            try:
                proc.kill()
                await proc.wait()
            except Exception:
                pass
        await asyncio.sleep(1)


async def ws_handler(request):
    ws = web.WebSocketResponse(heartbeat=30)
    await ws.prepare(request)
    clients.add(ws)
    try:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                except ValueError:
                    continue
                await handle_input(data)
    finally:
        clients.discard(ws)
    return ws


async def health(request):
    return web.json_response({"ok": True, "clients": len(clients)})


async def start_capture(app):
    global capture_task
    capture_task = asyncio.create_task(capture_loop())


async def stop_capture(app):
    if capture_task:
        capture_task.cancel()


app = web.Application()
app.router.add_get("/ws", ws_handler)
app.router.add_get("/health", health)
app.on_startup.append(start_capture)
app.on_cleanup.append(stop_capture)

if __name__ == "__main__":
    web.run_app(app, host="0.0.0.0", port=8080)
