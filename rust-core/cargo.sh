#!/bin/sh
# Prefer a project-local rustup when present. Otherwise use the developer's toolchain.
set -eu
cd "$(dirname "$0")"
tools="$(cd .. && pwd)/.local-data/rust-tools"
if [ -x "$tools/cargo/bin/cargo" ]; then
    export CARGO_HOME="$tools/cargo" RUSTUP_HOME="$tools/rustup" PATH="$tools/cargo/bin:$PATH"
fi
if [ -x ../.venv/bin/python ]; then export PYO3_PYTHON="$(cd .. && pwd)/.venv/bin/python"; fi
exec sh "../cargo-local.sh" "$@"
