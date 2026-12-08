#!/usr/bin/env bash
# Install the cineparse worker supervisor and Apache vhost.
#   deploy/install.sh              render config, install + load the launchd agent (no sudo)
#   deploy/install.sh apache       also link the vhost into system Apache and reload it (needs sudo)
#   deploy/install.sh uninstall    unload the agent, remove the Apache link
# Env: PORT (UI, default 8088) WORKER_PORT (default 8787) FPM_PORT (cineparse PHP-FPM pool, default 9001)
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-8088}"; WORKER_PORT="${WORKER_PORT:-8787}"; FPM_PORT="${FPM_PORT:-9001}"
RUN="$REPO/run"; LABEL=com.cineparse.worker
AGENT="$HOME/Library/LaunchAgents/$LABEL.plist"
APACHE_LINK=/etc/apache2/other/cineparse.conf
NODE="$(command -v node)"; NODE_DIR="$(dirname "$NODE")"
PHP_BIN="$(readlink -f "$(command -v php)")"; PHP_FPM="${PHP_FPM:-$(dirname "$PHP_BIN")/../sbin/php-fpm}"
[ -x "$PHP_FPM" ] || { echo "php-fpm not found (set PHP_FPM=/path/to/php-fpm)"; exit 1; }
PHP_LABEL=com.cineparse.php; PHP_AGENT="$HOME/Library/LaunchAgents/$PHP_LABEL.plist"

render() { sed -e "s|@REPO@|$REPO|g" -e "s|@PORT@|$PORT|g" -e "s|@WORKER_PORT@|$WORKER_PORT|g" -e "s|@FPM_PORT@|$FPM_PORT|g" \
  -e "s|@PHP_FPM@|$PHP_FPM|g" -e "s|@NODE@|$NODE|g" -e "s|@NODE_DIR@|$NODE_DIR|g" -e "s|@LOGDIR@|$RUN|g" -e "s|@WAKE@|$RUN/wake|g" "$1" > "$2"; }

case "${1:-install}" in
  uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootout "gui/$(id -u)/$PHP_LABEL" 2>/dev/null || true
    rm -f "$AGENT" "$PHP_AGENT"
    [ -L "$APACHE_LINK" ] && { sudo rm -f "$APACHE_LINK"; sudo apachectl graceful; }
    echo "uninstalled"; exit 0 ;;
  install|apache) ;;
  *) echo "usage: $0 [install|apache|uninstall]"; exit 2 ;;
esac

mkdir -p "$RUN" "$HOME/Library/LaunchAgents"
[ -e "$RUN/wake" ] || : > "$RUN/wake"
chmod 644 "$RUN/wake"                 # PHP (the cineparse pool, as you) writes this file to ask launchd for the worker
printf '{"worker_host":"127.0.0.1","worker_port":%s,"wake_file":"%s"}\n' "$WORKER_PORT" "$RUN/wake" > "$RUN/config.json"
render "$REPO/deploy/launchd/$LABEL.plist.in" "$AGENT"
render "$REPO/deploy/launchd/$PHP_LABEL.plist.in" "$PHP_AGENT"
render "$REPO/deploy/php-fpm.conf.in" "$RUN/php-fpm.conf"
render "$REPO/deploy/apache/futurama-live.conf.in" "$RUN/apache.conf"
: > "$RUN/apache-error.log"; : > "$RUN/apache-access.log"; chmod 666 "$RUN"/apache-*.log   # httpd (as _www) appends here

for pair in "$LABEL:$AGENT" "$PHP_LABEL:$PHP_AGENT"; do
  l="${pair%%:*}"; a="${pair#*:}"
  launchctl bootout "gui/$(id -u)/$l" 2>/dev/null || true
  for i in 1 2 3 4 5 6 7 8 9 10; do   # bootstrap right after bootout can fail with an I/O error; wait for it to settle
    launchctl print "gui/$(id -u)/$l" >/dev/null 2>&1 || break; sleep 0.3
  done
  ok=0
  for i in 1 2 3 4 5; do launchctl bootstrap "gui/$(id -u)" "$a" 2>/dev/null && { ok=1; break; }; sleep 0.5; done
  [ "$ok" = 1 ] || { echo "could not load $l"; exit 1; }
done
echo "agents loaded: $PHP_LABEL (PHP-FPM as you on 127.0.0.1:$FPM_PORT), $LABEL (worker; starts when PHP touches $RUN/wake)"

if [ "${1:-install}" = apache ]; then
  sudo ln -sf "$RUN/apache.conf" "$APACHE_LINK"
  sudo apachectl configtest
  sudo apachectl graceful
  echo "Apache reloaded: http://localhost:$PORT/"
else
  echo "Apache: run '$0 apache' (needs sudo) to link $RUN/apache.conf into /etc/apache2/other and reload."
fi
