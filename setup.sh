#!/bin/sh
set -eu
cd "$(dirname "$0")"
python3.13 -m venv .venv
.venv/bin/python -m pip install --only-binary=:all: -r requirements.txt
# Only the data descriptors in this wheel are read. No async-rithmic code is imported.
.venv/bin/python -m pip download --no-deps --only-binary=:all: --dest .venv async-rithmic==2.0.1
.venv/bin/python -c 'import wire; print("Schema OK")'
