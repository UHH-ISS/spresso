#!/bin/sh

set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
NODE_BIN=${NODE_BIN:-node}
NPM_BIN=${NPM_BIN:-npm}

"$NODE_BIN" -e '
const major = Number(process.versions.node.split(".")[0]);
if (major < 20) {
    console.error(`SPRESSO benchmarks require Node.js 20 or newer; found ${process.version}`);
    process.exit(1);
}
'

export ITERATIONS=${ITERATIONS:-100000}
export WARMUP=${WARMUP:-1000}
export OUTPUT_DIR=${OUTPUT_DIR:-"$ROOT_DIR/results"}
case "$OUTPUT_DIR" in
    /*) ;;
    *) OUTPUT_DIR=$(pwd)/$OUTPUT_DIR ;;
esac
export NODE_PATH="$ROOT_DIR/bench/node_modules${NODE_PATH:+:$NODE_PATH}"

if [ ! -r "$ROOT_DIR/bench/node_modules/cookie/package.json" ]; then
    "$NPM_BIN" ci --prefix "$ROOT_DIR/bench" --ignore-scripts --no-audit --no-fund
fi

mkdir -p "$OUTPUT_DIR"
exec "$NODE_BIN" "$ROOT_DIR/bench/run.js"
