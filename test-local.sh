#!/bin/sh
# No exchange login. Requires permission to bind loopback for socket fixtures.
set -eu
cd "$(dirname "$0")"
npm run check
node pack-ui.mjs
node test-feed-contract.cjs
node replay/live-scenarios-test.cjs
node replay/live-forward-test.cjs
node replay/live-panel-test.cjs
node replay/atas-dom-test.cjs
node replay/atas-live-check-test.cjs
node replay/atas-session-test.cjs
node replay/atas-node-test.cjs
sh test-cargo-local.sh
node replay/mbp-nq-test.cjs
node replay/price-axis-synthetic-test.cjs replay/footprint.js
rust-core/cargo.sh test --no-default-features --locked --offline
rust-gateway/cargo.sh test --release --locked --offline
recorder/native/cargo.sh test --locked --offline
for test in test studies-test analytics-test detectors-test history-test recorder-test day-tape-test day-depth-test tick-range-test l2-book-test l2-analysis-test mbo-lab-test event-study-test trade-behaviors-test mbp-signals-test mbp-mbo-compare-test depth-window-test; do
    node "replay/$test.cjs"
done
if [ "${CME_UI_TEST:-0}" = 1 ]; then
    export CME_CHROME_CHANNEL="${CME_CHROME_CHANNEL:-chrome}"
    node replay/price-axis-test.cjs --offline
    rust-gateway/cargo.sh build --locked --offline --release
    RIT_SCREEN="${TMPDIR:-/tmp}/cme-rust-$$.png" rust-gateway/target/release/cme-gateway ui-test
    tape="${TMPDIR:-/tmp}/cme-synthetic-$$.cmelog"
    rust-gateway/target/release/cme-gateway demo-tape --file "$tape"
    RIT_SCREEN="${TMPDIR:-/tmp}/cme-replay-$$.png" rust-gateway/target/release/cme-gateway ui-test --file "$tape"
    for suite in browser focus desk layers archive contract-import day-browser; do
        node "replay/$suite-test.cjs"
    done
fi
