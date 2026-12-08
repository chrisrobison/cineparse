#!/usr/bin/env bash
# Install the cineparse worker supervisor and Apache vhost.
#   deploy/install.sh              render config, install + load the launchd agent (no sudo)
#   deploy/install.sh apache       also link the vhost into system Apache and reload it (needs sudo)
#   deploy/install.sh uninstall    unload the agent, remove the Apache link
# Env: PORT (UI, default 8088) WORKER_PORT (default 8787) FPM_PORT (default 9000)
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-8088}"; WORKER_PORT="${WORKER_PORT:-8787}"; FPM_PORT="${FPM_PORT:-9000}"
RUN="$REPO/run"; LABEL=com.cineparse.worker
AGENT="$HOME/Library/LaunchAgents/$LABEL.plist"
APACHE_LINK=/etc/apache2/other/cineparse.conf
NODE="$(command -v node)"; NODE_DIR="$(dirname "$NODE")"

render() { sed -e "s|@REPO@|$REPO|g" -e "s|@PORT@|$PORT|g" -e "s|@WORKER_PORT@|$WORKER_PORT|g" -e "s|@FPM_PORT@|$FPM_PORT|g" \
  -e "s|@NODE@|$NODE|g" -e "s|@NODE_DIR@|$NODE_DIR|g" -e "s|@LOGDIR@|$RUN|g" -e "s|@WAKE@|$RUN/wake|g" "$1" > "$2"; }

case "${1:-install}" in
  uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$AGENT"
    [ -L "$APACHE_LINK" ] && { sudo rm -f "$APACHE_LINK"; sudo apachectl graceful; }
    echo "uninstalled"; exit 0 ;;
  install|apache) ;;
  *) echo "usage: $0 [install|apache|uninstall]"; exit 2 ;;
esac

mkdir -p "$RUN" "$HOME/Library/LaunchAgents"
[ -e "$RUN/wake" ] || : > "$RUN/wake"
chmod 666 "$RUN/wake"                 # PHP (running as _www) writes this file to ask launchd for the worker
printf '{"worker_host":"127.0.0.1","worker_port":%s,"wake_file":"%s"}\n' "$WORKER_PORT" "$RUN/wake" > "$RUN/config.json"
render "$REPO/deploy/launchd/$LABEL.plist.in" "$AGENT"
render "$REPO/deploy/apache/futurama-live.conf.in" "$RUN/apache.conf"
: > "$RUN/apache-error.log"; : > "$RUN/apache-access.log"; chmod 666 "$RUN"/apache-*.log   # httpd (as _www) appends here

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$AGENT"
echo "agent loaded: $LABEL (starts the worker when PHP touches $RUN/wake)"

if [ "${1:-install}" = apache ]; then
  sudo ln -sf "$RUN/apache.conf" "$APACHE_LINK"
  sudo apachectl configtest
  sudo apachectl graceful
  echo "Apache reloaded: http://localhost:$PORT/"
else
  echo "Apache: run '$0 apache' (needs sudo) to link $RUN/apache.conf into /etc/apache2/other and reload."
fi
