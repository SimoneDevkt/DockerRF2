# ---- rf2hook DLL (runs the dedicated server without a window, see headless/) ----
FROM debian:bookworm-slim AS rf2hook
RUN apt-get update && apt-get install -y --no-install-recommends gcc-mingw-w64-x86-64 \
 && rm -rf /var/lib/apt/lists/*
COPY headless /src/headless
RUN sh /src/headless/build.sh /out

# ---- Server: rFactor 2 Dedicated under Wine, no desktop or VNC ----
# Ubuntu 20.04 with its Wine 5.0. The server runs with +ui=NONE and the rf2hook DLL, without an X
# display. Xvfb is only needed by ModMgr, a windowed program: the manager runs it with xvfb-run
# (a temporary display for the duration of the command).
FROM ubuntu:20.04

ENV DEBIAN_FRONTEND=noninteractive \
    HOME=/root \
    WINEDEBUG=-all
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
WORKDIR /root

# steamcmd (multiverse, i386), 64-bit Wine, Xvfb for ModMgr, 7z for archives uploaded from the browser
# (p7zip-full: zip and 7z; p7zip-rar, multiverse: rar)
RUN echo steam steam/question select "I AGREE" | debconf-set-selections \
 && echo steam steam/license note '' | debconf-set-selections \
 && dpkg --add-architecture i386 \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates lib32gcc-s1 steamcmd wine wine64 fonts-wine xvfb xauth p7zip-full p7zip-rar \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/games/steamcmd /usr/bin/steamcmd \
 && steamcmd +quit

# The image does not contain the rFactor 2 dedicated server (Studio 397 software): on the first start
# the manager downloads it from Steam (app 400300, anonymous login) into the rf2-server volume
# mounted here (RF2_AUTO_INSTALL below).
RUN mkdir -p /home/usr/rf2

# Ready Wine prefixes: the server's and a separate one for ModMgr (see manager/src/modmgr.js)
# (Ubuntu's wine64 package has no "wineboot" command: it is run through wine64)
RUN wine64 wineboot -i && /usr/lib/wine/wineserver64 -w \
 && WINEPREFIX=/root/.wine-modmgr xvfb-run -a wine64 wineboot -i && WINEPREFIX=/root/.wine-modmgr /usr/lib/wine/wineserver64 -w

# ---- rF2 Server Manager (Node.js) ----
# Official Node binary from the node image (needs glibc >= 2.28, fine on Ubuntu 20.04)
COPY --from=node:22.12.0-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY manager/package.json /opt/rf2-manager/package.json
COPY manager/src /opt/rf2-manager/src
COPY manager/public /opt/rf2-manager/public
COPY manager/templates /opt/rf2-manager/templates
COPY manager/catalog /opt/rf2-manager/catalog
COPY --from=rf2hook /out/steam_api64.dll /opt/rf2-manager/rf2hook/steam_api64.dll

ENV HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/opt/rf2-manager/data \
    RF2_DEFAULT_DIR=/home/usr/rf2 \
    RF2_AUTO_INSTALL=1
WORKDIR /opt/rf2-manager
EXPOSE 8080
# the web interface answers (401 without credentials is fine)
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:8080/').then(r => process.exit(r.status < 500 ? 0 : 1), () => process.exit(1))"
CMD ["node", "/opt/rf2-manager/src/index.js"]
