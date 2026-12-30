#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec rust-gateway/target/release/cme-gateway atas --contract "${1:-H7}" --atas-root "${2:-NQ}"
