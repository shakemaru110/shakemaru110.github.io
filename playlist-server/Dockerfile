FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv ca-certificates \
    && python3 -m venv /opt/ytdlp \
    && /opt/ytdlp/bin/pip install --no-cache-dir "yt-dlp[default]" \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY playlist /app/playlist
COPY playlist-server /app/playlist-server
RUN mkdir /data && chown node:node /data
ENV PLAYLIST_DATA_DIR=/data FFMPEG=/usr/bin/ffmpeg FFPROBE=/usr/bin/ffprobe YTDLP=/opt/ytdlp/bin/yt-dlp
USER node
EXPOSE 8787
CMD ["node", "playlist-server/server.mjs", "--host", "0.0.0.0"]
