#!/usr/bin/env bash
# Install Camoufox (anti-detect Firefox) for the bundled `camoufox` plugin, into a
# self-contained Python venv under AIROUTER_HOME. Downloads a ~500MB patched
# Firefox via `camoufox fetch`. Best-effort installs the Linux system libs Firefox
# needs (requires passwordless sudo; otherwise it prints the manual command). Does
# not touch the system Python.
#
# Env:
#   AIROUTER_HOME   install root (default ~/.aeroairouter); venv -> $AIROUTER_HOME/camoufox-venv
#   CAMOUFOX_VERSION   default 0.4.11, the version the plugin is tested with
set -uo pipefail

HOME_DIR="${AIROUTER_HOME:-$HOME/.aeroairouter}"
VENV="$HOME_DIR/camoufox-venv"
DEPS="libgtk-3-0 libx11-xcb1 libasound2 libdbus-glib-1-2 xvfb"

echo "Installing Camoufox into $VENV"

# 1) System libraries Firefox needs (best-effort).
if command -v apt-get >/dev/null 2>&1; then
  if sudo -n true 2>/dev/null; then
    sudo -n apt-get update -y >/dev/null 2>&1 || true
    if sudo -n apt-get install -y $DEPS >/dev/null 2>&1; then
      echo "SYSTEM_DEPS: ok"
    else
      echo "SYSTEM_DEPS: missing (apt install failed) — run manually: sudo apt-get install -y $DEPS"
    fi
  else
    echo "SYSTEM_DEPS: missing (no passwordless sudo) — run manually: sudo apt-get install -y $DEPS"
  fi
else
  echo "SYSTEM_DEPS: unknown (no apt) — ensure these libs are present: $DEPS"
fi

# 2) Python venv + camoufox package.
python3 -m venv "$VENV" || { echo "venv creation failed" >&2; exit 1; }
"$VENV/bin/pip" install --quiet --upgrade pip >/dev/null 2>&1 || true
echo "Installing camoufox (pip)…"
"$VENV/bin/pip" install --quiet -U "camoufox[geoip]==${CAMOUFOX_VERSION:-0.4.11}" || { echo "pip install camoufox failed" >&2; exit 1; }
# Pin Playwright < 1.61: newer versions send a viewport.isMobile field the Camoufox
# browser build rejects ("... not described in this scheme"). camoufox doesn't pin
# it, so without this the newest Playwright gets pulled in and every fetch fails.
"$VENV/bin/pip" install --quiet "playwright<1.61" || { echo "pin playwright failed" >&2; exit 1; }
# Playwright 1.60 crashes when a page error arrives without a location, which the
# Camoufox build can send. Guard that read.
"$VENV/bin/python" - <<'PY' || { echo "playwright patch failed" >&2; exit 1; }
import pathlib, playwright
for f in pathlib.Path(playwright.__file__).parent.glob("driver/package/lib/**/*.js"):
    s = f.read_text(encoding="utf-8")
    n = s
    for k, d in (("url", '""'), ("lineNumber", "0"), ("columnNumber", "0")):
        n = n.replace("pageError.location." + k, "(pageError.location?." + k + " ?? " + d + ")")
    if n != s:
        f.write_text(n, encoding="utf-8")
        print("PLAYWRIGHT_PATCH: " + f.name)
PY

# 3) Download the patched Firefox binary (~500MB).
echo "Fetching the Camoufox browser binary (~500MB, this can take a few minutes)…"
"$VENV/bin/python" -m camoufox fetch || { echo "camoufox fetch failed" >&2; exit 1; }

VER="$("$VENV/bin/python" -c "import importlib.metadata as m;print(m.version('camoufox'))" 2>/dev/null)"
echo "STATUS: ok version=${VER:-unknown}"
