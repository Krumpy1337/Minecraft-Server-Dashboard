#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]] || ! grep -Eq '^ID="?arch"?$' /etc/os-release; then
  echo "Run this helper as root on the dedicated Arch gateway VM." >&2
  exit 1
fi
if [[ -e /etc/blockhost-tcp-gateway || -e /etc/systemd/system/blockhost-tcp-gateway.service ]]; then
  echo "Gateway configuration already exists; refusing to overwrite it." >&2
  exit 1
fi

pacman -S --needed --noconfirm haproxy curl
if ! id blockhost-gateway >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --shell /usr/bin/nologin blockhost-gateway
fi
install -d -o root -g root -m 0755 /etc/blockhost-tcp-gateway
cat > /etc/blockhost-tcp-gateway/haproxy.cfg <<'EOF'
global
    maxconn 4096

defaults
    mode tcp
    timeout connect 10s
    timeout client 2h
    timeout server 2h

frontend local_health
    bind 127.0.0.1:19000
    mode http
    http-request return status 200 content-type text/plain string ready
EOF
chmod 0644 /etc/blockhost-tcp-gateway/haproxy.cfg
/usr/bin/haproxy -c -f /etc/blockhost-tcp-gateway/haproxy.cfg
cat > /etc/systemd/system/blockhost-tcp-gateway.service <<'EOF'
[Unit]
Description=Blockhost dedicated TCP gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=blockhost-gateway
Group=blockhost-gateway
ExecStart=/usr/bin/haproxy -W -db -f /etc/blockhost-tcp-gateway/haproxy.cfg
ExecReload=/usr/bin/haproxy -c -f /etc/blockhost-tcp-gateway/haproxy.cfg
ExecReload=/usr/bin/kill -USR2 $MAINPID
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6

[Install]
WantedBy=multi-user.target
EOF
systemctl disable --now minecraft.service
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/blockhost-tcp-gateway.service
systemctl enable --now blockhost-tcp-gateway.service
systemctl is-active --quiet blockhost-tcp-gateway.service
ready=false
for attempt in {1..15}; do
  if curl --fail --silent --max-time 2 http://127.0.0.1:19000/; then
    ready=true
    break
  fi
  sleep 1
done
if [[ "${ready}" != "true" ]]; then
  echo "Gateway health check did not become ready." >&2
  exit 1
fi
echo
echo "Gateway ready with no public routes configured."
