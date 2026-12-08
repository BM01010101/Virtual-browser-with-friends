import asyncio
import json
import subprocess
from aiohttp import web
from aiortc import RTCPeerConnection, RTCSessionDescription
from aiortc.contrib.media import MediaPlayer

pcs = set()

async def offer(request):
    params = await request.json()
    offer = RTCSessionDescription(sdp=params["sdp"], type=params["type"])

    pc = RTCPeerConnection()
    pcs.add(pc)

    # Capture X11 video and PulseAudio output
    video_player = MediaPlayer(":99.0+0,0", format="x11grab", options={"framerate": "30", "video_size": "1280x720"})
    audio_player = MediaPlayer("VirtualSink.monitor", format="pulse")

    if video_player.video:
        pc.addTrack(video_player.video)
    if audio_player.audio:
        pc.addTrack(audio_player.audio)

    @pc.on("datachannel")
    def on_datachannel(channel):
        @channel.on("message")
        def on_message(message):
            event = json.loads(message)
            etype = event.get("type")
            if etype == "mousemove":
                subprocess.Popen(["xdotool", "mousemove", str(int(event["x"])), str(int(event["y"]))])
            elif etype == "click":
                subprocess.Popen(["xdotool", "click", "1"])
            elif etype == "keydown":
                subprocess.Popen(["xdotool", "key", event["key"]])
            elif etype == "type":
                subprocess.Popen(["xdotool", "type", "--delay", "10", event["text"]])

    @pc.on("connectionstatechange")
    async def on_connectionstatechange():
        if pc.connectionState in ("failed", "closed"):
            await pc.close()
            pcs.discard(pc)

    await pc.setRemoteDescription(offer)
    answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)

    return web.json_response({"sdp": pc.localDescription.sdp, "type": pc.localDescription.type})

app = web.Application()
app.router.add_post("/offer", offer)

if __name__ == "__main__":
    web.run_app(app, host="0.0.0.0", port=8080)
