#!/bin/sh
# Invoked in a crate by its cargo.sh. Do not lower the priority of a live executable.
set -eu
case "${1:-}" in
    build|check|clippy|test|bench|doc)
        if [ "$(uname -s)" = Darwin ] && [ -n "${HOME:-}" ] && [ -S "$HOME/Library/Caches/CmeMonitorAtas/mbo.sock" ]; then
            export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-1}"
            exec nice -n 10 cargo "$@"
        fi ;;
esac
exec cargo "$@"
