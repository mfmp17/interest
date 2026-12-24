#!/usr/bin/env bash
# The app is edited in cli/webapp (the CLI embeds it) and served from
# site/public/app. This copies one to the other. CI fails if they differ.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p site/public/app
rsync -a --delete cli/webapp/ site/public/app/
cp web/install.sh site/public/install.sh
echo "site/public matches cli/webapp and web/install.sh"
