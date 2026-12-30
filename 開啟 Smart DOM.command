#!/bin/sh
set -eu
cd "$(dirname "$0")"
unset SSLKEYLOGFILE
exec rust-gateway/target/release/cme-gateway dom
