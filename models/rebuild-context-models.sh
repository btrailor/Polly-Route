#!/bin/bash
# Rebuild the Polly Router's ctx-pinned Ollama models.
#
# WHY THIS EXISTS
#
# The router's local lane depends on two CUSTOM Ollama models:
#   qwen3:8b-ctx40k            (from qwen3:8b,          num_ctx 40960)
#   qwen3-coder:30b-ctx131k    (from qwen3-coder:30b,   num_ctx 131072)
#
# They are not registry tags. Ollama's /v1 endpoint IGNORES options.num_ctx, so the
# context length has to be baked into the model definition with a Modelfile. Pulling
# the base tag is not sufficient: it loads at its native context and the router's
# reliability guard then fails with contextAdequate=false.
#
# Installing or updating Ollama.app REPLACES ~/.ollama/models and destroys these
# models. That happened on 2026-12-04 (app installed 09:10:46, models dir modified
# 09:10:51) and silently took down the router's reliability guard for 28 health
# checks in a row. The Modelfiles existed only in a memory note, so recovery
# required archaeology.
#
# They now live on disk next to this script.
#
# USAGE
#   ./rebuild-context-models.sh          # rebuild anything missing
#   ./rebuild-context-models.sh --force  # rebuild even if the models exist
#
# After rebuilding, the router must be restarted: the reliability guard runs once
# at boot and keeps serving stale diagnostics until then.
#   launchctl kickstart -k "gui/$(id -u)/com.brett.polly-router"

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FORCE=0
[[ "${1:-}" == "--force" ]] && FORCE=1

# Fields are separated by "|" because ollama tags contain colons.
#   tag | modelfile | base model
MODELS=(
  "qwen3:8b-ctx40k|qwen3-8b-ctx40k.Modelfile|qwen3:8b"
  "qwen3-coder:30b-ctx131k|qwen3-coder-30b-ctx131k.Modelfile|qwen3-coder:30b"
)

installed() {
  ollama list 2>/dev/null | awk '{print $1}' | grep -qx "$1"
}

# The model store the RUNNING server reads is not always the default one.
# `ollama list` and `ollama create` talk to the server over HTTP, so they
# operate on whatever store the server has open. But `ollama show` and any
# direct file access use OLLAMA_MODELS from THIS shell. When those differ,
# a model can appear installed and still be invisible to the server (or the
# reverse), which is what happened on 2026-12-15.
#
# So: create against the server's store by exporting OLLAMA_MODELS to match,
# and verify with the server's own /api/tags rather than `ollama list`.
server_models() {
  curl -fsS --max-time 10 http://127.0.0.1:11434/api/tags 2>/dev/null \
    | tr ',' '\n' | sed 's/.*"name":"//; s/".*//' | grep -v '^$'
}

server_installed() {
  server_models | grep -qx "$1"
}

# Where the running server is actually reading from.
server_store() {
  local pid
  pid=$(pgrep -f "ollama serve" | head -1)
  [ -n "$pid" ] || return 1
  ps eww -p "$pid" 2>/dev/null | tr ' ' '\n' \
    | sed -n 's/^OLLAMA_MODELS=//p' | head -1
}

SERVER_STORE="$(server_store || true)"
if [ -n "${SERVER_STORE:-}" ]; then
  export OLLAMA_MODELS="$SERVER_STORE"
  echo "Server model store: $SERVER_STORE"
else
  echo "Server model store: (default) ${OLLAMA_MODELS:-~/.ollama/models}"
fi

# The blobs directory of that store, for fetch-blob.sh.
BLOBS_DIR="${OLLAMA_MODELS:-$HOME/.ollama/models}/blobs"

# The registry repo the base models live in. The base tag is not always "30b":
# qwen3-coder's is, but qwen3's is "8b".
BASE_REPO="library"

rc=0
for entry in "${MODELS[@]}"; do
  IFS='|' read -r tag modelfile base <<<"$entry"

  if [ "$FORCE" -eq 0 ] && server_installed "$tag"; then
    echo "ok: $tag is already installed"
    continue
  fi

  echo "== rebuilding $tag"
  if ! server_installed "$base"; then
    echo "   pulling $base (this downloads several GB)"
    # A plain `ollama pull` of a large blob is unreliable here: the egress
    # proxy strips Range headers, so a dropped transfer cannot resume and the
    # retry fails. fetch-blob.sh downloads the blob in ranged chunks with
    # --noproxy instead. Use it when it is available.
    #
    # fetch-blob.sh takes <model> <dest-dir>, and the dest-dir must be the
    # BLOBS directory of the store the server actually reads.
    if [ -x "$HERE/fetch-blob.sh" ]; then
      "$HERE/fetch-blob.sh" "$base" "$BLOBS_DIR" "$BASE_REPO" \
        || { echo "   FAILED: blob fetch for $base"; rc=1; continue; }
    elif ! ollama pull "$base"; then
      echo "   FAILED: could not pull $base"
      rc=1
      continue
    fi
  fi

  if ! ollama create "$tag" -f "$HERE/$modelfile"; then
    echo "   FAILED: could not create $tag"
    rc=1
    continue
  fi

  # Verify the context length was actually baked in. A model created without the
  # PARAMETER loads at native context and the router's guard will reject it.
  ctx=$(OLLAMA_MODELS="$SERVER_STORE" ollama show "$tag" --modelfile 2>/dev/null | awk '/PARAMETER num_ctx/ {print $3}')
  echo "   created $tag (num_ctx=${ctx:-MISSING})"
  if [ -z "${ctx:-}" ]; then
    echo "   WARNING: num_ctx is not set on $tag -- the router's guard will fail"
    rc=1
  fi
done

if [ $rc -ne 0 ]; then
  echo
  echo "One or more models could not be rebuilt."
  exit 1
fi

echo
echo "All ctx-pinned models are present."
echo "Restart the router so its reliability guard re-probes:"
echo "  launchctl kickstart -k \"gui/\$(id -u)/com.brett.polly-router\""
