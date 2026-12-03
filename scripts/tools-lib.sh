# shellcheck shell=bash
# Binary resolution for the native c11n stack.
#
# This is the single place that decides which c11n binary the scripts use:
#   1. $C11N_BIN, when set (must be executable: a CI cache, a prebuilt binary,
#      or a system install)
#   2. otherwise <repo>/.tools/c11n, built by scripts/fetch-tools.sh
#
# Usage: . "$(dirname "$0")/tools-lib.sh"; c11n_bin
# Requires bash. c11n_repo_root is computed once, at source time.

C11N_REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

c11n_repo_root() {
	printf '%s\n' "$C11N_REPO_ROOT"
}

# c11n_resolve_bin <ENV_VAR_NAME> <tool-name>
c11n_resolve_bin() {
	local env_name="$1" tool="$2" override local_bin
	override="${!env_name:-}"
	if [ -n "$override" ]; then
		if [ ! -x "$override" ]; then
			printf 'error: %s=%s is not executable\n' "$env_name" "$override" >&2
			return 1
		fi
		printf '%s\n' "$override"
		return 0
	fi
	local_bin="$C11N_REPO_ROOT/.tools/$tool"
	if [ ! -x "$local_bin" ]; then
		printf 'error: %s not found; run scripts/fetch-tools.sh (or set %s)\n' \
			"$local_bin" "$env_name" >&2
		return 1
	fi
	printf '%s\n' "$local_bin"
}

c11n_bin() {
	c11n_resolve_bin C11N_BIN c11n
}
