# ---- rf2hook DLL (runs the dedicated server without a window, see headless/) ----
FROM debian:bookworm-slim AS rf2hook
RUN apt-get update && apt-get install -y --no-install-recommends gcc-mingw-w64-x86-64 gcc libc6-dev \
 && rm -rf /var/lib/apt/lists/*
COPY headless /src/headless
RUN cc -Wall -Wextra -Werror /src/headless/tests/pacing.c -o /tmp/test-pacing \
 && /tmp/test-pacing && rm /tmp/test-pacing \
 && sh /src/headless/build.sh /out \
 && cc -O2 -Wall -Wextra -Werror /src/headless/thread-affinity.c -o /out/rf2-thread-affinity
# rf2LiveWeather plugin (plugins/rf2LiveWeather): unit tests, then the DLL and its test harness
COPY plugins/rf2LiveWeather /src/plugins/rf2LiveWeather
RUN sh /src/plugins/rf2LiveWeather/build.sh /out/rf2LiveWeather

# ---- MariaDB Connector/C for Windows x64 (libmariadb.dll, LGPL-2.1) ----
# Plugins that write to MySQL/MariaDB import libmariadb.dll. MariaDB no longer publishes Windows
# builds of Connector/C on its own: the official server zip ships the same client library and its
# authentication plugins. Only the client files reach the final image.
FROM debian:bookworm-slim AS libmariadb
ARG MARIADB_VER=11.8.10
ARG MARIADB_SHA256=05d04b46763ea3dc9111bfc82dc061e0a158c682a73d31ba34b13f2653c88d17
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL "https://archive.mariadb.org/mariadb-${MARIADB_VER}/winx64-packages/mariadb-${MARIADB_VER}-winx64.zip" -o /tmp/mariadb.zip \
 && echo "${MARIADB_SHA256}  /tmp/mariadb.zip" | sha256sum -c - \
 && d="mariadb-${MARIADB_VER}-winx64/lib" \
 && unzip -j /tmp/mariadb.zip "$d/libmariadb.dll" -d /out \
 && unzip -j /tmp/mariadb.zip "$d/plugin/caching_sha2_password.dll" "$d/plugin/sha256_password.dll" \
      "$d/plugin/client_ed25519.dll" "$d/plugin/parsec.dll" -d /out/plugin \
 && rm /tmp/mariadb.zip

# ---- Server: rFactor 2 Dedicated under Wine, no desktop or VNC ----
# Debian 12 (bookworm-slim) with Kron4ek Wine 11.23 staging-tkg (WoW64).
# Prefer NT synchronization (ntsync) on Linux >= 6.14; Esync/Fsync remain opt-in for older kernels
# or Wine builds that do not expose ntsync.
FROM debian:bookworm-slim

ARG WINE_VER=11.23
ARG WINE_URL=https://github.com/Kron4ek/Wine-Builds/releases/download/${WINE_VER}/wine-${WINE_VER}-staging-tkg-amd64-wow64.tar.xz
ARG WINE_SHA256=ff46fd9db0feeeadef682062eabfece270e3ef5da910a7092725a18505c07ab8

ENV DEBIAN_FRONTEND=noninteractive \
    HOME=/root \
    XDG_RUNTIME_DIR=/tmp \
    PATH="/opt/wine/bin:${PATH}" \
    WINEDEBUG=-all \
    WINEDLLOVERRIDES="mscoree,mshtml=" \
    WINEESYNC=0 \
    WINEFSYNC=0
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
WORKDIR /root

# Enable contrib/non-free (for steamcmd and p7zip-rar), i386 multiarch (for steamcmd),
# install Kron4ek Wine staging-tkg into /opt/wine, and pre-initialize both Wine prefixes
# in the same layer with hardlink deduplication.
RUN sed -i 's/^Components: main.*/Components: main contrib non-free non-free-firmware/' /etc/apt/sources.list.d/debian.sources \
 && echo steam steam/question select "I AGREE" | debconf-set-selections \
 && echo steam steam/license note '' | debconf-set-selections \
 && dpkg --add-architecture i386 \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils \
      lib32gcc-s1 steamcmd \
      libfreetype6 libfontconfig1 fonts-liberation \
      libx11-6 libxext6 libxrender1 libxrandr2 libxcursor1 libxi6 libxfixes3 libxcomposite1 \
      libgnutls30 \
      xvfb xauth \
      p7zip-full p7zip-rar \
 && curl -fsSL "${WINE_URL}" -o /tmp/wine.tar.xz \
 && echo "${WINE_SHA256}  /tmp/wine.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/wine \
 && tar -xJf /tmp/wine.tar.xz -C /opt/wine --strip-components=1 \
 && rm -f /tmp/wine.tar.xz \
 && apt-get purge -y --auto-remove curl xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/games/steamcmd /usr/bin/steamcmd \
 && if [ ! -e /opt/wine/bin/wine64 ]; then ln -s /opt/wine/bin/wine /opt/wine/bin/wine64; fi \
 && steamcmd +quit \
 && wine64 wineboot --init && wineserver -w \
 && WINEPREFIX=/root/.wine-modmgr wine64 wineboot --init && WINEPREFIX=/root/.wine-modmgr wineserver -w \
 && for p in /root/.wine /root/.wine-modmgr; do \
      for pair in "system32:x86_64-windows" "syswow64:i386-windows"; do \
        dst_dir="$p/drive_c/windows/${pair%%:*}"; \
        src_dir="/opt/wine/lib/wine/${pair##*:}"; \
        for f in "$dst_dir"/*; do \
          src="$src_dir/$(basename "$f")"; \
          [ -f "$f" ] && [ -f "$src" ] && cmp -s "$f" "$src" && ln -f "$src" "$f"; \
        done; \
      done; \
    done

# The image does not contain the rFactor 2 dedicated server (Studio 397 software): on the first start
# the manager downloads it from Steam (app 400300, anonymous login) into the rf2-server volume
# mounted here (RF2_AUTO_INSTALL below).
RUN mkdir -p /home/usr/rf2

# libmariadb.dll in system32 of the server's prefix: found by any plugin that imports it, while a
# copy in the server's Bin64 still takes precedence. Wine passes MARIADB_PLUGIN_DIR to the server.
COPY --from=libmariadb /out/libmariadb.dll /root/.wine/drive_c/windows/system32/libmariadb.dll
COPY --from=libmariadb /out/plugin /root/.wine/drive_c/mariadb/plugin
ENV MARIADB_PLUGIN_DIR='C:\mariadb\plugin'

# ---- rF2 Server Manager (Node.js) ----
# Official Node binary from the node image (needs glibc >= 2.28, fine on Ubuntu 20.04)
COPY --from=node:22.12.0-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY manager/package.json /opt/rf2-manager/package.json
COPY manager/src /opt/rf2-manager/src
COPY manager/public /opt/rf2-manager/public
COPY manager/templates /opt/rf2-manager/templates
COPY manager/catalog /opt/rf2-manager/catalog
COPY --from=rf2hook /out/steam_api64.dll /opt/rf2-manager/rf2hook/steam_api64.dll
COPY --from=rf2hook /out/rf2-thread-affinity /usr/local/bin/rf2-thread-affinity
COPY --from=rf2hook /out/rf2LiveWeather/rf2LiveWeather.dll /out/rf2LiveWeather/rf2LiveWeather.ini \
     /out/rf2LiveWeather/rF2GeoData.xml /out/rf2LiveWeather/harness.exe /opt/rf2-manager/plugins/rf2LiveWeather/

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
