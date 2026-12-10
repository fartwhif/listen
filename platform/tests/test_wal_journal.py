"""The partition database boots into WAL mode, and a stuck journal self-heals.

The 2026-12-09 incident: a wedged write transaction left a DELETE-mode
`-journal` whose writer lock outlived the transaction, so every DrivePod route
answered 500 for hours while the process itself looked healthy — and the only
cure was a restart. Upstream DrivePod `e43c0d1` added, before the first Prisma
connection exists, a probe-and-repair (`repairSqliteJournal`) and a WAL switch
(`enableWalMode`). This file locks the CONTRACT between the hub and that code:

- the vendored backend runs the repair and the WAL switch BEFORE
  `new PrismaClient()`, so the first connection already sees the healed
  database (an ordering slip would put the repair after the wedged connection);
- the repair is exported and gated by `DRIVEPOD_SKIP_JOURNAL_REPAIR`, so a test
  (or an operator) can reproduce the raw failure mode on purpose;
- the WAL switch is best-effort: a database that refuses WAL keeps DELETE mode
  and logs, rather than crashing the boot;
- `gen-conf` still names each tenant's database with a `file:` URL — the one
  shape `databaseFileFromUrl` parses — so the repair targets the right file;
- the runtime image's node carries `node:sqlite` (the repair's only tool):
  node:22 in the image, node:20 in the old T2 harness, which is why
  `tests/run-scratch.sh` moved.

The vendored app trees are baked into the image at `/srv/stack/<service>` while
a host checkout has them at `stack/<service>`; both layouts are searched (the
trick `test_session_gate` uses), so the suite says the same thing in both.
"""
import os
import re

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
PLATFORM = os.path.dirname(HERE)
REPO = os.path.dirname(PLATFORM)

gen = __import__("gen-conf")


def vendored(*parts: str) -> str:
    for base in (os.path.join(REPO, "stack"),
                 os.path.join(PLATFORM, "stack"),
                 "/srv/stack"):
        cand = os.path.join(base, *parts)
        if os.path.isfile(cand):
            return cand
    raise AssertionError(f"no vendored {'/'.join(parts)} in stack/ or /srv/stack")


def read_server() -> str:
    with open(vendored("drivepod", "backend", "src", "server.ts"),
              encoding="utf-8") as fh:
        return fh.read()


SRC = read_server()


# ------------------------------------------------- the boot ordering contract
def test_repair_and_wal_run_before_the_first_prisma_connection():
    """The repair must happen BEFORE `new PrismaClient()`: a connection opened
    first would block on the wedged lock and the repair would never get its
    turn. One ordering assertion, on the source text, is the whole contract."""
    i_repair = SRC.index("repairSqliteJournal(dbFile);")
    i_wal = SRC.index("enableWalMode(dbFile);")
    i_prisma = SRC.index("const prisma = new PrismaClient();")
    assert i_repair < i_prisma, "the journal repair runs after the first connection"
    assert i_wal < i_prisma, "the WAL switch runs after the first connection"
    assert i_repair < i_wal, "the WAL switch runs before the repair"


def test_the_repair_is_exported_and_gated():
    """Exported so a test can drive it, and gated by one env var so the raw
    failure mode stays reproducible on purpose."""
    assert "export function repairSqliteJournal" in SRC
    assert "export function enableWalMode" in SRC
    assert "export function databaseFileFromUrl" in SRC
    assert "DRIVEPOD_SKIP_JOURNAL_REPAIR" in SRC


def test_the_repair_never_deletes_a_live_writers_journal():
    """The one rule that keeps the repair from turning a stall into corruption:
    when the probe finds the database LOCKED (a live writer holds it), the
    sidecar must be left alone. Asserted on the code path, not the comment."""
    i = SRC.index("export function repairSqliteJournal")
    body = SRC[i:SRC.index("\n}", i)]
    assert "locked" in body and "return" in body, \
        "the repair has no locked-writer bail-out"
    # the bail-out must come BEFORE any unlink
    i_lock = body.index("if (locked) return;")
    i_unlink = body.index("fs.unlinkSync")
    assert i_lock < i_unlink, "the repair can unlink a locked database's sidecar"


def test_wal_switch_is_best_effort():
    """A database that refuses WAL must keep DELETE mode and log, not crash
    the boot: the whole point is that the process comes up either way."""
    i = SRC.index("export function enableWalMode")
    body = SRC[i:SRC.index("\n}", i)]
    assert "catch" in body, "the WAL switch has no failure path"
    assert "DELETE mode" in body, "the WAL switch does not say what it fell back to"


# ------------------------------------------------- the producer side (gen-conf)
def test_gen_conf_still_names_a_file_url_the_repair_can_parse():
    """`databaseFileFromUrl` only parses `file:<path>`; if gen-conf ever renamed
    the key or changed the scheme, the repair would silently target nothing."""
    gc = os.path.join(PLATFORM, "gen-conf.py")
    with open(gc, encoding="utf-8") as fh:
        gc_src = fh.read()
    assert '"DATABASE_URL": f"file:{home}/database.db"' in gc_src, \
        "gen-conf no longer emits a file: DATABASE_URL"


def test_the_t2_harness_runs_on_a_node_that_has_sqlite():
    """The repair needs `node:sqlite`; node:20 does not ship it. The harness
    that drives the real compiled backend must run on node:22 (the image's
    version), or section 27 dies with ERR_UNKNOWN_BUILTIN_MODULE. The harness
    is a vendored test file, so it is searched in both layouts like the rest
    of this suite; a layout that ships no tests has nothing to assert."""
    cands = [os.path.join(base, "stack", "drivepod", "tests", "run-scratch.sh")
             for base in (REPO, PLATFORM)]
    cands.append("/srv/stack/drivepod/tests/run-scratch.sh")
    sh = next((c for c in cands if os.path.isfile(c)), None)
    if sh is None:
        pytest.skip("no vendored drivepod tests in this layout")
    with open(sh, encoding="utf-8") as fh:
        text = fh.read()
    assert "node:22" in text, "run-scratch.sh is not on node:22"
    assert "node:20" not in text, "run-scratch.sh still pins node:20 (no node:sqlite)"


def test_the_runtime_image_node_has_sqlite():
    """The image is node:22-bookworm-slim; that is the node the backend runs
    on, and it is the one that carries node:sqlite. Asserted on the Dockerfile
    so a base-image downgrade cannot silently break the repair at runtime."""
    dockerfile = os.path.join(REPO, "Dockerfile")
    if not os.path.isfile(dockerfile):
        pytest.skip("Dockerfile not in this layout")
    with open(dockerfile, encoding="utf-8") as fh:
        text = fh.read()
    assert re.search(r"FROM node:2[2-9]", text), \
        "the runtime image is no longer on a node that carries node:sqlite"
