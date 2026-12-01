FROM node:22-bookworm-slim AS dependencies
WORKDIR /build
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ curl ca-certificates file \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY frontend ./frontend
COPY public ./public
RUN npm ci \
    && npm run build:frontend \
    && npm prune --omit=dev \
    && find node_modules/node-pty -name spawn-helper -exec chmod 0755 {} +

ARG MOVIEBOX_VERSION=v0.1.30
RUN set -eu; \
    archive=/tmp/MovieBox_Linux_x64.tar.gz; \
    mkdir -p /tmp/moviebox; \
    curl -fsSL --retry 3 "https://github.com/mesamirh/MovieBox-Tui/releases/download/${MOVIEBOX_VERSION}/MovieBox_Linux_x64.tar.gz" -o "$archive"; \
    printf '%s  %s\n' '7aa63669d7c68fbb1b001649edb674d6f543dc1152b57a16afb158ae2f4c6fdf' "$archive" | sha256sum -c -; \
    tar -xzf "$archive" -C /tmp/moviebox; \
    install -m 0755 /tmp/moviebox/moviebox-tui /usr/local/bin/moviebox-tui; \
    file /usr/local/bin/moviebox-tui | grep -F 'ELF 64-bit' | grep -F 'x86-64'; \
    /usr/local/bin/moviebox-tui --version | grep -F 'moviebox-tui 0.1.30'; \
    rm -rf "$archive" /tmp/moviebox

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 ca-certificates vlc-bin vlc-plugin-base vlc-plugin-video-output \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 runner \
    && useradd --system --uid 10001 --gid runner --home-dir /nonexistent --shell /usr/sbin/nologin runner \
    && command -v vlc \
    && vlc --version | head -n 1
COPY --from=dependencies --chown=runner:runner /build/node_modules ./node_modules
COPY --from=dependencies --chown=root:root /usr/local/bin/moviebox-tui /usr/local/bin/moviebox-tui
COPY --chown=runner:runner package.json ./
COPY --chown=runner:runner src ./src
COPY --from=dependencies --chown=runner:runner /build/public ./public
USER runner
RUN test "$(id -u)" = 10001 \
    && command -v vlc \
    && vlc --version | head -n 1 \
    && /usr/local/bin/moviebox-tui --version | grep -F 'moviebox-tui 0.1.30' \
    && mkdir -p /tmp/vlc-proc-smoke \
    && node -e 'const {spawn}=require("node:child_process");const fs=require("node:fs");const child=spawn("vlc",["--intf=dummy","--vout=dummy","--aout=dummy","--demux=rawaud","--rawaud-channels=2","--rawaud-samplerate=44100","--no-video","/dev/zero"],{env:{...process.env,HOME:"/tmp/vlc-proc-smoke"},stdio:"ignore"});let done=false;const finish=(code)=>{if(done)return;done=true;clearInterval(timer);try{child.kill("SIGTERM")}catch{};process.exitCode=code};child.on("error",()=>finish(1));child.on("exit",()=>{if(!done)finish(1)});const started=Date.now();const timer=setInterval(()=>{try{const args=fs.readFileSync(`/proc/${child.pid}/cmdline`);if(args.includes(Buffer.from("/dev/zero")))finish(0)}catch{}if(Date.now()-started>3000)finish(1)},25)'

RUN rm -rf /tmp/vlc-proc-smoke

EXPOSE 3000
CMD ["node", "src/server.js"]
