from pathlib import Path
import secrets
import ipaddress, os, sys
if len(sys.argv) != 2:
 raise SystemExit('Usage: sudo python3 deploy/ip/create-config.py PUBLIC_IPV4')
try:
 address=ipaddress.IPv4Address(sys.argv[1])
except ipaddress.AddressValueError:
 raise SystemExit('Provide a valid public IPv4 address')
if not address.is_global:
 raise SystemExit('Provide a globally routable public IPv4 address')
ip=str(address)
root=Path('/opt/yeah-call')
if not root.is_dir():
 raise SystemExit('Create /opt/yeah-call first')
if any((root/name).exists() for name in ['server.env', 'turnserver.conf']):
 raise SystemExit('Configuration already exists; refusing to rotate active credentials')
def protected_write(path, text, mode=0o600):
 fd=os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
 with os.fdopen(fd, 'w') as out: out.write(text)
secret=secrets.token_hex(32)
protected_write(root/'server.env', 'HOST=0.0.0.0\nPORT=3000\nPUBLIC_ORIGIN=https://'+ip+'\nICE_SERVERS_JSON=[{"urls":"stun:'+ip+':3478"}]\nTURN_URLS=turn:'+ip+':3478?transport=udp,turn:'+ip+':3478?transport=tcp,turns:'+ip+':443?transport=tcp\nTURN_SHARED_SECRET='+secret+'\n')
(root/'server.env').chmod(0o600)
config='''listening-port=3478
listening-ip=127.0.0.1
listening-ip=PUBLIC_IPV4
relay-ip=PUBLIC_IPV4
min-port=49160
max-port=49559
fingerprint
use-auth-secret
static-auth-secret=SECRET
realm=PUBLIC_IPV4
server-name=PUBLIC_IPV4
no-tls
no-tcp-relay
no-multicast-peers
no-cli
no-rfc5780
no-software-attribute
relay-threads=1
user-quota=20
total-quota=200
max-bps=1000000
bps-capacity=20000000
stale-nonce=600
log-file=stdout
simple-log
pidfile=/tmp/turnserver.pid
userdb=/tmp/turn.db
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=224.0.0.0-255.255.255.255
denied-peer-ip=::1
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
'''.replace('SECRET',secret).replace('PUBLIC_IPV4',ip)
protected_write(root/'turnserver.conf', config, 0o640); os.chown(root/'turnserver.conf', 0, 65532)
print('Created protected server configuration; secret not printed.')
