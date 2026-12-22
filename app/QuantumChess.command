#!/bin/zsh
# Double-click to start the QuantumChess app and open it in the browser.
cd "$(dirname "$0")"
PORT=${PORT:-8777}

if curl -s -o /dev/null "http://localhost:$PORT/api/status"; then
  open "http://localhost:$PORT"        # already running
  exit 0
fi

# Use the first Node.js that actually starts: an installed node can be present
# but unable to launch (for example after a library it links to was upgraded).
NODE=""
for n in node "$HOME"/.nvm/versions/node/*/bin/node(NOn) /opt/homebrew/bin/node /usr/local/bin/node; do
  if "$n" --version >/dev/null 2>&1; then NODE="$n"; break; fi
done
if [[ -z "$NODE" ]]; then
  echo "No working Node.js found. Install or repair Node.js, then run this again."
  read -k 1 "?Press any key to close."
  exit 1
fi

echo "Using $("$NODE" --version) at $NODE"
( sleep 1.2; open "http://localhost:$PORT" ) &
exec "$NODE" server.js
