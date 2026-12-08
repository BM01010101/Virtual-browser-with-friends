FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99

RUN apt-get update && apt-get install -y \
    xvfb \
    pulseaudio \
    chromium-browser \
    xdotool \
    ffmpeg \
    python3 \
    python3-pip \
    libavdevice-dev \
    libavfilter-dev \
    && rm -rf /var/lib/apt/lists/*

RUN pip3 install aiohttp aiortc av

WORKDIR /app
COPY entrypoint.sh streamer.py ./
RUN chmod +x entrypoint.sh

CMD ["./entrypoint.sh"]
