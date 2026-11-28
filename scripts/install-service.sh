#!/usr/bin/env bash
# Registra (ou atualiza) o serviço systemd "durable-ctl": sobe no boot e reinicia se cair.
# Uso: scripts/install-service.sh [--remove] [--system] [--name durable-ctl]
#   padrão    serviço do usuário (~/.config/systemd/user) + linger: sobe no boot sem login, sem sudo
#   --system  serviço do sistema (/etc/systemd/system, User=$USER): precisa de sudo
set -euo pipefail

name="durable-ctl"
mode="user"
remove=0
while [ $# -gt 0 ]; do
  case "$1" in
    --remove) remove=1 ;;
    --system) mode="system" ;;
    --name) name="${2:?--name precisa de um valor}"; shift ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) echo "opção desconhecida: $1" >&2; exit 1 ;;
  esac
  shift
done

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
command -v systemctl >/dev/null || { echo "systemd não encontrado; rode com: cd $root && nohup node src/main.ts >> data/daemon.log 2>&1 &" >&2; exit 1; }

if [ "$mode" = "system" ]; then
  unit="/etc/systemd/system/$name.service"
  ctl=(sudo systemctl)
  write=(sudo tee "$unit")
else
  unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$name.service"
  ctl=(systemctl --user)
  write=(tee "$unit")
fi

if [ "$remove" = 1 ]; then
  "${ctl[@]}" disable --now "$name" 2>/dev/null || true
  if [ "$mode" = "system" ]; then sudo rm -f "$unit"; else rm -f "$unit"; fi
  "${ctl[@]}" daemon-reload
  echo "Serviço $name removido."
  exit 0
fi

node="$(command -v node)" || { echo "node não encontrado no PATH" >&2; exit 1; }
major="$("$node" -p 'process.versions.node.split(".")[0]')"
[ "$major" -ge 22 ] || { echo "Node >= 22.19 necessário (tem $("$node" -v))" >&2; exit 1; }
mkdir -p "$root/data"
[ "$mode" = "user" ] && mkdir -p "$(dirname "$unit")"

# Restart=on-failure: a crash or harness failure restarts; exit 0 (SIGTERM, or another instance already
# holding data/daemon.pid) does not. SIGTERM lets the daemon close Discord and the Harness cleanly.
"${write[@]}" >/dev/null <<EOF
[Unit]
Description=durable-ctl: agentes duráveis no Discord ($root)
After=network-online.target postgresql.service ollama.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$root
ExecStart=$node src/main.ts
Restart=on-failure
RestartSec=60
KillSignal=SIGTERM
TimeoutStopSec=30
Environment=NODE_NO_WARNINGS=1
StandardOutput=append:$root/data/daemon.log
StandardError=append:$root/data/daemon.log
$( [ "$mode" = "system" ] && printf 'User=%s\nGroup=%s\n' "$(id -un)" "$(id -gn)" )

[Install]
WantedBy=$( [ "$mode" = "system" ] && echo multi-user.target || echo default.target )
EOF

"${ctl[@]}" daemon-reload
"${ctl[@]}" enable "$name" >/dev/null
# User services stop at logout and don't start at boot without linger.
if [ "$mode" = "user" ] && command -v loginctl >/dev/null; then
  loginctl enable-linger "$(id -un)" 2>/dev/null || echo "aviso: 'loginctl enable-linger $(id -un)' falhou; sem ele o serviço só sobe após login" >&2
fi

echo "Serviço $name registrado ($unit; log: $root/data/daemon.log)."
echo "Iniciar agora: ${ctl[*]} start $name    Status: ${ctl[*]} status $name"
echo "Remover:       scripts/install-service.sh --remove$( [ "$mode" = "system" ] && echo " --system")"
