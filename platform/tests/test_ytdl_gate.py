"""The yt-dlp concurrency gate: who may hold a token, and who must give it up.

`platform/ytdlgate.sh` is the only thing standing between every downloader in
this container (DrivePod's harvest, GrabbyTube's library, tunester's fetches) and
Google: one `yt-dlp` on PATH, one Google session per vault, so the cap is global
and shared (`MAX_CONCURRENT_YTDLP`, gen-conf hands the same value to all three).
The mechanism is a token bucket of `flock`able files under `/run/ytdl-slots`, and
the lock is held by the wrapper's fd 9 — inherited by yt-dlp, released when the
process family dies. That mechanism has exactly two failure modes, and on
2026-11-30 both happened at once:

- **A waiter outlived its caller.** Node's `exec` timeout and the hub's stall
  watchdog used to signal only their own direct child, so a wrapper that was
  QUEUING here was orphaned to init when its caller died, still queueing, holding
  nothing, invisible to everyone. Two wedged downloads froze both tokens; ~100
  orphaned waiters piled up behind them and every harvest scrape died at its own
  120 s deadline for 5.5 h (`grep -c "at the cap" /var/log/sup/drivepod-owner.err.log`
  = 49 623 in one rotation, 155 596 more in the rotated ones). Hence
  `trap 'exit 143' TERM INT HUP` — bash drops traps at `exec`, so it only covers
  the queueing phase, which is exactly the phase that must not outlive the caller.
- **An unbounded queue.** A cap of N with a stuck holder turns every caller into
  another waiter, and waiters are forks: the queue itself became the second
  failure. Hence `YTDGATE_MAX_WAIT_SECS` (default 1800) → exit 124 with a log line
  naming the cap, so a caller nobody will ever serve answers loudly.

These tests drive the REAL script with subprocesses in a tmpdir slot dir; the
slot-lock question is asked the way the gate asks it (`flock -n`).
"""
import os
import signal
import re
import subprocess
import time

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
PLATFORM = os.path.dirname(HERE)
REPO = os.path.dirname(PLATFORM)
GATE = os.path.join(PLATFORM, "ytdlgate.sh")

assert os.path.exists(GATE), f"gate script missing at {GATE}"


def env_for(tmp_path, cap="2", maxwait=None):
    env = dict(os.environ)
    env["YTDGATE_SLOTS_DIR"] = str(tmp_path / "slots")
    env["MAX_CONCURRENT_YTDLP"] = cap
    env.pop("YTDGATE_MAX_WAIT_SECS", None)
    if maxwait is not None:
        env["YTDGATE_MAX_WAIT_SECS"] = str(maxwait)
    return env


def lockable(slot_file):
    """True when nothing holds this slot — the same test the gate itself makes.

    The gate creates its slot directory before the first probe.  The test can
    run before that mkdir: flock then exits 66 because the directory is absent,
    which is NOT evidence that a token is held.  Create the directory first so
    the probe measures the lock, rather than the startup race.
    """
    slot_file.parent.mkdir(parents=True, exist_ok=True)
    return subprocess.run(
        ["flock", "-n", str(slot_file), "-c", "true"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ).returncode == 0


def wait_for(pred, timeout=10.0, interval=0.05):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if pred():
            return True
        time.sleep(interval)
    return False


def gated(env, *args):
    """Spawn a gated command in its OWN process group (what runInOwnGroup does)."""
    return subprocess.Popen(
        [GATE, *args], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        start_new_session=True,
    )


def held_count(tmp_path, cap):
    return sum(1 for i in range(int(cap)) if not lockable(tmp_path / "slots" / str(i)))


def test_gate_caps_concurrency_and_queues_the_rest(tmp_path):
    """N holders max; the N+1-th caller waits, it does not fail."""
    env = env_for(tmp_path, cap="2")
    holders = [gated(env, "sleep", "30") for _ in range(2)]
    try:
        assert wait_for(lambda: held_count(tmp_path, 2) == 2), "both tokens not held"

        third = gated(env, "sleep", "1")
        assert third.poll() is None, "caller ran while the cap was full"
        time.sleep(1.0)
        assert third.poll() is None, "caller ran despite the cap being full"

        for h in holders:
            os.killpg(os.getpgid(h.pid), signal.SIGKILL)
        # A freed token must be picked up by the waiter, not left idle.
        assert wait_for(lambda: third.poll() is not None, 15), "waiter never got a slot"
        out = third.stdout.read().decode()
        assert third.returncode == 0 and out == "", f"command did not run: {third.returncode} {out!r}"
    finally:
        for p in holders + [third]:
            if p.poll() is None:
                os.killpg(os.getpgid(p.pid), signal.SIGKILL)


def test_a_holder_releases_its_token_when_its_group_dies(tmp_path):
    """The lock is an inherited fd, so a GROUP kill releases the slot.

    This is the contract DrivePod's group-kill deadline and stall watchdog now
    rely on: reap the whole group and the token comes back immediately.
    """
    env = env_for(tmp_path, cap="2")
    p = gated(env, "sleep", "300")
    try:
        assert wait_for(lambda: held_count(tmp_path, 2) == 1), "token never taken"
        os.killpg(os.getpgid(p.pid), signal.SIGKILL)
        p.wait(timeout=10)
        assert wait_for(lambda: held_count(tmp_path, 2) == 0, 10), "slot stayed held after group kill"
    finally:
        if p.poll() is None:
            os.killpg(os.getpgid(p.pid), signal.SIGKILL)


def test_a_killed_caller_takes_its_queueing_wrapper_with_it(tmp_path, request):
    """A wrapper that is QUEUEING must die with its caller, not be orphaned to init.

    The 2026-11-30 pile-up was ~100 of these: every caller's own 120 s deadline
    fired, the wrappers that were queueing did not die with them, and each one kept
    queueing — holding nothing, invisible — while everyone behind it inherited the
    same frozen view. Probed in the container: `/bin/sh -c <command>` FORKS the
    command (dash), so a caller-side kill never reaches the gate wrapper at all; it
    is simply reparented. The command's own argv is the marker: a wrapper that
    gets its slot `exec`s the command, so its cmdline stops naming the gate — a
    live cmdline naming BOTH is, by construction, a queueing orphan.
    """
    env = env_for(tmp_path, cap="1")
    holder = gated(env, "sleep", "311")
    try:
        assert wait_for(lambda: held_count(tmp_path, 1) == 1), "holder never took the token"
        # stderr to a FILE so the wrapper's own account of what it saw survives the
        # failure (pytest's per-test capture stops before a leftover's later writes).
        err322 = tmp_path / "caller322.err"
        caller = subprocess.Popen(
            ["/bin/sh", "-c", f"{GATE} sleep 322"], env=env,
            stdout=subprocess.DEVNULL, stderr=open(err322, "wb"),
        )
        assert wait_for(lambda: bool(_queueing_wrappers("sleep 322")), 5), \
            "gate wrapper never started queueing"
        os.kill(caller.pid, signal.SIGKILL)  # what a caller-side deadline does
        caller.wait(timeout=10)
        gone = wait_for(lambda: not _queueing_wrappers("sleep 322"), 10)
        tail322 = err322.read_text(errors="replace").splitlines()[-6:]
        assert gone, (
            f"queueing wrapper(s) {[(p, _proc_ppid(p), _proc_state(p), _all_cmdlines().get(p, '?')[:60]) for p in _queueing_wrappers('sleep 322')]} "
            f"outlived caller {caller.pid} (holder {holder.pid}); wrapper stderr tail={tail322}"
        )
        assert held_count(tmp_path, 1) == 1, "the dying waiter disturbed the holder's token"
    finally:
        if holder.poll() is None:
            os.killpg(os.getpgid(holder.pid), signal.SIGKILL)


def test_a_signal_sent_straight_to_the_gate_ends_the_queue(tmp_path):
    """The other half: when the signal DOES land on the script, `trap 'exit 143'`
    must end the queue immediately (the trap is inert after `exec`, which is fine —
    a running download is not the thing that may not outlive its caller)."""
    env = env_for(tmp_path, cap="1")
    holder = gated(env, "sleep", "331")
    try:
        assert wait_for(lambda: held_count(tmp_path, 1) == 1), "holder never took the token"
        # stderr to a FILE, and wait for the queue message: the wrapper's cmdline
        # names the gate from the instant bash forks it, so polling the cmdline can
        # return before bash has installed the trap (measured: a TERM inside that
        # ~1 ms startup window dies by default disposition, rc -15, not 143).
        errfile = tmp_path / "waiter.err"
        with open(errfile, "wb") as errfh:
            waiter = subprocess.Popen(
                [GATE, "sleep", "342"], env=env, stdout=subprocess.DEVNULL, stderr=errfh,
                start_new_session=True,
            )
        assert wait_for(lambda: b"waiting for a slot" in errfile.read_bytes(), 5), "never queued"
        waiter.terminate()
        rc = waiter.wait(timeout=10)
        assert rc == 143, f"expected the trap's exit 143, got {rc}"
        assert not _queueing_wrappers("sleep 342"), "wrapper survived its own TERM"
        assert held_count(tmp_path, 1) == 1, "the dying waiter disturbed the holder's token"
    finally:
        if holder.poll() is None:
            os.killpg(os.getpgid(holder.pid), signal.SIGKILL)

def _proc_state(pid):
    try:
        with open(f"/proc/{pid}/stat") as fh:
            return fh.read().rsplit(")", 1)[1].split()[0]
    except (FileNotFoundError, ProcessLookupError):
        return "?"


def _proc_ppid(pid):
    try:
        with open(f"/proc/{pid}/stat") as fh:
            return int(fh.read().rsplit(")", 1)[1].split()[1])
    except (FileNotFoundError, ProcessLookupError):
        return None


def _all_cmdlines():
    """pid -> cmdline for every live process we can read (NULs flattened)."""
    out = {}
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/cmdline", "rb") as fh:
                cmd = fh.read().replace(b"\0", b" ").decode("utf-8", "replace")
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
        out[int(entry)] = cmd
    return out


def _queueing_wrappers(marker):
    """Pids still WAITING at the gate for the command `marker` names. A wrapper
    that got its slot has `exec`ed, so it no longer names the gate script; matching
    both strings therefore isolates queueing processes from running downloads (and
    from the holder, whose argv became `sleep …` on the way in)."""
    return sorted(p for p, c in _all_cmdlines().items() if "ytdlgate.sh" in c and marker in c)


def test_queue_has_a_ceiling_and_says_why(tmp_path):
    """A caller nobody will serve must fail LOUDLY, not hang (exit 124)."""
    env = env_for(tmp_path, cap="1", maxwait="1")
    holder = gated(env, "sleep", "300")
    try:
        assert wait_for(lambda: held_count(tmp_path, 1) == 1), "cap not saturated"
        waiter = subprocess.run(
            [GATE, "sleep", "1"], env=env, capture_output=True, timeout=30,
        )
        assert waiter.returncode == 124, f"expected the ceiling exit, got {waiter.returncode}"
        err = waiter.stderr.decode()
        assert "no slot within" in err and "cap 1" in err, err
    finally:
        if holder.poll() is None:
            os.killpg(os.getpgid(holder.pid), signal.SIGKILL)


def test_default_ceiling_is_generous_but_real(tmp_path):
    """The shipped default must be long enough for a healthy queue, finite, and
    overridable — a caller that never gets a slot should not outlive an hour."""
    env = env_for(tmp_path, cap="1", maxwait=None)
    holder = gated(env, "sleep", "300")
    try:
        assert wait_for(lambda: held_count(tmp_path, 1) == 1)
        # Prove the ceiling is what the doc claims (1800 s) by asking the script
        # itself, not by waiting 30 minutes.
        src = open(GATE).read()
        assert "${YTDGATE_MAX_WAIT_SECS:-1800}" in src, "default ceiling moved without a doc update"
        assert "trap 'exit 143' TERM INT HUP" in src, "waiter trap removed — the orphan fix is load-bearing"
        # The reparenting check is the half that catches an UN-SIGNALLED caller
        # death (dash forks this script, so a caller-side kill never reaches it),
        # and it must read OUR ppid from /proc/self/stat rather than probe the
        # recorded one with `kill -0 "$PPID"` — pid reuse makes a dead parent look
        # alive (that is how the old probe passed alone and failed under the full
        # suite's parallel load).
        assert "/proc/self/stat" in src, "parent-death check removed — dash never forwards the kill"
        assert '"$PPID"' in src, "reparenting comparison dropped"
    finally:
        if holder.poll() is None:
            os.killpg(os.getpgid(holder.pid), signal.SIGKILL)


def test_the_shipped_cap_default_is_one_number_everywhere(tmp_path):
    """`MAX_CONCURRENT_YTDLP` has THREE shipped defaults — `ytdlgate.sh`'s own
    fallback, gen-conf's `os.environ.get(..., "4")` (once for the tenants, once for
    the pool) and `.env.example`'s value — and they must say the SAME number. A
    drifted default is invisible until the bucket has two sizes: gen-conf's value is
    what every supervised program gets, the script's fallback only what a hand-run
    gate gets, and `.env.example` only what a box that never set the cap gets.

    The shipped number is 4, not 2: DrivePod alone puts 4 tab scrapes in flight per
    harvest round (`MAX_CONCURRENT_CHANNELS = 2` channels x the videos+streams tabs),
    so at 2 the queue and not the link was the steady-state cost — `at the cap` filled
    whole log rotations (49 797 lines in one 49 MB rotation on 2026-11-30).
    """
    gate_src = open(GATE).read()
    assert '${MAX_CONCURRENT_YTDLP:-4}' in gate_src, "the gate fallback moved"
    assert '|| LIMIT=4' in gate_src, "the garbage-value fallback drifted from the default"

    gen_src = open(os.path.join(PLATFORM, "gen-conf.py")).read()
    defaults = re.findall(
        r'"MAX_CONCURRENT_YTDLP": os\.environ\.get\("MAX_CONCURRENT_YTDLP", "(\d+)"\)', gen_src)
    assert len(defaults) == 2, f"gen-conf emits the cap {len(defaults)}x (tenants AND pool)"
    assert set(defaults) == {"4"}, f"gen-conf cap defaults {defaults} — every caller needs ONE bucket"

    example = os.path.join(REPO, ".env.example")
    if os.path.exists(example):  # not COPYed into the image: host/checkout run only
        assert re.search(r"^MAX_CONCURRENT_YTDLP=4$", open(example).read(), re.M), \
            ".env.example's cap differs from the code defaults"

    # And the default must be REAL: unset the cap and the gate has to build 4
    # tokens, run 4 holders and queue a 5th. Text assertions alone would also pass
    # on a script that parsed its own number wrong.
    env = dict(os.environ)
    env.pop("MAX_CONCURRENT_YTDLP", None)
    env["YTDGATE_SLOTS_DIR"] = str(tmp_path / "slots")
    holders = [gated(env, "sleep", "120") for _ in range(4)]
    fifth = None
    try:
        assert wait_for(lambda: all(p.poll() is None for p in holders), 15), \
            "a holder exited at the default cap — 4 tokens were not really available"
        fifth = gated(env, "sleep", "1")
        time.sleep(1.0)
        assert fifth.poll() is None, "the 5th caller ran with 4 default tokens busy"
    finally:
        for p in holders + ([fifth] if fifth else []):
            if p.poll() is None:
                os.killpg(os.getpgid(p.pid), signal.SIGKILL)


def test_gate_without_slots_dir_still_runs_the_command(tmp_path):
    """A gate that cannot build its bucket must not eat the command."""
    env = env_for(tmp_path, cap="2")
    os.makedirs(env["YTDGATE_SLOTS_DIR"], exist_ok=True)
    # Point it at a path that cannot be created (a file is in the way).
    env["YTDGATE_SLOTS_DIR"] = str(tmp_path / "blocked" / "slots")
    (tmp_path / "blocked").write_text("not a directory")
    res = subprocess.run([GATE, "echo", "ran-anyway"], env=env, capture_output=True, timeout=30)
    assert res.returncode == 0 and res.stdout.decode().strip() == "ran-anyway", \
        f"{res.returncode} {res.stdout!r} {res.stderr!r}"


def test_ytdlgated_is_the_same_gate_through_one_argv_word(tmp_path):
    """`ytdlgated <args>` == `ytdlgate.sh <real yt-dlp> <args>` (gen-conf hands
    callers this single path; a drift here silently uncaps one of the three)."""
    g = os.path.join(PLATFORM, "ytdlgated")
    assert os.path.exists(g)
    env = env_for(tmp_path, cap="1")
    env["PATH"] = f"{tmp_path}/bin:{os.environ['PATH']}"
    os.makedirs(tmp_path / "bin", exist_ok=True)
    fake = tmp_path / "bin" / "yt-dlp"
    # Honours --version (cheap identity check) and otherwise execs its arguments, so
    # `ytdlgated sleep 300` occupies a slot exactly as the real yt-dlp would.
    fake.write_text('#!/bin/sh\ncase "$1" in --version) echo gated-ran; exit 0;; esac\nexec "$@"\n')
    fake.chmod(0o755)

    res = subprocess.run([g, "--version"], env=env, capture_output=True, timeout=30)
    assert res.returncode == 0 and res.stdout.decode().strip() == "gated-ran", \
        f"{res.returncode} {res.stdout!r} {res.stderr!r}"

    # And it queues behind the cap like the script does.
    second = None
    holder = subprocess.Popen([g, "sleep", "300"], env=env, start_new_session=True)
    try:
        assert wait_for(lambda: held_count(tmp_path, 1) == 1), "wrapper never took the token"
        second = subprocess.Popen([g, "sleep", "1"], env=env, start_new_session=True)
        assert wait_for(lambda: second.poll() is None and held_count(tmp_path, 1) == 1, 5)
        time.sleep(1.0)
        assert second.poll() is None, "queued caller ran past the cap"
        os.killpg(os.getpgid(holder.pid), signal.SIGKILL)
        assert wait_for(lambda: second.poll() is not None, 15), "queued caller never ran"
    finally:
        for p in (holder, second):
            if p is not None and p.poll() is None:
                os.killpg(os.getpgid(p.pid), signal.SIGKILL)
