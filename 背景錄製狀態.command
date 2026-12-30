#!/bin/sh
set -eu
cd "$(dirname "$0")"
recorder=recorder/native/target/release/cme-recorder
[ -x "$recorder" ] || recorder/native/cargo.sh build --release --locked
"$recorder" status
