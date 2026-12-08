#!/bin/sh

set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DOCKER_BIN=${DOCKER_BIN:-docker}
IMAGE_NAME=${IMAGE_NAME:-spresso-local-sso-bench:node20}

export ITERATIONS=${ITERATIONS:-100000}
export WARMUP=${WARMUP:-1000}
export OUTPUT_DIR=${OUTPUT_DIR:-"$ROOT_DIR/results"}
case "$OUTPUT_DIR" in
    /*) ;;
    *) OUTPUT_DIR=$(pwd)/$OUTPUT_DIR ;;
esac

mkdir -p "$OUTPUT_DIR"

"$DOCKER_BIN" build \
    --file "$ROOT_DIR/bench/Dockerfile" \
    --tag "$IMAGE_NAME" \
    "$ROOT_DIR"

"$DOCKER_BIN" run --rm --network none \
    --env "ITERATIONS=$ITERATIONS" \
    --env "WARMUP=$WARMUP" \
    --env OUTPUT_DIR=/workspace/output \
    --volume "$OUTPUT_DIR:/workspace/output" \
    "$IMAGE_NAME"
