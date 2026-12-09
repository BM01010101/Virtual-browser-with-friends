#!/bin/bash
set -e

# 1. Start virtual X11 display (1280x720, 24-bit color).
#    A container restart keeps /tmp, so clear the previous run's lock and socket
#    before starting Xvfb; otherwise it refuses the display and no frames flow.
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
# A brand-new container may not have the socket directory yet, and Xvfb cannot
# create it as uid 1000. Creating it in /tmp (world-writable) avoids a failed
# first start and the restart that follows.
mkdir -p /tmp/.X11-unix 2>/dev/null || true
chmod 1777 /tmp/.X11-unix 2>/dev/null || true
Xvfb :99 -screen 0 1280x720x24 &
for _ in $(seq 1 50); do
  if [ -S /tmp/.X11-unix/X99 ]; then
    break
  fi
  sleep 0.1
done
if [ ! -S /tmp/.X11-unix/X99 ]; then
  echo "Xvfb failed to start on display :99" >&2
  exit 1
fi

# 2. Start PulseAudio virtual sink for browser audio capture.
#    A restart keeps $HOME, so a killed daemon's stale pid file makes the next
#    `pulseaudio -D` fail with "Daemon already running". Audio is not streamed
#    (only the screen is), so a PulseAudio problem must never stop the streamer.
pulseaudio --kill >/dev/null 2>&1 || true
rm -rf "$HOME/.config/pulse"
if pulseaudio -D --exit-idle-time=-1 --log-target=file:/tmp/pulseaudio.log; then
  pactl load-module module-null-sink sink_name=VirtualSink >/dev/null 2>&1 || true
  pactl set-default-sink VirtualSink >/dev/null 2>&1 || true
  # Capture the browser's output from the sink's monitor. Keeping sink and
  # monitor unsuspended means the streamer's ffmpeg never stalls waiting for
  # audio to start.
  pactl suspend-sink VirtualSink 0 >/dev/null 2>&1 || true
  pactl set-default-source VirtualSink.monitor >/dev/null 2>&1 || true
  pactl suspend-source VirtualSink.monitor 0 >/dev/null 2>&1 || true
else
  echo "PulseAudio unavailable; shared browser runs without audio capture" >&2
fi

# 3. Launch Chromium inside the virtual display.
#    dbus-run-session supplies the session bus this container otherwise lacks,
#    and Chromium's dbus/GPU diagnostics go to /tmp/chromium.log instead of the
#    service log: they are expected noise in a headless container, not app
#    errors. Read them with:
#      docker compose exec virtual-browser cat /tmp/chromium.log
dbus-run-session -- chromium-browser \
  --no-sandbox \
  --test-type \
  --no-first-run \
  --no-default-browser-check \
  --disable-session-crashed-bubble \
  --hide-crash-restore-bubble \
  --disable-dev-shm-usage \
  --disable-gpu \
  --disable-features=Vulkan,OptimizationGuideOnDeviceModel \
  --autoplay-policy=no-user-gesture-required \
  --remote-debugging-port=9222 \
  --remote-allow-origins=* \
  --window-size=1280,720 \
  --window-position=0,0 \
  --start-maximized \
  https://www.youtube.com >/tmp/chromium.log 2>&1 &

# 4. Start the JPEG screencast + remote input server
python3 streamer.py
