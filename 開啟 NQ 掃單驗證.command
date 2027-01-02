#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
node -e "require('node:sqlite');require('./replay/sweep-study.cjs');require('./replay/sweep-engine.cjs')"
export CME_SWEEP_STUDY=1 CME_AUDIT_RUNTIME=node
exec rust-gateway/target/release/cme-gateway atas --atas-root NQ --contract "${1:-H7}" --audit --seconds 30 --session-seconds "${2:-86400}"
