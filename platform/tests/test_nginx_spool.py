"""nginx's spool directories: who may write into them, and who keeps it true.

The bug this file exists for: `/var/lib/nginx/{body,proxy,fastcgi,uwsgi,scgi}` is
shared, first-write-wins state - nginx creates what is missing at 0700, chowns
every directory it FINDS to the worker user its conf names (at `nginx -t`, before
it serves anything), never lowers a mode, and never recurses. This image has two
worker users: `www-data` (the gateway, Debian's `user` line) and `nobody` (every
conf with no `user` line, which is what the platform harness writes). So running
the platform suite INSIDE the live container hands the gateway's spool
directories to a user whose worker cannot traverse them as, and nginx then cannot
create the file it spools a proxied body into: it logs `open() ... failed (13:
Permission denied) while reading upstream` AFTER `Content-Length` is already on
the wire, and stops the body short. A browser sees a truncated 206, and a media
element that re-requests the range spams `net::ERR_CONTENT_LENGTH_MISMATCH` - the
owner's report, on DrivePod's `/api/stream/<id>` mp3 reads.

Three layers, all locked here:

  1. the repair (`platform/nginxspool.py`) - the sticky bit on EVERY directory,
     modes only, idempotent, silent when there is nothing to say;
  2. the places that run it often enough to matter - the watchdog's loop and
     `hub reload`, both of which sit beside the `nginx -t` that does the damage;
  3. the harness rule that stops the suite from being the thing that damages the
     gateway at all: pin every temp path into the fixture's own tree.

The root-only, in-image tests reproduce the failure and its cure on a live nginx,
changing the MODES and nothing else - no restart, no conf change, no ownership
change. `platform/nginxspool.py` quotes those numbers.
"""
import grp
import http.client
import importlib
import os
import pathlib
import pwd
import re
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))     # …/platform/tests
REPO = os.path.dirname(os.path.dirname(HERE))         # repo root; /srv/stack
sys.path.insert(0, HERE)

import nginxspool                                                  # noqa: E402
from conftest import nginx_required                                # noqa: E402
# The served-gateway harness already solved "make a pytest tmpdir reachable by a
# worker that is not the test's user" and "get a free port"; reuse those rather
# than writing a second, weaker version of the traversal rule.
from test_gen_conf import _free_port, _nginx_temp_pins, _world_readable   # noqa: E402

BODY_SIZE = 8 * 1024 * 1024          # far bigger than the buffer set below
NOBODY = pwd.getpwnam("nobody")


# ------------------------------------------------------------------ fixtures
def claim(path, uid=None, gid=None, mode=0o700):
    """Put one directory into the shape nginx leaves its own directories in."""
    os.chmod(path, mode)
    if uid is not None:
        os.chown(path, uid, gid)


def spool_tree(root, uid=None, gid=None):
    """The five spool tops, plus slot directories under two of them.

    The damage shape: created by whoever got there first, at the 0700 nginx gives a
    directory it creates, owned by that user. Root is the only user that can hand a
    directory to `nobody`, so the tests that need the realistic ownership are
    root-only; the mode-only tests pass no uid.
    """
    root.mkdir(parents=True, exist_ok=True)
    os.chmod(root, 0o755)
    for name in nginxspool.TOPS:
        top = root / name
        top.mkdir(parents=True, exist_ok=True)
        claim(top, uid, gid)
    for rel in (("proxy", "00"), ("proxy", "00", "01"), ("body", "0f")):
        p = root.joinpath(*rel)
        p.mkdir(parents=True, exist_ok=True)
        claim(p, uid, gid)
    return root


def levels_tree(top, uid=None, gid=None):
    """EVERY directory nginx could pick for a temp file under `top`.

    Its default `levels` for a temp path is one hex component plus a two-hex
    component, so a body lands at `<top>/<1>/<2>/NNNNNNNNNN`, and nginx happily
    creates any missing leaf itself - as its own worker, at 0700, which is fine for
    that worker. Pre-creating all 4096 leaves as somebody ELSE'S is therefore the
    only way to make the failure deterministic instead of a coin-flip on where the
    filename hash happened to land. The live container reached this state by
    accident, one request at a time: 27 directories, all `nobody:0700`, every
    candidate in a request's retry budget denied.
    """
    for a in "0123456789abcdef":
        parent = top / a
        parent.mkdir(parents=True, exist_ok=True)
        claim(parent, uid, gid)
        for i in range(256):
            leaf = parent / f"{i:02x}"
            leaf.mkdir(exist_ok=True)
            claim(leaf, uid, gid)


def modes(root):
    """`{path relative to root: mode & 0o7777}` for every directory under it."""
    out = {}
    for dirpath, dirnames, _files in os.walk(root):
        out[os.path.relpath(dirpath, str(root))] = \
            os.stat(dirpath).st_mode & 0o7777
        del dirnames
    return out


class BigUpstream:
    """A stub origin: one deterministic `BODY_SIZE` body, no gzip, HTTP/1.0."""

    def __init__(self):
        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.0"

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", str(BODY_SIZE))
                self.end_headers()
                sent = 0
                while sent < BODY_SIZE:
                    chunk = bytes([48 + (sent // 1024) % 60]) * 4096
                    self.wfile.write(chunk)
                    sent += len(chunk)

            def log_message(self, *a):            # keep pytest's stdout clean
                pass

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def stop(self):
        self.srv.shutdown()


def worker_group(user: str) -> str:
    """The group name `user <name>` needs to be a VALID conf for that user.

    nginx does not derive it the way a shell would: with one argument it passes the
    USER's own name to `getgrnam()` (src/os/unix/ngx_user.c), so `user nobody;` dies
    at config time with `getgrnam("nobody") failed` in this image - `nobody`'s gid
    65534 belongs to the group named `nogroup`. Measured; it is also why the gateway
    (Debian's `user www-data;`) never hits it and why a `nobody` worker conf only
    works when the group is named. Asking `grp` keeps this honest if a base image
    ever renames the group, instead of hardcoding the answer this image gives.
    """
    return grp.getgrgid(pwd.getpwnam(user).pw_gid).gr_name


def spool_conf(tmp_path, spool_root, port, upstream_port, worker_user):
    """A serving conf whose proxied body MUST be spooled, into `spool_root`.

    Three things have to hold for this to be about spooling at all: buffers small
    enough that 8 MiB cannot stay in memory, a client slower than nginx can fill
    them (`drain_body` chunks and sleeps), and the temp paths naming the tree under
    examination. Each of the five is pinned INSIDE `http {` because `proxy_temp_path`
    is not a main-context directive - measured: `"proxy_temp_path" directive is not
    allowed here`. They are named for the default layout (`<root>/proxy`,
    `<root>/body`, …) so a relocated root has the same shape `heal()` walks in the
    container. `user <worker_user>;` is the point of the fixture: it is the
    directive that decides who nginx chowns the tree to.

    The `1 2` after each path is not decoration - it is the levels argument, and it
    is what puts the spool file where this test is about. Measured in this image
    (nginx 1.22.1, `--with-cc-opt` build, `nginx -V` shows the five defaults at
    `/var/lib/nginx/…`): with `proxy_temp_path /prec/q/proxy 1 2;` and a slow
    client, nginx creates `1/` then `1/00/` under the top as it spools; with the
    bare `proxy_temp_path /prec/q/proxy;` it creates NOTHING and the whole body
    arrives even when every directory in that tree belongs to another user and is
    0700. `ngx_create_temp_file()` (src/core/ngx_file.c) explains it: a levels-less
    temp path has `level[0] == 0`, so the file name is `<top>/NNNNNNNNNN` - the
    hashed `<h>/<hh>/` slot directories this whole test is about are never used,
    and a fixture built that way passes without ever testing the denial. The
    defaults nginx was compiled with carry `1 2`, which is why the live gateway
    hits the slot directories at all.
    """
    conf = tmp_path / "spool.conf"
    names = (("proxy", "proxy"), ("client_body", "body"), ("fastcgi", "fastcgi"),
             ("uwsgi", "uwsgi"), ("scgi", "scgi"))
    conf.write_text(
        f"user {worker_user} {worker_group(worker_user)};\n"
        f"pid {tmp_path}/spool.pid;\n"
        f"error_log {tmp_path}/spool-error.log crit;\n"
        "events { worker_connections 128; }\n"
        "http {\n"
        + "".join(f"  {n}_temp_path {spool_root / k} 1 2;\n" for n, k in names)
        + "  proxy_buffer_size 4k;\n"
          "  proxy_buffers 4 4k;\n"
          "  proxy_busy_buffers_size 8k;\n"
          "  default_type application/octet-stream;\n"
          f"  server {{ listen 127.0.0.1:{port};\n"
          f"    location / {{ proxy_pass http://127.0.0.1:{upstream_port}; }} }}\n"
          "}\n")
    return conf


def assert_spool_proof(conf, spool_root, port, upstream_port, worker_user):
    """Prove THIS fixture makes nginx spool before trusting it to prove anything.

    A body nginx never spooled touches none of these directories, so every test
    below would pass - including the two that are supposed to FAIL on a denied tree
    - on a conf that merely looks right. This harness has already been fooled that
    way by its own conf twice (an empty diff, a misread merge-file flag), and a
    levels-less `proxy_temp_path` fooled it a third time: the body arrived whole
    even with the whole tree owned by another user at 0700, because nginx was
    writing `<top>/NNNNNNNNNN` and never entered the `<h>/<hh>/` slot directories
    at all.

    The tell is the slot directories the WORKER creates, which is the one thing here
    that is both certain and observable afterwards. Measured in this image with the
    tree emptied of slots and the conf naming `www-data`: nginx created `proxy/1`
    then `proxy/1/00`, both `www-data:0700`, 0.1 s into the drain, and they were
    STILL THERE after the response completed. The spool FILE is not a usable tell -
    a 2 ms sampler walked the tree for the whole 4.2 s drain and saw the two
    directories on every pass and the file on none, and every run ended with zero
    files left under the top: nginx has unlinked it by the time the last byte is
    delivered, so "a file exists in the tree" is false for a perfectly healthy
    spooled response. With no slot directory present, nginx MUST mkdir its way to
    the leaf it hashes to, so demanding a worker-owned directory is demanding that
    it spooled.
    """
    spool = pathlib.Path(spool_root)
    worker_uid = pwd.getpwnam(worker_user).pw_uid
    for name in nginxspool.TOPS:            # empty slots: the mkdir becomes mandatory
        top = spool / name
        for child in sorted(top.iterdir()):
            shutil.rmtree(child) if child.is_dir() else child.unlink()
        os.chmod(top, 0o1777)
    nginx = start_spool_nginx(conf)
    try:
        assert nginx.poll() is None, "nginx refused the harness conf"
        body, headers = drain_body(port)
        assert int(headers.get("Content-Length", "0")) == BODY_SIZE, \
            "the proof run must declare the whole body; a denied tree is not proof"
        assert len(body) == BODY_SIZE, f"the proof run served {len(body)} B"
        made = [p for p in (spool / "proxy").rglob("*")
                if p.is_dir() and os.stat(p).st_uid == worker_uid]
        assert made, (
            f"nginx spooled NOTHING into {spool / 'proxy'} with this conf: the tree "
            "was emptied of slot directories and none were created, so a whole body "
            "here says nothing about these directories - check the levels argument "
            f"on the temp paths and the client pace in drain_body. Tree: "
            f"{[(str(p.relative_to(spool)), oct(os.stat(p).st_mode & 0o7777)) for p in (spool / 'proxy').rglob('*')]}")
    finally:
        nginx.terminate()
        nginx.wait(timeout=30)
        assert nginx.poll() is not None, \
            "the proof nginx outlived its fixture and still holds the tree"


def start_spool_nginx(conf):
    """Foreground nginx (`daemon off`), so teardown can actually reach it.

    Daemonized, the Popen child exits the instant it forks and the master carries on
    living under a different pid in a new session - which is how one suite run left
    eight nginxes behind, each one holding the shared temp directories.
    """
    return subprocess.Popen(["nginx", "-c", str(conf), "-g", "daemon off;"],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)


def drain_body(port, chunk=4096, pause=0.002, deadline_secs=180):
    """Read `GET /` slowly enough that nginx MUST spool; (body, headers) as sent.

    The per-chunk sleep is what forces the spool: 8k of busy buffers cannot outrun a
    client taking 2 ms per 4k, so the body goes to a temp file. A body nginx never
    spooled would prove nothing about these directories - a real trap here, since
    nginx's defaults (32 x 64k) carry 8 MiB in memory with a fast client. Reads use
    explicit sizes and go to EOF, so a truncated stream comes back SHORT instead of
    raising `IncompleteRead`: the shortness IS the finding, and it is compared
    against the `Content-Length` in the same response.
    """
    deadline = time.time() + deadline_secs
    last = None
    while time.time() < deadline:
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=60)
            conn.request("GET", "/")
            r = conn.getresponse()
            headers = dict(r.getheaders())
            got = bytearray()
            while True:
                b = r.read(chunk)
                if not b:
                    break
                got += b
                time.sleep(pause)
            conn.close()
            return bytes(got), headers
        except Exception as exc:                  # port not up yet
            last = exc
            time.sleep(0.1)
    raise AssertionError(f"harness nginx never answered: {last!r}")


# ------------------------------------------------------- repair semantics
def test_heal_repairs_every_directory_not_just_the_five_names(tmp_path):
    """Modes only, and EVERY directory in the tree.

    The denial comes from an ANCESTOR: a `0700` two-digit slot directory below a
    perfectly good top stops the worker cold, and nginx never lowers an existing
    directory's mode - so a repair that stopped at the five names would report
    success and leave the gateway broken. That half-measure is not hypothetical, it
    is what the measurements quoted in nginxspool.py recorded as "STILL 2 712 931".
    """
    root = tmp_path / "nginx"
    spool_tree(root)
    before = modes(root)
    # EVERY directory under the parent - tops AND slot dirs - in the damage
    # shape. The parent is 0755 by design (it is not what denies a worker, and
    # `heal()` is asserted below to leave it alone), so it is the one entry
    # excluded from this premise. Without excluding it the assertion would fail on
    # the fixture, not on the code.
    assert {v for k, v in before.items() if k != "."} == {0o700}, \
        "the fixture is not the damage shape"
    assert before["."] == 0o755

    changed = nginxspool.heal(str(root))
    after = modes(root)
    bad = {k: oct(v) for k, v in after.items()
           if k != "." and v != nginxspool.MODE}
    assert not bad, f"directories left unrepairable: {bad}"
    assert {os.path.relpath(p, str(root)) for p in changed} == \
           {k for k in before if k != "."}, \
        "heal must report every directory it changed, and only those"
    assert "." not in {os.path.relpath(p, str(root)) for p in changed}, \
        "the parent directory is not what denies a worker; leave it alone"


def test_heal_is_idempotent(tmp_path):
    """It runs every 10 s, so a second pass must find nothing and say nothing."""
    root = tmp_path / "nginx"
    spool_tree(root)
    assert nginxspool.heal(str(root))
    assert nginxspool.heal(str(root)) == []
    assert nginxspool.heal(str(root)) == []


def test_heal_reports_only_the_directories_that_needed_help(tmp_path):
    """So a repair line names the damage instead of listing a healthy tree."""
    root = tmp_path / "nginx"
    spool_tree(root)
    already = root / "body" / "0f"
    os.chmod(already, nginxspool.MODE)
    assert str(already) not in nginxspool.heal(str(root))
    assert os.stat(already).st_mode & 0o7777 == nginxspool.MODE


def test_a_lost_sticky_bit_is_repaired_even_under_a_looser_mode(tmp_path):
    """01777 exactly. A 0777 spool directory is not "fine": it lets one worker
    unlink another worker's in-flight spool file, which is the one thing nginx's own
    0700 exists to prevent."""
    root = tmp_path / "nginx"
    spool_tree(root)
    os.chmod(root / "proxy" / "00", 0o777)
    assert str(root / "proxy" / "00") in nginxspool.heal(str(root))
    assert os.stat(root / "proxy" / "00").st_mode & 0o7777 == nginxspool.MODE


def test_heal_creates_the_top_directories_nginx_will_not_create_for_it(tmp_path):
    """nginx creates only the LAST component of a temp path, so a missing top is a
    `mkdir() ... failed (2: No such file or directory)` at config time - a loud
    failure, and the one thing this repair must never introduce. Creating the five
    here is what keeps a half-restored tree startable.
    """
    root = tmp_path / "nginx"
    root.mkdir()
    os.chmod(root, 0o755)
    (root / "proxy").mkdir()
    os.chmod(root / "proxy", 0o700)

    changed = set(nginxspool.heal(str(root)))
    for name in nginxspool.TOPS:
        p = root / name
        assert p.is_dir(), f"{name} was not created"
        assert os.stat(p).st_mode & 0o7777 == nginxspool.MODE
        assert str(p) in changed, f"{name} was created but not reported"


def test_an_absent_tree_is_not_minted(tmp_path):
    """Nothing here uses the default spool paths until an nginx does, and the image
    pre-creates them; minting five directories for a container that starts no nginx
    would make every run of this script claim work it did not do."""
    root = tmp_path / "gone"
    assert nginxspool.heal(str(root)) == []
    assert not root.exists()


def test_directories_that_appear_after_a_heal_are_found_by_the_next_one(tmp_path):
    """nginx GROWS this tree while it runs, so the repair must be a re-scan and not a
    one-time install: the live gateway's wrong-owner directory appeared hours into
    the container's life, one hashed path at a time."""
    root = tmp_path / "nginx"
    spool_tree(root)
    nginxspool.heal(str(root))
    # A brand-new pair at BOTH levels, created the way nginx creates them: as the
    # worker user, owner-only. The one-digit parent counts too - it is an ancestor,
    # and a repair that only knew about directories that already existed when it
    # first ran would leave it denying everything below.
    parent = root / "proxy" / "6"
    late = parent / "06"
    late.mkdir(parents=True)
    claim(parent)
    claim(late)
    changed = nginxspool.heal(str(root))
    assert set(changed) == {str(parent), str(late)}, \
        f"the re-scan reported {changed}; it must find both new directories and " \
        "nothing else, the tree being otherwise repaired"
    assert os.stat(late).st_mode & 0o7777 == nginxspool.MODE
    assert os.stat(parent).st_mode & 0o7777 == nginxspool.MODE


def test_heal_touches_directories_only(tmp_path):
    """A spool FILE behind those directories belongs to the worker writing it, and
    its 0600 is not what denied anybody."""
    root = tmp_path / "nginx"
    spool_tree(root)
    f = root / "proxy" / "00" / "0000000001"
    f.write_bytes(b"x")
    os.chmod(f, 0o600)
    nginxspool.heal(str(root))
    assert os.stat(f).st_mode & 0o7777 == 0o600


def test_heal_survives_a_vanishing_directory(tmp_path):
    """The tree is created and deleted by other processes WHILE the scan walks it;
    nothing about it is stable, and a repair pass must not raise - it is called from
    a container's start-up path and from a supervision loop."""
    root = tmp_path / "nginx"
    spool_tree(root)
    doomed = root / "body" / "0f"
    os.rmdir(doomed)
    assert str(doomed) not in nginxspool.heal(str(root))
    assert os.stat(root / "body").st_mode & 0o7777 == nginxspool.MODE


def test_a_refused_chmod_is_reported_not_swallowed(tmp_path, monkeypatch):
    """A vanished directory is nothing to fix; a REFUSED chmod is a directory that
    is still there, still 0700, still denying the gateway its spool file. Reporting
    that as "nothing changed" is indistinguishable from a healthy tree, which is the
    same silence as the original bug - so `heal()` hands those paths back in
    `failed` and lets the caller say so.
    """
    root = tmp_path / "nginx"
    spool_tree(root)
    blocked = str(root / "proxy" / "00" / "01")
    real = os.chmod

    def refuse(path, mode):
        if str(path) == blocked:
            raise OSError(1, "Operation not permitted")
        real(path, mode)

    monkeypatch.setattr(os, "chmod", refuse)
    failed: list[str] = []
    changed = nginxspool.heal(str(root), failed)

    assert failed == [blocked], f"a refused chmod landed in neither list: {failed}"
    assert blocked not in changed, "the refused directory was reported as repaired"
    assert set(changed) == {str(root / n) for n in nginxspool.TOPS} | \
                           {str(root / "proxy" / "00"), str(root / "body" / "0f")}, \
        "one refusal must not cost the caller the directories it DID fix"
    assert os.stat(blocked).st_mode & 0o7777 == 0o700, "it really is still damaged"
    assert os.stat(root / "proxy" / "00").st_mode & 0o7777 == nginxspool.MODE
    # A caller that passes no list gets the same TOTAL behaviour, not an exception.
    assert nginxspool.heal(str(root)) == []


def test_the_tree_is_named_at_call_time_so_a_caller_can_repair_any_root(
        tmp_path, monkeypatch):
    """Both call sites run inside the container against `/var/lib/nginx`; a test (or
    a relocated deployment) must be able to point it elsewhere WITHOUT patching a
    frozen module constant - the failure mode this repo has been bitten by twice
    already (HUB_DATA_DIR, COOKIE_SESSION_STATE).
    """
    root = tmp_path / "nginx"
    spool_tree(root)
    monkeypatch.setenv("NGINX_SPOOL_ROOT", str(root))
    assert nginxspool.root() == str(root)
    assert nginxspool.heal()                       # no argument: reads the env
    assert os.stat(root / "proxy").st_mode & 0o7777 == nginxspool.MODE


def test_log_repair_is_silent_on_nothing_and_bounded_on_a_lot(capsys):
    """It runs every 10 s; a repair line must name the damage, not dump a tree."""
    nginxspool.log_repair([], lambda m: print(m))
    assert capsys.readouterr().out == ""

    lines = []
    nginxspool.log_repair([f"/var/lib/nginx/proxy/{i:02x}" for i in range(1, 8)],
                          lines.append)
    out = lines[0]
    assert "repaired 7 directories to 01777" in out
    assert "..." in out and out.count("proxy/") <= 4, \
        "the list must be truncated, not unlimited"

    lines.clear()
    nginxspool.log_repair(["/var/lib/nginx/proxy/00"], lines.append)
    assert "repaired 1 directory to 01777" in lines[0]
    assert "..." not in lines[0]

    # `failed` is the honest half, and it is only ever mentioned when something
    # actually failed: a healthy pass stays silent.
    lines.clear()
    nginxspool.log_repair([], lines.append, ["/var/lib/nginx/proxy/1"])
    assert len(lines) == 1, f"a refused directory logged {len(lines)} line(s): {lines}"
    assert "COULD NOT repair 1 directory (/var/lib/nginx/proxy/1)" in lines[0]
    assert "keep truncating proxied bodies" in lines[0], \
        "the line has to say what the refusal costs, not just that it happened"
    assert "another nginx had claimed them" not in lines[0], \
        "nothing was repaired, so it must not claim a repair"

    lines.clear()
    nginxspool.log_repair(["/var/lib/nginx/proxy/00"], lines.append,
                          ["/var/lib/nginx/body/0f"])
    assert len(lines) == 2, f"a partial repair logged {len(lines)} line(s): {lines}"
    assert "repaired 1 directory" in lines[0] and "COULD NOT" in lines[1]

    lines.clear()
    nginxspool.log_repair([], lines.append,
                          [f"/var/lib/nginx/proxy/{i:02x}" for i in range(1, 7)])
    out = lines[0]
    assert "COULD NOT repair 6 directories" in out
    assert "..." in out and out.count("proxy/") <= 4, f"unbounded: {out}"


def test_main_reports_which_of_its_three_states_it_found(tmp_path, monkeypatch,
                                                        capsys):
    """"repaired", "nothing to do" and "no tree here" are three different stories in
    a start-up log; printing one line for all three is unreadable at 03:00."""
    monkeypatch.setenv("NGINX_SPOOL_ROOT", str(tmp_path / "gone"))
    assert nginxspool.main() == 0
    assert "does not exist" in capsys.readouterr().out

    root = tmp_path / "nginx"
    spool_tree(root)
    monkeypatch.setenv("NGINX_SPOOL_ROOT", str(root))
    assert nginxspool.main() == 0
    out = capsys.readouterr().out
    assert "repaired" in out and "another nginx had claimed them" in out

    assert nginxspool.main() == 0
    out = capsys.readouterr().out
    assert "already 01777" in out
    assert "COULD NOT" not in out

    # A fourth state: the tree is there, nothing could be fixed, and the reason is
    # the mount. Exiting non-zero here would take the container down over a
    # read-only filesystem, so it is a loud line and a zero exit.
    blocked = root / "proxy" / "00"
    real = os.chmod

    def refuse(path, mode):
        if str(path) == str(blocked):
            raise OSError(30, "Read-only file system")
        real(path, mode)

    monkeypatch.setattr(os, "chmod", refuse)
    real(str(blocked), 0o700)
    assert nginxspool.main() == 0
    out = capsys.readouterr().out
    assert "COULD NOT repair" in out and str(blocked) in out, out
    assert "already 01777" not in out, \
        "a tree with a directory it could not chmod is not a healthy tree"


# --------------------------------------------------- the mechanism, measured
@nginx_required
@pytest.mark.skipif(os.geteuid() != 0,
                    reason="needs a worker user that is not the test's, and to "
                           "hand directories to `nobody`")
def test_the_spool_dirs_follow_the_user_of_whichever_conf_is_validated(tmp_path):
    """`nginx -t` is not a passive syntax check for these paths.

    The four shapes a rival nginx leaves behind, each validated by a conf naming the
    OTHER worker user: the owner always becomes that user, and the mode is always
    left exactly as found. So the modes are the only thing the container can hold on
    to, and they have to be right BEFORE any nginx runs - which is what the
    entrypoint and `hub reload` order assert.

    And nginx does not recurse: a slot directory the rival created is still the
    rival's afterwards, untouched - which is why the repair has to walk the tree AND
    run repeatedly instead of being a one-time install.
    """
    root = tmp_path / "nginx"
    root.mkdir()
    os.chmod(root, 0o755)
    _world_readable(tmp_path)
    for who, octal in (("root", "700"), ("root", "1777"),
                       ("nobody", "700"), ("nobody", "1777")):
        rival_uid = NOBODY.pw_uid if who == "nobody" else 0
        rival_gid = NOBODY.pw_gid if who == "nobody" else 0
        user = "www-data" if who == "nobody" else "nobody"
        for name in nginxspool.TOPS:
            top = root / name
            top.mkdir(parents=True, exist_ok=True)
            claim(top, rival_uid, rival_gid, int(octal, 8))
        # A slot directory the rival made, sitting under the tops about to be
        # validated: this is what a later `nginx -t` must NOT reach.
        nested = root / "proxy" / "00" / "01"
        nested.mkdir(parents=True, exist_ok=True)
        claim(nested, rival_uid, rival_gid, 0o700)

        conf = spool_conf(tmp_path, root, _free_port(), _free_port(), user)
        r = subprocess.run(["nginx", "-t", "-c", str(conf)],
                           capture_output=True, text=True)
        assert r.returncode == 0, f"{who}:{octal}: {r.stderr}"
        for name in nginxspool.TOPS:
            st = os.stat(root / name)
            assert pwd.getpwuid(st.st_uid).pw_name == user, \
                f"{who}:{octal}: `nginx -t` left {name} owned by " \
                f"{pwd.getpwuid(st.st_uid).pw_name}, not the conf's worker"
            assert st.st_mode & 0o7777 == int(octal, 8), \
                f"{who}:{octal}: nginx changed an existing mode; the modes are " \
                "ours to set and nginx's to leave alone"
        st = os.stat(nested)
        assert pwd.getpwuid(st.st_uid).pw_name != user, \
            f"{who}:{octal}: `nginx -t` reached INTO a nested slot directory; the " \
            "claim above that it does not is what makes a persistent, tree-walking " \
            "repair necessary"
        assert st.st_mode & 0o7777 == 0o700


# ------------------------------------------------------------ the failure
@nginx_required
@pytest.mark.skipif(os.geteuid() != 0,
                    reason="needs a worker user that is not the test's, and to "
                           "hand directories to `nobody`")
def test_a_foreign_spool_tree_truncates_the_body_and_the_sticky_bit_cures_it(
        tmp_path):
    """The owner's report, reproduced and then cured by MODES ALONE.

    One nginx, one conf, one running master. The tree was created and claimed by
    `nobody` at 0700 - the state the platform suite left the gateway in - with EVERY
    candidate directory present so nginx's retry budget cannot rescue it (which is
    how the live container ended up). The worker is `www-data`, so it cannot create
    its spool file: the first request arrives SHORT, carrying a `Content-Length` it
    cannot honour, with the crit line naming a spool path. Then `heal()` chmods the
    tree - no restart, no conf edit, owner still `nobody` - and the next request is
    whole. Same nginx, same conf, same origin, same buffers.
    """
    spool = tmp_path / "nginx"
    spool_tree(spool, NOBODY.pw_uid, NOBODY.pw_gid)
    levels_tree(spool / "proxy", NOBODY.pw_uid, NOBODY.pw_gid)
    _world_readable(tmp_path)
    port = _free_port()
    up = BigUpstream()
    conf = spool_conf(tmp_path, spool, port, up.port, "www-data")
    errlog = tmp_path / "spool-error.log"
    errlog.unlink(missing_ok=True)
    nginx = start_spool_nginx(conf)
    try:
        assert nginx.poll() is None, "nginx refused the harness conf"
        body, headers = drain_body(port)
        assert "Content-Length" in headers, \
            "no declared length to mismatch against; the fixture is wrong"
        declared = int(headers["Content-Length"])
        assert declared == BODY_SIZE, f"the gateway declared {declared} B"
        assert len(body) < BODY_SIZE, (
            f"a worker that cannot write its spool file served all {len(body)} of "
            "the body - so nginx never had to spool, and this fixture proves "
            "nothing about these directories")
        err = errlog.read_text()
        assert "Permission denied" in err, f"no denial logged: {err!r}"
        assert "while reading upstream" in err, \
            f"the denial is not the upstream-body shape: {err!r}"
        assert str(spool / "proxy") in err, \
            f"the denial did not name the spool tree: {err!r}"

        healed = nginxspool.heal(str(spool))
        assert healed, "heal found nothing to do in a tree that just failed"
        assert any(pwd.getpwuid(os.stat(p).st_uid).pw_name == "nobody"
                   for p in healed), \
            "the repair must work WITHOUT taking ownership: this container is not " \
            "the only nginx that uses the tree"

        body2, _ = drain_body(port)
        assert len(body2) == BODY_SIZE, \
            f"after the repair the body still stopped at {len(body2)} B"
        assert body2[:len(body)] == body, \
            "the truncated first run must be a prefix of the whole body"
        assert nginx.poll() is None, "nginx died between the two requests"
    finally:
        nginx.terminate()
        nginx.wait(timeout=30)
        up.stop()
        assert nginx.poll() is not None, \
            "the harness nginx outlived its test and would still hold the tree"


@nginx_required
@pytest.mark.skipif(os.geteuid() != 0,
                    reason="needs a worker user that is not the test's, and to "
                           "hand directories to `nobody`")
def test_a_sticky_tree_serves_a_whole_body_to_a_worker_that_owns_none_of_it(
        tmp_path):
    """The other half of the pair, and the steady state the repair leaves behind:
    01777 is enough on its own, with the ownership left exactly as a rival left it,
    and with the worker still creating its OWN slot directories inside directories it
    cannot claim.

    The handover has to land AFTER this nginx is serving, and that ordering is the
    test. A nginx chowns every spool directory it FINDS to the user its own conf
    names, at its own start - measured above in
    `test_the_spool_dirs_follow_the_user_of_whichever_conf_is_validated` - so a tree
    handed to `nobody` before the gateway starts is simply the gateway's own tree
    before it has served a byte, and asserting afterwards that it stayed `nobody`
    fails on the start-up chown, not on anything interesting. What the live container
    actually did was lose the directories from UNDER a running gateway: a hand-run
    `pytest` inside the container chowned them to `nobody` while the `www-data`
    gateway was serving, and a running nginx never re-chowns mid-session. That is the
    state this test reproduces.

    So: warm up with one whole read (the gateway is demonstrably past its init and
    the tops are its own), hand the five tops to `nobody:01777` WHILE it runs, empty
    `proxy`'s slot directories so a mkdir is MANDATORY rather than a 1-in-4096
    coincidence about where the file name hashed, then read again. Measured in this
    image: whole 8 388 608 B, an empty crit log, a fresh `proxy/…` slot directory made
    as `www-data:0700` inside a top it does not own, and all five tops still
    `nobody:01777` when the response finished.
    """
    spool = tmp_path / "nginx"
    spool_tree(spool, NOBODY.pw_uid, NOBODY.pw_gid)
    assert nginxspool.heal(str(spool))
    _world_readable(tmp_path)
    port = _free_port()
    up = BigUpstream()
    conf = spool_conf(tmp_path, spool, port, up.port, "www-data")
    assert_spool_proof(conf, spool, port, up.port, "www-data")
    errlog = tmp_path / "spool-error.log"
    errlog.unlink(missing_ok=True)
    nginx = start_spool_nginx(conf)
    try:
        assert nginx.poll() is None, "nginx refused the harness conf"
        warm, _ = drain_body(port)
        assert len(warm) == BODY_SIZE, \
            f"the warm-up read served {len(warm)} B; this nginx is not serving whole, " \
            "so the handover below would prove nothing"
        # The rival takes the tree from under a serving gateway: modes stay 01777 (the
        # repair's whole point is that modes are what we control), ownership changes.
        for name in nginxspool.TOPS:
            claim(spool / name, NOBODY.pw_uid, NOBODY.pw_gid, nginxspool.MODE)
        for child in sorted((spool / "proxy").iterdir()):
            shutil.rmtree(child) if child.is_dir() else child.unlink()
        body, _ = drain_body(port)
        assert len(body) == BODY_SIZE, \
            f"a worker owning none of these directories served {len(body)} B"
        assert errlog.read_text() == "", \
            "a body served whole must not have logged a crit line"
        made = [p for p in (spool / "proxy").rglob("*")
                if p.is_dir() and os.stat(p).st_uid == pwd.getpwnam("www-data").pw_uid]
        assert made, (
            "the worker created no slot directory under a top it does not own, so it "
            "never wrote a spool file here and this run tested nothing")
        assert all(p.stat().st_mode & 0o7777 == 0o700 for p in made), \
            f"a worker-made slot directory is not the 0700 nginx gives its own: {made}"
        # The claim is the deterministic pair: the whole body arrived, and it arrived
        # while the gateway was writing behind ancestors that had just become another
        # user's. The repair changed modes and never ownership, and nothing that ran
        # afterwards took the tops back.
        for name in nginxspool.TOPS:
            st = os.stat(spool / name)
            assert pwd.getpwuid(st.st_uid).pw_name == "nobody", \
                f"{name} changed owner while the gateway was serving"
            assert st.st_mode & 0o7777 == nginxspool.MODE, \
                f"{name} lost the sticky bit mid-session"
    finally:
        nginx.terminate()
        nginx.wait(timeout=30)
        up.stop()
        assert nginx.poll() is not None, \
            "the harness nginx outlived its test and would still hold the tree"


# --------------------------------------------------------------- call sites
def test_the_entrypoint_repairs_the_tree_before_the_first_nginx():
    """`nginx -t` chowns what it finds, so the modes have to be right by the time it
    looks: the ORDER is the assertion, not the presence of a chmod.

    Comments are dropped first. This script's own header sentence "nginx must pass
    `nginx -t` before supervisord" is a COMMENT that mentions `nginx -t`, so
    comparing raw text made that sentence the gateway's first nginx: the test then
    failed on a correct script, and would have passed on one that repaired nothing
    at all because the comment's `nginx -t` still came after nothing.
    """
    text = pathlib.Path(REPO, "platform", "entrypoint.sh").read_text()
    code = "\n".join(ln for ln in text.splitlines()
                     if not ln.lstrip().startswith("#"))
    for needle in ("nginxspool.py", "nginx -t"):
        assert needle in code, \
            f"{needle!r} is not a runnable line here: " \
            f"{[ln for ln in code.splitlines() if 'nginx' in ln]}"
    assert code.index("nginxspool.py") < code.index("nginx -t"), \
        "the repair runs after the gateway's first nginx, which is too late for it " \
        "to matter"
    assert "install -d -m 01777 /var/lib/nginx" not in code, \
        "the chmod logic lives in nginxspool.py; a bash copy beside it is a second " \
        "opinion about the mode, and the two would drift"


def test_the_image_ships_the_module_the_entrypoint_calls_and_starts_the_tops_sticky():
    """`COPY platform ./platform` is what makes the entrypoint's call resolvable at
    run time; the `install -d -m 01777` line is what makes a FRESH container need no
    repair at all, because nginx's own 0700 would otherwise land first."""
    dockerfile = pathlib.Path(REPO, "Dockerfile")
    if not dockerfile.exists():
        pytest.skip("the runtime image does not copy its Dockerfile")
    text = dockerfile.read_text()
    assert "COPY platform ./platform" in text, \
        "the entrypoint calls a module the image never copied"
    for name in nginxspool.TOPS:
        assert f"/var/lib/nginx/{name}" in text, f"{name} is not pre-created"
    assert "install -d -m 01777 /var/lib/nginx" in text


def test_the_image_makes_the_entrypoint_executable_before_it_is_the_entrypoint():
    """The exec bit must come from the Dockerfile, not from the working tree.

    This repo sets `core.fileMode=false` and tracks `platform/entrypoint.sh` as
    100644, so the only thing that ever made the image's `/entrypoint.sh` runnable
    was the +x sitting on the host file - invisible, and one `chmod 644` away from
    a container that cannot start. It happened on the commit that fixed the spool
    directories: the modes were tidied to match the index, `COPY` landed a 644 file,
    and `docker compose up` died with
    `exec: "/entrypoint.sh": permission denied` in container init. A `chmod +x` in
    the build stage does not survive either - it applies before this `COPY`
    overwrites the destination with the source's mode.
    """
    dockerfile = pathlib.Path(REPO, "Dockerfile")
    if not dockerfile.exists():
        pytest.skip("the runtime image does not copy its Dockerfile")
    text = dockerfile.read_text()
    copy = text.index("COPY platform/entrypoint.sh /entrypoint.sh")
    entry = text.index('ENTRYPOINT ["/entrypoint.sh"]')
    between = text[copy:entry]
    chmods = [ln.strip() for ln in between.splitlines()
              if ln.strip().startswith("RUN chmod") and "/entrypoint.sh" in ln]
    assert chmods, \
        "nothing between the COPY and the ENTRYPOINT gives the file its exec bit: " \
        f"{[ln for ln in between.splitlines() if ln.strip()][:4]}"
    assert any(re.search(r"\b[0-7]*7[0-7]{2}\b", ln) or "+x" in ln for ln in chmods), \
        f"the chmod does not set an exec bit: {chmods}"


def test_hub_reload_repairs_the_tree_before_it_validates_the_gateway(
        tmp_path, monkeypatch, clean_env, reload_modules, capsys):
    """`hub reload` runs the gateway's `nginx -t` AND the reload that starts the
    worker which has to use those directories, so it is one of the ways this
    container claims the tree - and it must repair before it claims."""
    data = tmp_path / "data"
    data.mkdir()
    monkeypatch.setenv("HUB_DATA_DIR", str(data))
    monkeypatch.setenv("HUB_OWNER_PASSWORD", "testpassw0rd")
    hub = reload_modules("hubdb", "hub")[1]

    root = tmp_path / "nginx"
    spool_tree(root)
    monkeypatch.setenv("NGINX_SPOOL_ROOT", str(root))

    calls = []

    class FakeRun:
        def run(self, argv, **kw):
            calls.append([str(a) for a in argv])
            return subprocess.CompletedProcess(argv, 0, "ok", "")

    monkeypatch.setattr(hub, "subprocess", FakeRun())
    monkeypatch.setattr(sys, "argv", ["hub", "reload"])
    assert hub.main() == 0

    assert any(str(a).endswith("gen-conf.py") for a in calls[0]), \
        f"gen-conf is not the first thing reload runs: {calls[0]}"
    nginx_calls = [c[1:] for c in calls if c[0] == "nginx"]
    assert nginx_calls == [["-t"], ["-s", "reload"]], \
        "reload must validate before it reloads, and the repair must come before " \
        "both of them"
    after = modes(root)
    assert {v for k, v in after.items() if k != "."} == {nginxspool.MODE}, \
        f"reload left { {k: oct(v) for k, v in after.items()} }"
    err = capsys.readouterr().err
    assert "nginx spool dirs" in err, f"reload never said what it repaired: {err}"


def test_hub_reload_says_nothing_about_the_spools_when_there_is_nothing_to_repair(
        tmp_path, monkeypatch, clean_env, reload_modules, capsys):
    """`hub reload` is a command a human runs and reads; a line about a tree it did
    not have to touch is noise."""
    root = tmp_path / "nginx"
    spool_tree(root)
    nginxspool.heal(str(root))
    data = tmp_path / "data"
    data.mkdir()
    monkeypatch.setenv("HUB_DATA_DIR", str(data))
    monkeypatch.setenv("HUB_OWNER_PASSWORD", "testpassw0rd")
    monkeypatch.setenv("NGINX_SPOOL_ROOT", str(root))
    hub = reload_modules("hubdb", "hub")[1]

    class FakeRun:
        def run(self, argv, **kw):
            return subprocess.CompletedProcess(argv, 0, "ok", "")

    monkeypatch.setattr(hub, "subprocess", FakeRun())
    monkeypatch.setattr(sys, "argv", ["hub", "reload"])
    assert hub.main() == 0
    assert "nginx spool dirs" not in capsys.readouterr().err


def test_a_failed_nginx_t_still_leaves_the_tree_repaired(tmp_path, monkeypatch,
                                                         clean_env,
                                                         reload_modules):
    """Repair and validation are independent duties. A partitions.json edit that
    nginx rejects keeps the OLD gateway config serving, and that config's worker
    needs these directories right now - so the repair must not be conditional on the
    new config being good."""
    data = tmp_path / "data"
    data.mkdir()
    monkeypatch.setenv("HUB_DATA_DIR", str(data))
    monkeypatch.setenv("HUB_OWNER_PASSWORD", "testpassw0rd")
    hub = reload_modules("hubdb", "hub")[1]
    root = tmp_path / "nginx"
    spool_tree(root)
    monkeypatch.setenv("NGINX_SPOOL_ROOT", str(root))

    class FakeRun:
        def run(self, argv, **kw):
            code = 1 if [str(a) for a in argv][:2] == ["nginx", "-t"] else 0
            return subprocess.CompletedProcess(argv, code, "", "bad config")

    monkeypatch.setattr(hub, "subprocess", FakeRun())
    monkeypatch.setattr(sys, "argv", ["hub", "reload"])
    assert hub.main() == 1
    after = modes(root)
    assert {v for k, v in after.items() if k != "."} == {nginxspool.MODE}


def test_the_watchdog_repairs_the_tree_on_every_pass(tmp_path, monkeypatch):
    """The watchdog is the only thing in this container that runs often enough to
    notice a hand-run nginx having taken the tree, so this belongs in its loop: a
    start-up-only repair is exactly what left the live gateway broken for hours."""
    wd = importlib.import_module("watchdog")
    root = tmp_path / "nginx"
    spool_tree(root)
    monkeypatch.setenv("NGINX_SPOOL_ROOT", str(root))

    lines = []
    monkeypatch.setattr(wd, "log", lines.append)

    class Stop(Exception):
        pass

    passes = []

    def registry_hash():
        passes.append(1)
        raise Stop()

    monkeypatch.setattr(wd, "registry_hash", registry_hash)
    with pytest.raises(Stop):
        wd.main()
    assert len(passes) == 1, "the repair must run before the registry is read"
    assert any("nginx spool dirs" in l for l in lines), \
        f"the loop healed nothing: {lines}"
    after = modes(root)
    assert {v for k, v in after.items() if k != "."} == {nginxspool.MODE}


def test_the_watchdogs_repair_is_quiet_on_a_healthy_tree(tmp_path, monkeypatch):
    """It runs every 10 s. A line per pass would be the spam this repo already had to
    strip out of the parked exporter's log: a line that fires on every pass is a line
    nobody reads when it finally means something."""
    wd = importlib.import_module("watchdog")
    root = tmp_path / "nginx"
    spool_tree(root)
    nginxspool.heal(str(root))
    monkeypatch.setenv("NGINX_SPOOL_ROOT", str(root))
    lines = []
    monkeypatch.setattr(wd, "log", lines.append)
    wd.heal_spools()
    assert lines == []


def test_the_callers_say_which_directories_they_could_not_fix(tmp_path, monkeypatch,
                                                              clean_env, capsys,
                                                              reload_modules):
    """Both callers print through `log_repair`, and both are places a human looks
    when Range reads go on truncating: the watchdog's log and `hub reload`'s stderr.
    A blocked chmod reported as "nothing to do" is the silence that makes an owner
    hunt for a bug the repair already found and could not fix, so the refusal has to
    come back NAMED, with its path.
    """
    root = tmp_path / "nginx"
    spool_tree(root)
    blocked = str(root / "body" / "0f")
    real = os.chmod

    def refuse(path, mode):
        if str(path) == blocked:
            raise OSError(13, "Permission denied")     # as from a bad mount
        real(path, mode)

    monkeypatch.setattr(os, "chmod", refuse)
    monkeypatch.setenv("NGINX_SPOOL_ROOT", str(root))

    wd = importlib.import_module("watchdog")
    lines = []
    monkeypatch.setattr(wd, "log", lines.append)
    wd.heal_spools()
    assert any("COULD NOT repair" in l and blocked in l for l in lines), \
        f"a blocked chmod left the watchdog silent about it: {lines}"

    (tmp_path / "data").mkdir()
    monkeypatch.setenv("HUB_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("HUB_OWNER_PASSWORD", "testpassw0rd")
    hub = reload_modules("hubdb", "hub")[1]

    class FakeRun:
        def run(self, argv, **kw):
            return subprocess.CompletedProcess(argv, 0, "ok", "")

    monkeypatch.setattr(hub, "subprocess", FakeRun())
    monkeypatch.setattr(sys, "argv", ["hub", "reload"])
    assert hub.main() == 0
    err = capsys.readouterr().err
    assert "COULD NOT repair" in err and blocked in err, \
        f"`hub reload` reported a tree it could not repair as a tree it repaired: " \
        f"{err!r}"
    assert os.stat(blocked).st_mode & 0o7777 == 0o700, \
        "the refusal was a fiction; the directory really was left damaged"


# ------------------------------------------------- the harness root cause
# Both files are read as TEXT here: the point is what the harness DOES, and a
# fixture that silently stops pinning (or daemonizes, or forgets to reap) is a
# text change, not a behavioural one. The parse helpers below make that reading
# structural rather than "does this substring appear somewhere".
GEN_CONF_TEST = pathlib.Path(REPO, "platform", "tests", "test_gen_conf.py")

# Search needles, each built from two pieces. Written WHOLE, a needle is present in
# the text of any file that searches for it, and these scans count every occurrence
# - a comment quoting a needle would be counted as one more harness fixture and the
# "exactly one nginx per harness" assertion would fail on its own documentation.
NGINX_SPAWN = '["nginx", ' '"-c"'
GATEWAY_PIN_CALL = '_nginx_temp_' 'pins(tmp_path)}"'
SPOOL_PIN_LINE = "_temp_path {spool_root " "/ k}"


def _every(text, needle):
    """Every offset of `needle` in `text`, ascending."""
    out, at = [], 0
    while True:
        at = text.find(needle, at)
        if at < 0:
            return out
        out.append(at)
        at += 1


def _lines(text):
    """`[(offset, line)]` for every line, newline stripped.

    Offsets matter: the assertions below are about WHERE a directive is emitted,
    so a plain `splitlines()` throws away the only information that answers that.
    """
    out, at = [], 0
    while at < len(text):
        nl = text.find("\n", at)
        nl = len(text) if nl < 0 else nl
        out.append((at, text[at:nl]))
        at = nl + 1
    return out


def _statement(text, at):
    """The whole statement containing offset `at`, brackets balanced.

    Line-based scanning is what made the previous version of these tests wrong:
    the harness nginx spawn is a THREE-line call, so a filter over single lines
    reported "no harness nginx spawn found" for a file that had one. Depth is
    counted from the START of the line - not from `at`, which is already inside
    `Popen(` - so the depth reaches zero exactly at the statement's end.
    """
    start = text.rindex("\n", 0, at) + 1
    depth, i = 0, start
    while i < len(text):
        c = text[i]
        if c in "([{":
            depth += 1
        elif c in ")]}":
            depth -= 1
        elif c == "\n" and depth == 0:
            break
        i += 1
    return text[start:i]


def _enclosing_def(text, at):
    """The text of the `def` block containing offset `at` ("" at module level).

    The ENCLOSING block, not the innermost one: the gateway harness calls its
    pidfile assertion from a `def stop()` nested inside `def _serve()`, and what
    must not regress is that `_serve` reaps the nginx it spawned.
    """
    best, indent = None, 0
    for off, line in _lines(text):
        if off > at:
            break
        stripped = line.lstrip()
        if stripped.startswith("def "):
            best, indent = off, len(line) - len(stripped)
    if best is None:
        return ""
    head_end = text.find("\n", best)
    head_end = len(text) if head_end < 0 else head_end
    body = []
    for off, line in _lines(text):
        if off <= best:
            continue
        if line.strip() and (len(line) - len(line.lstrip())) <= indent:
            break
        body.append(line)
    return "\n".join([text[best:head_end]] + body)


def _nginx_temp_pins_lines():
    """The pin lines the harness helper emits, WITHOUT calling it on a real tree.

    `_nginx_temp_pins` is pure string building - it never touches the path it is
    given - so a sentinel path is enough to ask what it would put in a conf. An
    earlier version of this test read the helper's SOURCE between two `def`s and
    asserted substrings on it, which passed on a helper whose five directives were
    built by a generator (the substrings appear in the generator's `for` tuple, not
    in any emitted line) and failed the moment that generator moved.
    """
    sentinel = pathlib.Path("/harness-tree")
    lines = _nginx_temp_pins(sentinel)
    assert "_temp_path" in lines
    return lines, str(sentinel)


def test_the_harness_pins_every_nginx_temp_path_into_its_own_tree():
    """The suite must not be able to damage the gateway it is testing beside.

    The harness confs have no `user` line, so their workers are `nobody`; left on the
    Debian default paths, one `nginx -t` inside the live container re-chowns the
    gateway's five spool directories to a user its worker cannot traverse as. Measured
    in this image with exactly that conf (no `user` line, the five tops handed over at
    root:0700): after `nginx -t` all five read `65534:700`; the same run with
    `user www-data www-data;` gave `33:700`. Pinning all five into the fixture's own
    tree is what makes a suite run touch only what it was handed - the ROOT-CAUSE fix,
    with the repair above the safety net for everything that is not this suite.
    """
    lines, sentinel = _nginx_temp_pins_lines()
    for name in ("proxy", "client_body", "fastcgi", "uwsgi", "scgi"):
        directive = f"{name}_temp_path "
        hits = [line for line in lines.splitlines() if directive in line]
        assert len(hits) == 1, f"{directive} emitted {len(hits)} time(s): {hits}"
        assert sentinel in hits[0], \
            f"{name} is pinned outside the harness tree: {hits[0]!r}"
        assert hits[0].rstrip().endswith(" 1 2;"), \
            f"{name}_temp_path lost the levels argument; without it nginx writes the " \
            "temp file straight into the top and the hashed slot directories this " \
            f"suite is about are never used: {hits[0]!r}"
    assert "user " not in lines, \
        "the pin helper must not emit a `user` line: leaving it unset is what makes " \
        "the harness's workers `nobody`, which is the fact this test documents"
    n = GEN_CONF_TEST.read_text().count(GATEWAY_PIN_CALL)
    assert n == 2, f"the pins are embedded in {n} conf body(ies): the harness writes " \
                   "exactly two confs (the validation master and the serving master) " \
                   "and BOTH need them - a conf built without them is a suite run " \
                   "back on the gateway's directories"


def test_the_pins_sit_where_nginx_accepts_them():
    """`proxy_temp_path` is an http-level directive: emitted at the main context
    nginx dies with `"proxy_temp_path" directive is not allowed here` (measured), and
    a fixture whose nginx will not start tests NOTHING - the same
    opposite-of-success trap this repo has already been caught in twice, with empty
    diff output and a swallowed merge-file flag.

    Both harness confs AND this suite's own serving fixture are checked, because the
    fixture is the one whose whole point is a spooled body. A conf's block is read as
    the text between ITS OWN `conf.write_text(` and the pins inside it, so a pin that
    drifted above `events {` is judged in the context it would actually break in.
    """
    checked = 0
    for label, text, needle in (("gateway harness", GEN_CONF_TEST.read_text(),
                                 GATEWAY_PIN_CALL),
                                ("spool fixture", pathlib.Path(__file__).read_text(),
                                 SPOOL_PIN_LINE)):
        writes = _every(text, "conf.write_text(")
        for at in _every(text, needle):
            starts = [w for w in writes if w < at]
            assert starts, f"{label}: pins with no conf being written around them"
            block = text[max(starts):at]
            assert "http {" in block, \
                f"{label}: pins outside any http block: {block[:160]!r}"
            assert block.index("events {") < block.index("http {"), \
                f"{label}: pins emitted at the MAIN context - nginx rejects the conf " \
                f"outright, and a fixture that will not start tests nothing: " \
                f"{block[:160]!r}"
            checked += 1
    assert checked == 3, \
        f"{checked} conf(s) carry the pins; the gateway harness writes two (the " \
        "validation master and the serving master) and the spool fixture one"


def test_the_pins_are_not_in_the_shared_gateway_snippet():
    """Both harness confs `include nginx/platform.conf`, and a `proxy_temp_path` in
    the included file AND in the master conf is a fatal `"proxy_temp_path" directive
    is duplicate` (measured) - so the pin belongs in exactly one of them, and it is
    the master conf that a suite run brings into effect.
    """
    text = pathlib.Path(REPO, "nginx", "platform.conf").read_text()
    assert "temp_path" not in text, \
        "a pin here collides with the harness master conf's pin"


def test_the_harness_kills_the_nginx_it_started():
    """A leaked harness nginx is silent damage twice over: it holds a port forever,
    and it is the process holding the shared temp directories. Daemonized, the Popen
    child exits at the fork and nothing in teardown can reach the master - which is
    how one suite run left eight nginxes alive.

    So, per spawn site in BOTH harness files: `-g daemon off;`, plus code that asks
    whether the nginx actually died. A `daemon off` Popen nobody checks is exactly
    how the spool suite ran for a week: the fix was in the file and nothing enforced
    that it stayed.

    The two harnesses reap differently and the test says which. The gateway harness
    spawns inside the `def` that owns the fixture, so THAT `def` must run the pidfile
    assertion. The spool suite spawns through ONE helper that hands the handle back,
    so its requirement lands on the helper's callers. Site-by-site, because a scan
    over single lines reported "no harness nginx spawn found" for a file that had one
    (the spawn is a three-line call) and a substring count passes on this test's own
    assertions.
    """
    spool_text = pathlib.Path(__file__).read_text()
    for text, label, reaper in ((GEN_CONF_TEST.read_text(), "gateway harness",
                                 "_assert_nginx_gone("),
                                (spool_text, "spool harness", None)):
        spawns = _every(text, NGINX_SPAWN)
        assert len(spawns) == 1, \
            f"{label}: {len(spawns)} nginx spawn(s); this test knows about exactly " \
            "one per harness, so a second one here would be a second nginx nothing " \
            "is reaping"
        at = spawns[0]
        stmt = _statement(text, at)
        assert "daemon off" in stmt, \
            f"{label}: the harness nginx is not run in the foreground, so the Popen " \
            f"child dies at the fork and no teardown can reach the master: " \
            f"{stmt[:120]!r}"
        owner = _enclosing_def(text, at)
        first_line = owner.splitlines()[0].strip() if owner else "<module level>"
        if reaper is not None:
            assert reaper in owner, \
                f"{label}: {first_line} starts an nginx and never verifies it died"
        else:
            assert stmt.lstrip().startswith("return "), \
                f"{label}: the spawn is not handed back by a helper, and {first_line} " \
                "keeps the only handle to it"
    calls = [(off, ln) for off, ln in _lines(spool_text)
             if ln.strip().startswith("nginx = start_spool_nginx(")]
    assert len(calls) == 3, \
        f"{len(calls)} spool nginx(es) started by name; the helper's callers are the " \
        "sites that have to reap them, and this test enumerates three"
    for off, line in calls:
        owner = _enclosing_def(spool_text, off)
        assert ".wait(timeout=" in owner and "poll() is not None" in owner, \
            f"{line.strip()!r}: {owner.splitlines()[0].strip()!r} starts an nginx and " \
            "never waits to see it die, so a leaked one holds the port and the tree " \
            "with nothing left to notice"
    assert "def _assert_nginx_gone" in GEN_CONF_TEST.read_text(), \
        "the gateway harness has no pidfile assertion to reuse"
