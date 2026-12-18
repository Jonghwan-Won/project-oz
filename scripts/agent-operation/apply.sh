#!/bin/zsh
# D-2: apply the AgentOperation migration to the DEV DB (oz_dev). Run it yourself:
#   zsh ~/workspace/project-oz/scripts/agent-operation/apply.sh
# Steps: hidden password -> D-1 pre-check (must PASS) -> typed confirmation -> apply.mjs
#        (SQL SHA-256 + target + pending re-check, then `prisma migrate deploy` once) -> D-3 verify.
# No retry, no automatic recovery, no credential is stored anywhere.
set -eu
set +x
cd "$HOME/workspace/project-oz"
CONFIRM_PHRASE='APPLY agent_operation TO oz_dev'

print -n 'dev DB admin password (hidden): '
read -rs PW
print ''
[[ -n "$PW" ]] || { print -u2 'empty password; aborted'; exit 2; }

print '\n== D-1 pre-check =='
rc=0
print -rn -- "$PW" | node --env-file=.env.local scripts/agent-operation/precheck.mjs || rc=$?
if (( rc != 0 )); then unset PW; print -u2 "\nPre-check did not pass (exit $rc). Nothing was applied."; exit $rc; fi

print "\nThis will run 'prisma migrate deploy' once on the dev DB target (verified above) and create AgentOperation."
print -n "Type exactly '$CONFIRM_PHRASE' to continue: "
read -r CONFIRM
if [[ "$CONFIRM" != "$CONFIRM_PHRASE" ]]; then unset PW; print -u2 'Confirmation did not match. Nothing was applied.'; exit 3; fi

print '\n== D-2 apply =='
rc=0
print -rn -- "$PW" | node --env-file=.env.local scripts/agent-operation/apply.mjs || rc=$?
unset PW
if (( rc != 0 )); then print -u2 "\nApply stopped (exit $rc). No retry, no automatic recovery. Review the saved log."; exit $rc; fi

print '\n== D-3 post-apply verification =='
node --env-file=.env.local scripts/agent-operation/verify.mjs
