# fix-factory in a Linux container: Ubuntu 24.04 (CI's Linux), Node 24 from the official image.
FROM node:24-bookworm AS node
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8

# Taken from taskcluster/docker/recipes/ubuntu2404-test-system-setup-base.sh in the Firefox checkout, minus the
# desktop, emulation, multilib and gnome extras; plus bubblewrap (mozsb), TigerVNC (Xvnc for agents) and strace.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
    bubblewrap build-essential ca-certificates curl wget unzip zip git \
    python3 python3-pip python3-venv python3-dev fzf procps xz-utils less net-tools strace \
    dbus-x11 fontconfig fonts-dejavu fonts-liberation \
    libgtk-3-0t64 libasound2t64 libavcodec-extra60 libpulse0 pulseaudio-utils \
    libx11-xcb1 libxcb1 libxcb-render0 libxcb-shm0 libxcb-glx0 libxcb-shape0 libxxf86vm1 \
    gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-pulseaudio \
    xvfb x11vnc tigervnc-standalone-server \
 && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local /usr/local
COPY --from=node /opt /opt
COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv

RUN npm install -g @anthropic-ai/claude-code \
 && git config --system --add safe.directory '*' \
 && mkdir -p /build /factory/node_modules \
 && chown ubuntu:ubuntu /build /factory/node_modules

USER ubuntu
ENV HOME=/home/ubuntu \
    PATH=/home/ubuntu/.local/bin:/home/ubuntu/.mozbuild/bin:$PATH \
    FACTORY_CONFIG=/build/factory.config.json

# install.sh asks before creating ~/.local/bin, and a build has no terminal to answer: create it first.
RUN git clone --depth 1 https://github.com/padenot/moz-local-sandbox /tmp/moz-local-sandbox \
 && cd /tmp/moz-local-sandbox \
 && mkdir -p /home/ubuntu/.local/bin \
 && ./install.sh \
 && rm -rf /tmp/moz-local-sandbox \
 && mkdir -p /home/ubuntu/.config/mozsb

WORKDIR /factory
CMD ["sleep", "infinity"]
