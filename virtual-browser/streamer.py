"""Shared cloud browser: JPEG screencast, Opus audio and remote input over WebSocket.

Binary messages carry a one-byte kind prefix so video and audio share the socket:
  0x01 + JPEG frame   (screen capture of the virtual display)
  0x02 + WebM/Opus    (audio from the browser's PulseAudio sink)
Input arrives as JSON text messages on the same socket. Everything stays on plain
HTTP/WebSocket, so it works through HTTPS preview proxies where WebRTC media
(private ICE candidates) never reaches the viewer.
"""

import asyncio
import json

from aiohttp import ClientSession, WSMsgType, web

DISPLAY = ":99.0"
WIDTH, HEIGHT = 1280, 720
FPS = 10
CDP_URL = "http://127.0.0.1:9222"

FRAME_KIND = b"\x01"
AUDIO_KIND = b"\x02"

# Drop frames for a viewer whose socket is backed up instead of queueing them.
MAX_SOCKET_BACKLOG = 1_500_000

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
active = asyncio.Event()  # set while at least one viewer is connected
capture_task = None
audio_task = None

# Latest state, replayed to viewers that join mid-stream: the newest JPEG frame
# and the WebM initialisation segment (everything before the first Cluster) the
# viewer's MediaSource needs before it can decode any audio.
last_frame = None
audio_header = b""
audio_streaming = False
CLUSTER_MAGIC = b"\x1f\x43\xb6\x75"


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


def can_receive(ws):
    """False when the viewer's socket buffer is already backed up."""
    try:
        return ws._writer.transport.get_write_buffer_size() < MAX_SOCKET_BACKLOG
    except Exception:
        return True


async def broadcast(payload):
    for ws in list(clients):
        if not can_receive(ws):
            continue
        try:
            await ws.send_bytes(payload)
        except Exception:
            clients.discard(ws)


def video_args():
    return [
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-f", "x11grab", "-draw_mouse", "1",
        "-framerate", str(FPS), "-video_size", f"{WIDTH}x{HEIGHT}",
        "-i", DISPLAY,
        "-an", "-threads", "2",
        "-f", "mjpeg", "-q:v", "6", "-",
    ]


def audio_args():
    # Capture the PulseAudio monitor (the browser's output) and encode it to a
    # WebM/Opus live stream the viewer feeds into a MediaSource.
    return [
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-f", "pulse", "-i", "default",
        "-ac", "2", "-ar", "48000",
        "-c:a", "libopus", "-b:a", "96k", "-application", "lowdelay",
        "-frame_duration", "20",
        "-f", "webm", "-cluster_time_limit", "1000",
        "-flush_packets", "1", "-",
    ]


async def capture_loop():
    global last_frame
    while True:
        await active.wait()
        proc = await asyncio.create_subprocess_exec(
            *video_args(), stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        buffer = bytearray()
        try:
            while clients:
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
                    # Static screens repeat the same JPEG: skip the send.
                    if frame == last_frame:
                        continue
                    last_frame = frame
                    await broadcast(FRAME_KIND + frame)
        except Exception as exc:
            print("capture error:", exc, flush=True)
        finally:
            try:
                proc.kill()
                await proc.wait()
            except Exception:
                pass
        if clients:
            await asyncio.sleep(0.5)


async def audio_loop():
    global audio_header, audio_streaming
    while True:
        await active.wait()
        audio_header = b""
        audio_streaming = False
        proc = await asyncio.create_subprocess_exec(
            *audio_args(), stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            # Hold back output until the first Cluster: everything before it is
            # the WebM init segment, which every viewer needs exactly once.
            init = bytearray()
            while clients and not audio_streaming:
                chunk = await proc.stdout.read(1 << 14)
                if not chunk:
                    break
                init += chunk
                index = init.find(CLUSTER_MAGIC)
                if index >= 0:
                    audio_header = bytes(init[:index])
                    audio_streaming = True
                    await broadcast(AUDIO_KIND + audio_header)
                    await broadcast(AUDIO_KIND + bytes(init[index:]))
            while clients:
                chunk = await proc.stdout.read(1 << 14)
                if not chunk:
                    break
                await broadcast(AUDIO_KIND + chunk)
        except Exception as exc:
            print("audio error:", exc, flush=True)
        finally:
            audio_header = b""
            audio_streaming = False
            try:
                proc.kill()
                await proc.wait()
            except Exception:
                pass
            try:
                err = (await proc.stderr.read()).decode(errors="replace").strip()
                if err:
                    print("audio capture unavailable:", err.splitlines()[-1], flush=True)
            except Exception:
                pass
        if clients:
            await asyncio.sleep(1)


async def ws_handler(request):
    ws = web.WebSocketResponse(heartbeat=30)
    await ws.prepare(request)
    clients.add(ws)
    active.set()
    # Replay the current screen and the audio init segment to late joiners.
    try:
        if last_frame:
            await ws.send_bytes(FRAME_KIND + last_frame)
        if audio_streaming and audio_header:
            await ws.send_bytes(AUDIO_KIND + audio_header)
    except Exception:
        clients.discard(ws)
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
        if not clients:
            active.clear()
    return ws


async def health(request):
    return web.json_response({"ok": True, "clients": len(clients)})


async def start_tasks(app):
    global capture_task, audio_task
    capture_task = asyncio.create_task(capture_loop())
    audio_task = asyncio.create_task(audio_loop())


async def stop_tasks(app):
    for task in (capture_task, audio_task):
        if task:
            task.cancel()


app = web.Application()
app.router.add_get("/ws", ws_handler)
app.router.add_get("/health", health)
app.on_startup.append(start_tasks)
app.on_cleanup.append(stop_tasks)

if __name__ == "__main__":
    web.run_app(app, host="0.0.0.0", port=8080)
