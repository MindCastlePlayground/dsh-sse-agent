#!/bin/sh

arg_count=$#
finish() {
    status=$1
    if [ "$status" -ne 0 ] && [ "$arg_count" -eq 0 ] && [ "${DSH_SSE_NO_PAUSE:-}" != 1 ] && [ -z "${CI:-}" ] && [ -t 0 ] && [ -t 2 ]; then
        printf 'Press Enter to close... ' >&2
        IFS= read -r _ || :
    fi
    exit "$status"
}

script_dir=$(dirname "$0")
case "$script_dir" in
    /*) ;;
    *) script_dir=./$script_dir ;;
esac
dir=$(CDPATH= cd -P "$script_dir" && pwd) || {
    printf 'Cannot locate the launcher directory.\n' >&2
    finish 1
}

run_node() (
    executable=$1
    mode=$2
    shift 2
    if [ "$mode" = electron ]; then
        ELECTRON_RUN_AS_NODE=1 "$executable" "$@"
    else
        unset ELECTRON_RUN_AS_NODE
        "$executable" "$@"
    fi
)

usable_node() {
    [ -n "$1" ] && [ -x "$1" ] && [ ! -d "$1" ] || return 1
    if [ "$2" = node ]; then
        case "${1##*/}" in
            'DeepSeek Harness'|deepseek-harness|electron) return 1 ;;
        esac
    fi
    version=$(run_node "$1" "$2" -p 'process.versions.node' 2>/dev/null) || return 1
    major=${version%%.*}
    case "$major" in ''|*[!0-9]*) return 1 ;; esac
    [ "$major" -ge 22 ] 2>/dev/null
}

node=
mode=node
if [ -n "${DSH_SSE_NODE:-}" ]; then
    case "$DSH_SSE_NODE" in
        /*) ;;
        *) printf 'DSH_SSE_NODE must be an absolute path to Node.js 22 or newer.\n' >&2; finish 1 ;;
    esac
    if ! usable_node "$DSH_SSE_NODE" node; then
        printf 'DSH_SSE_NODE does not point to a usable Node.js 22 or newer executable.\n' >&2
        finish 1
    fi
    node=$DSH_SSE_NODE
else
    case "${DSH_NODE_EXECUTABLE:-}" in
        ''|/*) ;;
        *) printf 'DSH_NODE_EXECUTABLE must be an absolute path.\n' >&2; finish 1 ;;
    esac
    dsh_home=${DSH_HOME:-"$HOME/.dsh"}
    for candidate in \
        "$dsh_home/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node" \
        "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node" \
        "$HOME/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node" \
        "/opt/DeepSeek Harness/resources/runtime/primary-runtime/dependencies/node/bin/node" \
        /opt/deepseek-harness/resources/runtime/primary-runtime/dependencies/node/bin/node \
        /usr/lib/deepseek-harness/resources/runtime/primary-runtime/dependencies/node/bin/node \
        /usr/lib64/deepseek-harness/resources/runtime/primary-runtime/dependencies/node/bin/node
    do
        if usable_node "$candidate" node; then
            node=$candidate
            break
        fi
    done
    if [ -z "$node" ] && [ -n "${DSH_NODE_EXECUTABLE:-}" ]; then
        candidate=$DSH_NODE_EXECUTABLE
        case "${candidate##*/}" in
            'DeepSeek Harness'|deepseek-harness|electron) candidate_mode=electron ;;
            *) candidate_mode=node ;;
        esac
        if usable_node "$candidate" "$candidate_mode"; then
            node=$candidate
            mode=$candidate_mode
        fi
    fi
    if [ -z "$node" ]; then
        candidate=$(command -v node 2>/dev/null) || candidate=
        if usable_node "$candidate" node; then node=$candidate; fi
    fi
    if [ -z "$node" ]; then
        printf 'Node.js 22 or newer was not found. Install DeepSeek Harness Desktop, or set DSH_SSE_NODE to the absolute path of a Node.js 22+ executable.\n' >&2
        finish 1
    fi
fi

run_node "$node" "$mode" "$dir/scripts/start.mjs" "$@"
status=$?
finish "$status"
