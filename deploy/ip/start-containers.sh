#!/bin/sh
# Run once after building the app image and creating server.env/turnserver.conf.
# Existing containers are deliberately not removed or replaced by this script.
set -eu
cd /opt/yeah-call
: "${YEAH_APP_IMAGE:?Set YEAH_APP_IMAGE to the image tag you built}"
for name in yeah-app yeah-turn; do
  if docker container inspect "$name" >/dev/null 2>&1; then
    echo "Container $name already exists; this script is for a first deployment only." >&2
    exit 1
  fi
done
[ -f server.env ] && [ -f turnserver.conf ] || { echo 'Create protected server configuration first.' >&2; exit 1; }
docker run -d --name yeah-turn --restart unless-stopped \
  --network host --user 65532:65532 --read-only \
  --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges:true \
  --memory 192m --pids-limit 128 --tmpfs /tmp:rw,noexec,nosuid,size=32m \
  --log-opt max-size=10m --log-opt max-file=3 \
  -v /opt/yeah-call/turnserver.conf:/etc/coturn/turnserver.conf:ro \
  ghcr.io/coturn/coturn:4.19.2@sha256:ccdbc51e6f072130b0fc9eebda21f8d026d0a25581746c52557e887818011a3f \
  -c /etc/coturn/turnserver.conf

sh /opt/yeah-call/deploy/ip/start-app.sh
