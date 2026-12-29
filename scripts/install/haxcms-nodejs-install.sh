#!/bin/bash
# Installs HAXcms (Node.js) on an Ubuntu server from this checkout:
# Node.js, a system user, the built server and a systemd service.
# No web server is installed: Node serves HTTP itself (port 3000 by default).
#
#   git clone https://github.com/haxtheweb/haxcms-nodejs.git
#   sudo bash haxcms-nodejs/scripts/install/haxcms-nodejs-install.sh
#
# Supported: Ubuntu 24.04 and 26.04, Node.js 22, 24 and 26 (default 26, the
# latest LTS). Safe to run again: it rebuilds the server from the checkout and
# restarts the service, and never touches sites or configuration.
#
# Where things go:
#   /opt/haxcms-nodejs          the built server (owned by root, read-only to the service)
#   /var/lib/haxcms-nodejs      sites (_sites) and configuration (.haxcmsconfig), owned by the service user
#   /etc/haxcms-nodejs.env      optional settings for the service (PORT, HAXCMS_HOST, ...)
#   /usr/local/lib/nodejs       Node.js, as released by nodejs.org
#
# Rules this script keeps:
# - Node.js comes from nodejs.org and is used only when its SHA-256 matches the
#   release's SHASUMS256.txt.
# - Dependencies install from the exact yarn.lock, without running package
#   install scripts, and never as root.
# - The service runs as its own user with no login shell and cannot write to
#   the server's code.
set -euo pipefail

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
SOURCE_DIR="$( cd "${DIR}/../.." && pwd )"

DISTRO="auto"           # auto | ubuntu-24.04 | ubuntu-26.04
NODE_MAJOR="26"         # 22 | 24 | 26
PORT="3000"
START="yes"
APP_DIR="/opt/haxcms-nodejs"
DATA_DIR="/var/lib/haxcms-nodejs"
ENV_FILE="/etc/haxcms-nodejs.env"
UNIT_FILE="/etc/systemd/system/haxcms-nodejs.service"
NODE_HOME="/usr/local/lib/nodejs"
SERVICE_USER="haxcms"
YARN_VERSION="1.22.22"

say()  { printf '\033[32m%s\033[0m\n' "$1"; }
fail() { printf '\033[31m%s\033[0m\n' "$1" >&2; exit "${2:-1}"; }

usage() {
  cat <<USAGE
Usage: sudo bash scripts/install/haxcms-nodejs-install.sh [flags]

  --distro <auto|ubuntu-24.04|ubuntu-26.04>   default: auto (reads /etc/os-release)
  --node <22|24|26>                           Node.js release line, default: 26 (latest LTS)
  --port <number>                             port the server listens on, default: 3000
  --no-start                                  install everything but do not start the service
  --help
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --distro)   DISTRO="${2:-}"; shift 2 ;;
    --node)     NODE_MAJOR="${2:-}"; shift 2 ;;
    --port)     PORT="${2:-}"; shift 2 ;;
    --no-start) START="no"; shift ;;
    --help|-h)  usage; exit 0 ;;
    *)          usage >&2; fail "Unknown flag: $1" ;;
  esac
done

[[ "$(id -u)" -eq 0 ]] || fail "Run this as root (sudo)."
case "${NODE_MAJOR}" in
  22|24|26) ;;
  *) fail "Unsupported --node ${NODE_MAJOR}. Supported: 22, 24, 26." ;;
esac
[[ "${PORT}" =~ ^[0-9]+$ ]] && (( PORT >= 1024 && PORT <= 65535 )) \
  || fail "--port must be a number from 1024 to 65535 (the service does not run as root)."

if [[ "${DISTRO}" == "auto" ]]; then
  [[ -r /etc/os-release ]] || fail "Cannot read /etc/os-release; pass --distro ubuntu-24.04 or ubuntu-26.04."
  # shellcheck disable=SC1091
  . /etc/os-release
  DISTRO="${ID:-unknown}-${VERSION_ID:-unknown}"
fi
case "${DISTRO}" in
  ubuntu-24.04|ubuntu-26.04) ;;
  *) fail "Unsupported system ${DISTRO}. Supported: ubuntu-24.04, ubuntu-26.04." ;;
esac
say "System: ${DISTRO}, Node.js ${NODE_MAJOR}, port ${PORT}"

# --- Packages the server and this script need --------------------------------
export DEBIAN_FRONTEND=noninteractive
apt-get update
# git: HAXcms keeps each site in a git repository
# libatomic1: nodejs.org's Node.js needs it, and a minimal Ubuntu does not have it
apt-get install -y ca-certificates curl git xz-utils rsync libatomic1

# --- Node.js ------------------------------------------------------------------
installed_major() {
  [[ -x /usr/local/bin/node ]] || command -v node >/dev/null 2>&1 || return 1
  local bin; bin="$(command -v node || echo /usr/local/bin/node)"
  "${bin}" -p 'process.versions.node.split(".")[0]' 2>/dev/null
}

if [[ "$(installed_major || true)" == "${NODE_MAJOR}" ]]; then
  say "Node.js ${NODE_MAJOR} is already installed: $(node --version)"
else
  case "$(dpkg --print-architecture)" in
    amd64) NODE_ARCH="x64" ;;
    arm64) NODE_ARCH="arm64" ;;
    *) fail "Unsupported processor: $(dpkg --print-architecture). Supported: amd64, arm64." ;;
  esac
  NODE_URL="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  TMP="$(mktemp -d)"
  trap 'rm -rf "${TMP}"' EXIT
  curl -fsSL "${NODE_URL}/SHASUMS256.txt" -o "${TMP}/SHASUMS256.txt" \
    || fail "Could not read ${NODE_URL}/SHASUMS256.txt"
  TARBALL="$(awk -v arch="linux-${NODE_ARCH}.tar.xz" 'index($2, arch) { print $2; exit }' "${TMP}/SHASUMS256.txt")"
  [[ "${TARBALL}" =~ ^node-v[0-9]+\.[0-9]+\.[0-9]+-linux-(x64|arm64)\.tar\.xz$ ]] \
    || fail "No Node.js ${NODE_MAJOR} build for linux-${NODE_ARCH} is listed at ${NODE_URL}."
  curl -fsSL "${NODE_URL}/${TARBALL}" -o "${TMP}/${TARBALL}" || fail "Could not download ${TARBALL}"
  ( cd "${TMP}" && grep " ${TARBALL}\$" SHASUMS256.txt | sha256sum -c - ) \
    || fail "${TARBALL} does not match its published SHA-256; nothing was installed."
  NODE_DIR="${NODE_HOME}/${TARBALL%.tar.xz}"
  mkdir -p "${NODE_HOME}"
  rm -rf "${NODE_DIR}"
  tar -xJf "${TMP}/${TARBALL}" -C "${NODE_HOME}"
  chown -R root:root "${NODE_DIR}"
  for bin in node npm npx; do
    ln -sfn "${NODE_DIR}/bin/${bin}" "/usr/local/bin/${bin}"
  done
  hash -r
  say "Installed Node.js $(/usr/local/bin/node --version)"
fi
NODE_BIN="$(command -v node)"

# yarn (classic) reads this repo's yarn.lock
if ! command -v yarn >/dev/null 2>&1; then
  npm install --global --no-audit --no-fund "yarn@${YARN_VERSION}"
  # npm puts it in its own bin folder, next to the node it belongs to
  NPM_BIN="$(npm prefix --global)/bin"
  [[ -x "${NPM_BIN}/yarn" ]] || fail "yarn was installed but is not in ${NPM_BIN}."
  ln -sfn "${NPM_BIN}/yarn" /usr/local/bin/yarn
  hash -r
fi
YARN_BIN="$(command -v yarn)"

# --- Service user and folders -------------------------------------------------
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --home-dir "${DATA_DIR}" --shell /usr/sbin/nologin "${SERVICE_USER}"
fi
mkdir -p "${DATA_DIR}/_sites" "${DATA_DIR}/.haxcmsconfig" "${APP_DIR}"
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${DATA_DIR}"
chmod 750 "${DATA_DIR}"

# --- Build the server from this checkout, as the service user ----------------
BUILD_DIR="$(mktemp -d /tmp/haxcms-nodejs-build.XXXXXX)"
rsync -a --delete \
  --exclude .git --exclude node_modules --exclude dist --exclude test \
  --exclude _sites --exclude _published --exclude _archived --exclude _config \
  --exclude '.env' --exclude '.env.*' \
  "${SOURCE_DIR}/" "${BUILD_DIR}/"
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${BUILD_DIR}"
# The service user gets a clean environment. The caller's can name folders only
# the caller may read (XDG_CONFIG_HOME, npm and yarn settings), which stops the
# build. Proxy and certificate settings are kept: a server may need them to
# reach the package registry.
SERVICE_ENV=(HOME="${DATA_DIR}" PATH="${PATH}" LANG=C.UTF-8)
for name in http_proxy https_proxy no_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY \
  NODE_EXTRA_CA_CERTS SSL_CERT_FILE npm_config_cafile YARN_CAFILE NODE_USE_SYSTEM_CA NODE_OPTIONS; do
  [[ -n "${!name:-}" ]] && SERVICE_ENV+=("${name}=${!name}")
done
as_service() { runuser -u "${SERVICE_USER}" -- env -i "${SERVICE_ENV[@]}" "$@"; }
say "Building the server (this takes a few minutes)"
( cd "${BUILD_DIR}" \
  && as_service "${YARN_BIN}" install --frozen-lockfile --ignore-scripts --non-interactive \
  && as_service "${YARN_BIN}" run build ) \
  || fail "The build failed; the installed server was left as it was."
[[ -f "${BUILD_DIR}/dist/app.js" ]] || fail "The build did not produce dist/app.js."

# runtime dependencies only, then the built server
STAGE_DIR="$(mktemp -d /tmp/haxcms-nodejs-stage.XXXXXX)"
cp "${BUILD_DIR}/package.json" "${BUILD_DIR}/yarn.lock" "${STAGE_DIR}/"
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${STAGE_DIR}"
( cd "${STAGE_DIR}" \
  && as_service "${YARN_BIN}" install --production --frozen-lockfile --ignore-scripts --non-interactive ) \
  || fail "Installing the runtime dependencies failed; the installed server was left as it was."
cp -a "${BUILD_DIR}/dist" "${STAGE_DIR}/dist"
rsync -a --delete "${STAGE_DIR}/" "${APP_DIR}/"
# mktemp folders are private to their owner; the service user has to read these
chown -R root:root "${APP_DIR}"
chmod -R u=rwX,go=rX "${APP_DIR}"
rm -rf "${BUILD_DIR}" "${STAGE_DIR}"
as_service "${YARN_BIN}" cache clean >/dev/null 2>&1 || true
say "Server installed in ${APP_DIR}"

# --- Settings and the systemd service ----------------------------------------
if [[ ! -e "${ENV_FILE}" ]]; then
  cat > "${ENV_FILE}" <<ENVFILE
# Settings for the haxcms-nodejs service. Restart it after a change:
#   sudo systemctl restart haxcms-nodejs
PORT=${PORT}
# Listen on one address only (default: all). Use 127.0.0.1 behind a proxy on this machine.
#HAXCMS_HOST=127.0.0.1
ENVFILE
  chmod 640 "${ENV_FILE}"
  chown "root:${SERVICE_USER}" "${ENV_FILE}"
else
  say "Kept the existing ${ENV_FILE} (its PORT is the one the service uses)"
  KEPT_PORT="$(sed -n 's/^PORT=\([0-9][0-9]*\)$/\1/p' "${ENV_FILE}" | tail -1)"
  PORT="${KEPT_PORT:-${PORT}}"
fi

cat > "${UNIT_FILE}" <<UNIT
[Unit]
Description=HAXcms (Node.js)
Documentation=https://github.com/haxtheweb/haxcms-nodejs
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${DATA_DIR}
Environment=NODE_ENV=production
Environment=HOME=${DATA_DIR}
EnvironmentFile=-${ENV_FILE}
ExecStart=${NODE_BIN} ${APP_DIR}/dist/app.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
UNIT
chmod 644 "${UNIT_FILE}"

if [[ "${START}" == "yes" ]] && [[ -d /run/systemd/system ]]; then
  systemctl daemon-reload
  systemctl enable haxcms-nodejs
  systemctl restart haxcms-nodejs
  say "The haxcms-nodejs service is running."
else
  say "The service was not started. Start it with: sudo systemctl enable --now haxcms-nodejs"
fi

cat <<DONE

HAXcms is installed.
  Address:        http://<this server>:${PORT}
  Sites:          ${DATA_DIR}/_sites
  Configuration:  ${DATA_DIR}/.haxcmsconfig
  First sign-in:  user "admin"; the password is written once to
                  ${DATA_DIR}/.haxcmsconfig/.initial-admin-password
                  (sudo cat it, sign in, change the password, delete the file)
  Logs:           sudo journalctl -u haxcms-nodejs
Before public traffic, set allowedHosts (and trustedProxies if a proxy is in
front) in ${DATA_DIR}/.haxcmsconfig/config.json: see "Production settings" in
the README.
DONE
