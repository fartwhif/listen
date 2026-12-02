#!/usr/bin/env python3
"""Keep nginx's spool directories usable by whichever worker needs them.

`/var/lib/nginx/{body,proxy,fastcgi,uwsgi,scgi}` - and the `<n>/<nn>` slot
directories nginx creates under them as it goes - hold a proxied body bigger than
the worker's buffers and not yet drained by the client. Those two slot levels are
what nginx's compiled-in temp paths carry (this image's `nginx -V`:
`--http-proxy-temp-path=/var/lib/nginx/proxy`, and a temp path's `levels` argument
defaults to `1 2`), so a body lands at `<top>/<hex>/<hexhex>/NNNNNNNNNN` and every
one of those 4 096 candidate directories is somebody's 0700. nginx treats each one as
first-write-wins shared state: it creates what is missing with mode 0700, chowns
every directory it finds to the worker user named by the conf in effect, does that
at `nginx -t` already (before a single request is served), never lowers an
existing mode, and never recurses. The tree therefore belongs to whichever worker
user touched it first, and a worker of any OTHER user cannot traverse it - a 0700
on an ancestor denies every path below it.

Two nginxes with different worker users share this image. The gateway's worker is
`www-data` (Debian's `user` line, which the shipped nginx.conf carries). Anything
started from a conf with no `user` line runs `nobody` workers - which is what the
platform test harness's confs are, so `python3 -m pytest platform/tests` run
INSIDE the live container (rather than via the `docker run` recipe in the README)
re-chowns the gateway's spool directories out from under it. What the gateway
worker then does about a spool directory it cannot write is the reason this module
exists:

    [crit] open() "/var/lib/nginx/proxy/1/00/0000000001" failed
           (13: Permission denied) while reading upstream

is not a refused request. The status line and `Content-Length` are already on the
wire by then, so nginx simply stops the body short: the client gets a truncated
success. A media element that re-requests the range that died spams the browser
console with `net::ERR_CONTENT_LENGTH_MISMATCH 206 (Partial Content)`, which is
how the owner reported it - on DrivePod's `/api/stream/<id>` mp3 reads, because
those are the biggest proxied bodies this gateway relays.

The answer is the sticky bit on EVERY directory in the tree, which makes ownership
irrelevant without opening the files behind their owner's back: 01777 lets any
worker create and traverse a slot and still denies one worker the unlink of
another's spool file. Measured here with an 8 MiB proxied body, `proxy_buffers 4
4k` / `proxy_buffer_size 4k` / `proxy_busy_buffers_size 8k` (so the body HAS to be
spooled) and a tree a `nobody` worker had already created (a top plus two slot
directories, all `nobody:0700`):

  left alone              -> a `www-data` worker served 2 712 931 of 8 388 608 B
                             with one crit line naming the slot file
  only the five TOPS made
    sticky                -> STILL 2 712 931 B: nginx never touches an existing
                             slot directory, so the `nobody:0700` two-digit
                             directory still denied it
  the whole tree sticky,
    owner left `nobody`   -> the full 8 388 608 B, zero crit lines

So `heal()` chmods every directory it can reach, not just the five names, and
touches modes only: who owns a spool directory is nginx's business, and a rival
nginx re-chowns them constantly.

Idempotent and quiet - it reports only what it had to change, so a caller logs a
repair and says nothing on the passes where there is none. Nothing raises: an
unreadable subtree is skipped and everything already reached is still repaired,
because the callers are a container's start-up path and a supervision loop, and
neither should die over a chmod. A chmod that was REFUSED is not swallowed - it is
named (`log_repair`'s COULD-NOT line), because "repaired nothing" and "repaired
nothing successfully" look identical in a log and only one of them means the
gateway is healthy.
"""
import os
import sys

DEFAULT_ROOT = "/var/lib/nginx"
# The five directories Debian's image ships the PARENT for. Creating them is not
# decoration: nginx creates only the LAST component of a temp path, so a worker
# whose parent is missing dies at config time - `mkdir() "/var/lib/nginx/body"
# failed (2: No such file or directory)`, measured - rather than at the first
# proxied body.
TOPS = ("body", "proxy", "fastcgi", "uwsgi", "scgi")
MODE = 0o1777


def root() -> str:
    """The tree to heal (call-time, so a test can point it at a tmpdir)."""
    return os.environ.get("NGINX_SPOOL_ROOT") or DEFAULT_ROOT


def needs_repair(mode: int) -> bool:
    """True when a directory cannot serve a worker that does not own it.

    Wants EXACTLY 01777: owner rwx (its own worker plus nginx's chown), and
    sticky + group/other write for every other worker. A looser 0777 counts as
    needing repair too, because the sticky bit is the half that keeps one worker
    from deleting another's spool file.
    """
    return (mode & 0o7777) != MODE


def heal(where: str | None = None, failed: list[str] | None = None) -> list[str]:
    """Make the spool tree usable by any worker user; return what changed.

    Creates the five top directories at 01777 and chmods every directory under
    them that is not already 01777, slot directories included. Ownership is left
    exactly as found, and `/var/lib/nginx` itself is left alone (a root-owned
    0755 parent is not what denies a worker; the children are).

    An absent tree is NOT created: no nginx here uses the default spool paths, so
    there is nothing to heal and minting directories for a nginx that is not
    installed would be noise. `main()` reports that case separately so a start-up
    log says which of the three states it found.

    TOTAL, because the callers are a container's start-up path and a supervision
    loop and neither may die over a chmod: a directory that vanishes mid-scan (the
    tree is created and deleted by other processes WHILE this walks it) is simply
    skipped. A chmod that fails for any other reason is NOT skipped silently -
    swallowing it reports "repaired 0 directories" for a directory that is STILL
    denying the gateway its spool file, which is the same silence as the bug. Pass
    a list as `failed` and those paths land in it, so a caller can say which
    directories it could not fix instead of implying it fixed none were needed.
    """
    where = where or root()
    if not os.path.isdir(where):
        return []
    changed: list[str] = []
    for name in TOPS:
        path = os.path.join(where, name)
        try:
            os.makedirs(path, exist_ok=True)
            if needs_repair(os.stat(path).st_mode):
                os.chmod(path, MODE)
                changed.append(path)
        except OSError:
            continue
    for name in TOPS:
        top = os.path.join(where, name)
        if not os.path.isdir(top):
            continue
        for dirpath, dirnames, _files in os.walk(top):
            for d in list(dirnames):
                p = os.path.join(dirpath, d)
                try:
                    mode = os.stat(p).st_mode
                except OSError:
                    dirnames.remove(d)      # gone or unreadable: nothing to do
                    continue
                if not needs_repair(mode):
                    continue
                try:
                    os.chmod(p, MODE)
                except FileNotFoundError:
                    dirnames.remove(d)      # raced away under the scan
                    continue
                except OSError:
                    if failed is not None:
                        failed.append(p)
                    continue
                changed.append(p)
    return changed


def log_repair(changed: list[str], log, failed: list[str] | None = None) -> None:
    """One line when something had to be repaired, silence otherwise.

    `failed` is the honest half: a directory whose chmod was refused (a spool tree
    on a read-only mount, say) is STILL denying the gateway its spool file, and a
    pass that reported nothing would leave the owner reading "no nginx had claimed
    them" while mp3 Range reads go on truncating. It is only ever mentioned when
    something actually failed, so the healthy passes stay silent.
    """
    if not changed and not failed:
        return
    if changed:
        shown = ", ".join(changed[:4]) + (", ..." if len(changed) > 4 else "")
        log(f"nginx spool dirs: repaired {len(changed)} director"
            f"{'y' if len(changed) == 1 else 'ies'} to 01777 ({shown}) - "
            "another nginx had claimed them")
    if failed:
        shown = ", ".join(failed[:4]) + (", ..." if len(failed) > 4 else "")
        log(f"nginx spool dirs: COULD NOT repair {len(failed)} director"
            f"{'y' if len(failed) == 1 else 'ies'} ({shown}) - the gateway will "
            "keep truncating proxied bodies until these are writable by both "
            "worker users")


def main() -> int:
    where = root()
    failed: list[str] = []
    changed = heal(where, failed)
    log_repair(changed, lambda m: print(f"nginxspool: {m}", flush=True), failed)
    if not os.path.isdir(where):
        print(f"nginxspool: {where} does not exist - no nginx here uses the "
              "default spool paths, nothing to heal", flush=True)
    elif not changed and not failed:
        print(f"nginxspool: spool tree already 01777 under {where}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
