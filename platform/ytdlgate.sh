#!/bin/bash
# Global yt-dlp concurrency gate.
#
# Both downloaders (DrivePod's harvest, GrabbyTube's library) shell out to the
# one yt-dlp on PATH, and both hit the SAME Google session per vault. Without a
# cap they hammer it in parallel - the pattern that got the session flagged and
# is the whole reason the vault exists. The cap is global because the shared
# resource (one session per vault, and one box) is global.
#
# Mechanism: a token bucket of N descriptor files under /run/ytdl-slots. flock
# on slot k serializes takers without a daemon; a caller that cannot get a slot
# waits for one to free rather than failing, so a queue builds politely instead
# of a burst of errors. A waiting caller re-scans EVERY slot (a 0.25 s poll),
# not just the one it probed first: blocking on a single slot idles the others
# while callers queue behind it, which turns a cap of N into N-1 free slots.
# FIFO order is not guaranteed and does not matter: all takers are doing the
# same kind of work.
#
# A waiting caller must DIE with its caller, and must not queue forever. A
# caller-side deadline signals only its own direct child, and a `/bin/sh -c`
# wrapper may or may not exec this script (dash forks it here), so the wrapper
# that is queueing gets NO signal when its caller dies: it is simply reparented
# to init and keeps queueing, holding nothing, while everyone behind it inherits
# the same frozen view. Observed 2026-11-30: two wedged downloads froze both
# tokens, ~100 orphaned waiters piled up behind them, and every harvest scrape
# died at its own 120 s deadline for 5.5 h (`grep -c "at the cap"` = 49 623 in one
# log rotation). Two guards, both load-bearing: `trap 'exit 143' TERM INT HUP
# covers a direct signal (bash drops traps at `exec`, so it applies only to the
# queueing phase, which is the phase that must not outlive the caller), the
# reparenting check below covers an un-signalled reparenting (a `kill -0 "$PPID"`
# probe is fooled the moment that dead pid is recycled), and
# YTDGATE_MAX_WAIT_SECS bounds the queue itself so a caller nobody will ever serve
# answers loudly instead of hanging.
#
# MAX_CONCURRENT_YTDLP comes from the environment (per-program, so the pool
# process and the downloaders can be capped differently). Default 4 — gen-conf's
# default and .env.example's shipped value must say the SAME number, which
# platform/tests/test_ytdl_gate.py enforces. 2 was too small for the hub in
# practice: DrivePod alone puts 4 tab scrapes in flight per round (2 channels ×
# videos+streams), so the queue, not the link, was the steady-state cost.
set -u

SLOTS=${YTDGATE_SLOTS_DIR:-/run/ytdl-slots}
LIMIT=${MAX_CONCURRENT_YTDLP:-4}
[ "$LIMIT" -ge 1 ] 2>/dev/null || LIMIT=4

# Longest a caller queues for a token before giving up (exit 124, the conventional
# timeout status). A queue is not a hang: with a healthy pool the wait is seconds,
# so hitting this ceiling means the holders are stuck, and every extra waiter only
# makes the pile worse. Env-tunable like the cap.
MAXWAIT=${YTDGATE_MAX_WAIT_SECS:-1800}
[ "$MAXWAIT" -ge 1 ] 2>/dev/null || MAXWAIT=1800
mkdir -p "$SLOTS" 2>/dev/null || { exec "$@"; }

# Slot file count can only grow; shrinking the limit is a restart affair, which
# is the right semantics for a concurrency ceiling.
i=0
while [ "$i" -lt "$LIMIT" ]; do
  [ -e "$SLOTS/$i" ] || : > "$SLOTS/$i"
  i=$((i + 1))
done

# The lock is held by this shell's fd 9 and inherited by the child, so the slot
# is released exactly when yt-dlp exits - no pid bookkeeping, no stale slots
# after a kill (the fd closes when the process family dies).
# A waiter is not a holder: it must go when its caller does, or a caller-side
# deadline (which signals only its OWN direct child) plus dash's habit of FORKING
# this script leaves a crowd of reparented waiters that nobody is waiting on any
# more. $PPID is captured at shell startup, so OUR ppid changing is the truth about
# our parent: probing `kill -0 "$PPID"` is fooled the moment the dead caller's pid
# is recycled by an unrelated process (that is how it passed alone and failed under
# the parallel load of the full platform suite). pid 1 counts as gone too: PID 1 in
# this container is supervisord, which never queues at the gate, so a wrapper whose
# parent is init was orphaned in the fork-to-exec window of its caller's death.
trap 'exit 143' TERM INT HUP

slot=$LIMIT
asked=0
while :; do
  i=0
  while [ "$i" -lt "$LIMIT" ]; do
    # fd 9 has to point AT the slot before flock can lock it: `flock -n 9 file`
    # with fd 9 closed does not lock the file, it fails (rc 1), which used to
    # make every probe fall through and serialise every taker on slot 0 - a cap
    # of 1 however high MAX_CONCURRENT_YTDLP was set.
    exec 9<>"$SLOTS/$i" || { slot=-1; break 2; }
    if flock -n 9; then
      slot=$i
      break 2
    fi
    i=$((i + 1))
  done
  [ "$slot" -lt "$LIMIT" ] && break
  if [ "$asked" -eq 0 ]; then
    echo "ytdlgate: at the cap ($LIMIT), waiting for a slot" >&2
    asked=1
  fi
  sleep 0.25
  # Nobody above us is left to wait for this command. A parent that dies reparents
  # us, so OUR ppid changing is the truth about it — probing `kill -0 "$PPID"` is
  # fooled as soon as the dead caller's pid is recycled by an unrelated process
  # (that is how it failed under the parallel load of the full platform suite).
  # Builtins only: a fork per poll is the one thing this loop must not add.
  if IFS= read -r selfstat < /proc/self/stat; then
    # Field 4 (ppid) lives after the LAST `)` — the comm field (2) may itself hold
    # spaces and parens, so counting from the left is wrong. Splitting what is left
    # with a plain `read` (default IFS, after the leading space) yields state then
    # ppid. All builtins: a fork per poll is the one thing this loop must not add.
    read -r _pstate selfppid _ptail <<<"${selfstat##*')'}"
    # The caller died (reparented away from the parent we recorded), or we were
    # born already reparented (pid 1). An unparseable line proves nothing, so it
    # does not kill a possibly-healthy waiter.
    case "$selfppid" in 1) exit 143 ;; esac
    [ -z "$selfppid" ] || [ "$selfppid" = "$PPID" ] || exit 143
  fi
  # SECONDS (not `date`) so the ceiling costs no fork per poll.
  if [ "$SECONDS" -ge "$MAXWAIT" ]; then
    echo "ytdlgate: no slot within ${MAXWAIT}s (cap $LIMIT, slots $SLOTS) - giving up" >&2
    exit 124
  fi
done
exec "$@"
