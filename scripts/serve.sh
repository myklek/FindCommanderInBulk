#!/bin/zsh
# Serves the exported data (web/public/data) to MtgTrack on the same Wi-Fi.
# MtgTrack ▸ Settings ▸ Integrations ▸ EDHREC Commanders ▸ Server: the URL printed below.
set -euo pipefail
cd "${0:A:h}/../web/public"
port="${1:-8765}"
[[ -f data/meta.json ]] || { echo "No data/meta.json: run 'python3 -m fcib build' in crawler first." >&2; exit 1; }
echo "Serving $(pwd)/data"
echo "  http://$(scutil --get LocalHostName).local:$port/data/"
ip=$(ipconfig getifaddr en0 2>/dev/null || true)
[[ -n "$ip" ]] && echo "  http://$ip:$port/data/"
exec python3 -m http.server "$port" --bind 0.0.0.0
