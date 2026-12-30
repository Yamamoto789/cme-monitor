#!/bin/sh
# No login, service installation, data download or publication.
set -eu
cd "$(dirname "$0")"
npm run build
node pack-ui.mjs
rust-gateway/cargo.sh build --release --locked
recorder/native/cargo.sh build --release --locked
