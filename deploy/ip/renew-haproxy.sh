#!/bin/sh
set -eu
[ -n "${RENEWED_LINEAGE:-}" ] || exit 1
# Ignore staging and unrelated certificates when installed as a global deploy hook.
[ "$(basename "$RENEWED_LINEAGE")" = yeah-ip ] || exit 0
install -d -m 0750 -o root -g haproxy /etc/haproxy/certs
umask 027
cat "$RENEWED_LINEAGE/fullchain.pem" "$RENEWED_LINEAGE/privkey.pem" > /etc/haproxy/certs/yeah.pem.new
chown root:haproxy /etc/haproxy/certs/yeah.pem.new
chmod 0640 /etc/haproxy/certs/yeah.pem.new
# Check that certificate and key are readable before replacing the active bundle.
openssl x509 -in /etc/haproxy/certs/yeah.pem.new -noout >/dev/null
openssl pkey -in /etc/haproxy/certs/yeah.pem.new -noout >/dev/null
mv /etc/haproxy/certs/yeah.pem.new /etc/haproxy/certs/yeah.pem
/usr/sbin/haproxy -c -f /etc/haproxy/haproxy.cfg
systemctl reload haproxy
