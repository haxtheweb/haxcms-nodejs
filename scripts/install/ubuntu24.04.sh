#!/bin/bash
# Ubuntu 24.04 entry point. Passes every argument to the installer with the
# system pinned to ubuntu-24.04. See scripts/install/haxcms-nodejs-install.sh
# for the flags.
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
exec bash "${DIR}/haxcms-nodejs-install.sh" --distro ubuntu-24.04 "$@"
