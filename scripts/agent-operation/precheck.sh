#!/bin/zsh
# D-1 read-only pre-check for the AgentOperation migration on the DEV DB.
# Usage (Mac SSH terminal, with the dev DB SSH tunnel running):
#   zsh ~/workspace/project-oz/scripts/agent-operation/precheck.sh
# The dev DB admin password is read without echo and handed to node on stdin.
# It is not stored, not exported to this shell, not written to .env.local or shell history.
set -eu
set +x
cd "$HOME/workspace/project-oz"
print -n 'dev DB admin password (hidden): '
read -rs PW
print ''
[[ -n "$PW" ]] || { print -u2 'empty password; aborted'; exit 2; }
rc=0
print -rn -- "$PW" | node --env-file=.env.local scripts/agent-operation/precheck.mjs || rc=$?
unset PW
exit $rc
