#!/bin/sh
# Start only the app; use this for controlled app updates and rollback.
set -eu
cd /opt/yeah-call
: "${YEAH_APP_IMAGE:?Set YEAH_APP_IMAGE to the image tag you built}"
[ -f server.env ] || { echo 'Missing /opt/yeah-call/server.env' >&2; exit 1; }
if docker container inspect yeah-app >/dev/null 2>&1; then
  echo 'Container yeah-app already exists; follow the update/rollback guide.' >&2
  exit 1
fi
docker run -d --name yeah-app --restart unless-stopped \
  --init --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --memory 256m --pids-limit 128 --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  --log-opt max-size=10m --log-opt max-file=3 \
  --env-file /opt/yeah-call/server.env -p 127.0.0.1:3000:3000 \
  --health-cmd='node -e "fetch(\"http://127.0.0.1:3000/health\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"' \
  --health-interval=30s --health-timeout=5s --health-start-period=10s --health-retries=3 \
  "$YEAH_APP_IMAGE"
