#!/bin/bash
set -e

# 1. Start virtual X11 display (1280x720, 24-bit color)
Xvfb :99 -screen 0 1280x720x24 &
sleep 1

# 2. Start PulseAudio virtual sink for browser audio capture
pulseaudio -D --exit-idle-time=-1
pactl load-module module-null-sink sink_name=VirtualSink
pactl set-default-sink VirtualSink

# 3. Launch Chromium inside the virtual display
chromium-browser \
  --no-sandbox \
  --disable-dev-shm-usage \
  --remote-debugging-port=9222 \
  --remote-allow-origins=* \
  --window-size=1280,720 \
  --window-position=0,0 \
  --start-maximized \
  https://www.youtube.com &

# 4. Start WebRTC Video/Audio + Remote Input Server
python3 streamer.py
