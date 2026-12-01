""""Back to YouTube audio" puts the original upload back, losslessly.

GrabbyTube could only go one way: once tunester replaced a track's MP3 with a
verified studio rip, nothing in the app could undo it. The upstream pin adds a
job kind ('reset') whose handler restores the source audio, plus a scoped
clear-tuned. Three things matter to the hub beyond the feature working, and this
module locks each against the VENDORED tree:

- the jobs table IS the state. A queued reset is a row the worker claims like
  any harvest, so a container restart cannot lose the list (the retune queue's
  lesson, applied to the new verb), and `kind` keeps reset rows and harvest rows
  apart inside ONE table.
- the ownership contract with DrivePod survives a reset: the item JSON is
  MERGED, never rewritten, so ``createdAt`` (the marker DrivePod's
  ``sidecarIsGrabbyAuthored`` reads) and channelId/publishedAt (what its
  ``revertForeignGrabbyRows`` restores from) come through - and a reset that
  DIES leaves the tuned delivery byte-intact, still flagged tuned, with no
  scratch parked in the folder DrivePod audits.
- the hub's yt-dlp gate survives the shared engine. Upstream extracted the
  download/transcode body into ``fetch_source_audio``, so the hub's
  ``settings.ytdlp`` (the flock gate wrapper) must name BOTH callers' argv
  heads: a plain ``yt-dlp`` literal sneaking back into the extracted body would
  let every reset bypass ``MAX_CONCURRENT_YTDLP``. Proven by running the real
  engine against a stub binary that records its own ``$0``.

Needs mutagen, yt_dlp, pydantic-settings and ffmpeg/ffprobe (the fixture builds
real MP3s and a real reset probes them), i.e. the image; skipped without them.
"""
import asyncio
import importlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

pytest.importorskip("yt_dlp")
pytest.importorskip("mutagen")
pytest.importorskip("pydantic_settings")
if shutil.which("ffprobe") is None or shutil.which("ffmpeg") is None:
    pytest.skip("needs ffmpeg/ffprobe to build and probe a real MP3",
                allow_module_level=True)

BASE = os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.abspath(__file__))))
# Repo keeps the vendored tree under `stack/grabbytube`; the image flattens
# `stack/*` to the top of /srv/stack. Both searched, as in the sibling tests.
for _cand in (os.path.join(BASE, "stack", "grabbytube"),
              os.path.join(BASE, "grabbytube")):
    if os.path.isdir(_cand):
        GRABBY_DIR = _cand
        break
else:
    GRABBY_DIR = os.path.join(BASE, "stack", "grabbytube")  # names it in skips

# Every generic name the vendored tree puts on sys.modules, so the fixture can
# hand them all back afterwards ("api" because importing `api.routes` registers
# the package too).
MODS = ("api", "api.routes", "config", "db", "processor", "tunester")

VID = "VID0001"
UPLOAD_TITLE = "Original Upload"
UPLOAD_CHANNEL = "Original Channel"
SOURCE_INFO = {"id": VID, "title": UPLOAD_TITLE, "uploader": UPLOAD_CHANNEL,
               "channel_id": "UCoriginal", "upload_date": "20200102"}

# The tuned track exactly as tunester + convert_library leave it: the studio
# delivery in place, the kept pre-tune master, the ownership sidecar (carrying a
# key ONLY DrivePod writes, which nothing in GrabbyTube models), artwork, and a
# stale FrogRock transcode sidecar that must not outlive a replaced source.
SIDECAR = {
    "videoId": VID,
    "channelId": "UCoriginal",
    "title": "Studio Rip (1998)",
    "author": "Artist X",
    "publishedAt": "2020-01-02",
    "thumbnailPath": f"{VID}/{VID}-small.webp",
    "audioPath": f"{VID}/{VID}.mp3",
    "duration": 12.0,
    "tuned": True,
    # `tunedSource` is written only by a MANUAL pick (`mark_tuned`), so it is
    # here the way a pick leaves it: the studio file IS that blob's transcode.
    # A reset must clear it WITH the file it marked - the track is the YouTube
    # upload again, and no ledger row may go on claiming to be the library's copy.
    "tunedSource": "0123456789abcdef0123456789abcdef01234567",
    "createdAt": "2026-01-01T00:00:00+00:00",
    "drivePodOnlyKey": "kept, because nothing here manages it",
}

# Stub yt-dlp. `--dump-json` answers the fixed info dict; a download copies the
# raw MP3 the harness built into whatever the -o template names, AS A .m4a - the
# extension a real raw YouTube download carries, because naming the staged
# target itself would make the engine's own file scan skip it (the staged target
# is never its own input) and the test would then fail for a reason that does not
# exist in production. Every invocation appends its own argv[0] first, which is
# what the gate-path assertion reads.
STUB = """#!/bin/bash
echo "$0" >> "$STUB_LOG"
for a in "$@"; do
    if [ "$a" = "--dump-json" ]; then
        printf '{"id":"%s","title":"%s","uploader":"%s","channel_id":"UCoriginal","upload_date":"20200102"}\\n' "$STUB_VID" "$STUB_TITLE" "$STUB_CHANNEL"
        exit 0
    fi
done
prev=""
for a in "$@"; do
    if [ "$prev" = "-o" ]; then out="$a"; fi
    prev="$a"
done
cp "$STUB_RAW" "${out//%(ext)s/m4a}"
"""


def build_mp3(dest: str, seconds: int = 4, *, title: str = "",
              artist: str = "") -> None:
    """Write a real playable MP3 (optionally tagged) so ffprobe reports truth.

    The tags are the point of the fixture: a reset names the track after the
    audio it restored, and a real kept master IS the YouTube upload - carrying
    the upload's own title and channel. Without tags here the assertion could
    only ever exercise the catalog fallback, not the real provenance.
    """
    cmd = ["ffmpeg", "-y", "-f", "lavfi", "-i",
           f"sine=frequency=440:duration={seconds}",
           "-codec:a", "libmp3lame", "-b:a", "128k", "-f", "mp3"]
    if title:
        cmd += ["-metadata", f"title={title}", "-metadata", f"artist={artist}"]
    # -f mp3: the kept master is named `<vid>.mp3.bak`, and ffmpeg guesses its
    # muxer from the extension, so an explicit format is the only way to write
    # one (which is exactly the filename the real library uses).
    subprocess.run(cmd + [dest], check=True, capture_output=True)


def probe(path: str) -> dict:
    """ffprobe's format view of a real file: duration + title/artist tags.

    This is the same call `processor.get_audio_metadata` makes, so an assertion
    here judges the file the same way the app judges it after a reset.
    """
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries",
         "format=duration:format_tags=title,artist", "-of", "json", path],
        check=True, capture_output=True, text=True)
    fmt = json.loads(out.stdout).get("format", {})
    # ffprobe nests the tags under "tags"; flattened so callers say
    # probe(...)["title"], the shape processor.get_audio_metadata also reads.
    return {"duration": fmt.get("duration"), **(fmt.get("tags") or {})}


@pytest.fixture(scope="module")
def gt(tmp_path_factory):
    """(config, db, processor, tunester, routes) from the vendored tree, pointed
    at one scratch library plus a stub yt-dlp, for the whole module.

    `config` freezes settings (paths, `ytdlp`) at import - which is what a
    container start does - so the scratch paths go in through the environment
    BEFORE the import. The stub stands in for the hub's gate wrapper, so a
    "download" costs no network and its argv is observable. Every generic module
    name is handed back afterwards so no later test reads a deleted tmpdir.
    """
    root = tmp_path_factory.mktemp("reset-library")
    raw = root / "raw.mp3"
    build_mp3(str(raw), 5, title=UPLOAD_TITLE, artist=UPLOAD_CHANNEL)
    stub = root / "ytdlp-gate"
    stub.write_text(STUB)
    stub.chmod(0o755)
    os.environ["STUB_LOG"] = str(root / "argv.log")
    os.environ["STUB_RAW"] = str(raw)
    os.environ["STUB_VID"] = VID
    os.environ["STUB_TITLE"] = UPLOAD_TITLE
    os.environ["STUB_CHANNEL"] = UPLOAD_CHANNEL
    env = {
        "GRABBY_OUTPUT_DIR": str(root / "cache"),
        "GRABBY_DB_PATH": str(root / "grabby.db"),
        "GRABBY_CATALOG_PATH": str(root / "tracks.json"),
        "GRABBY_YTDLP": str(stub),                 # the hub's gate-wrapper shape
        "GRABBY_COOKIES_FILE": str(root / "cookies.txt"),
        "GRABBY_PARTITION_SLUG": "owner",
        "GRABBY_API_TOKEN": "test-token",
    }
    saved_env = {k: os.environ.get(k) for k in env}
    os.environ.update(env)
    sys.path.insert(0, GRABBY_DIR)
    saved_mods = {name: sys.modules.get(name) for name in MODS}
    try:
        # MODS is alphabetical and `api` is the package object `api.routes`
        # imports through, so hand back the five modules by NAME.
        mods = {name: importlib.import_module(name) for name in MODS}
        yield (mods["config"], mods["db"], mods["processor"],
               mods["tunester"], mods["api.routes"])
    finally:
        for name, mod in saved_mods.items():
            if mod is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = mod
        sys.path.remove(GRABBY_DIR)
        for k, v in saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def build_library(tne) -> dict:
    """The tuned track's files on disk + its catalog row, as tunester leaves them."""
    d = Path(tne.settings.output_dir) / VID
    d.mkdir(parents=True, exist_ok=True)
    studio = d / f"{VID}.mp3"
    build_mp3(str(studio), 6, title="Studio Rip", artist="Artist X")
    bak = d / f"{VID}.mp3.bak"
    build_mp3(str(bak), 4, title=UPLOAD_TITLE, artist=UPLOAD_CHANNEL)
    (d / f"{VID}-small.webp").write_bytes(b"webp-bytes")
    (d / f"{VID}.mp3.tr64k.mp3").write_bytes(b"stale-transcode")
    (d / f"{VID}.json").write_text(json.dumps(SIDECAR, indent=2))
    sys.modules["db"].save_catalog([dict(SIDECAR)])
    sys.modules["processor"].update_index_file()
    return {"dir": d, "mp3": studio, "bak": bak, "sidecar": d / f"{VID}.json",
            "transcode": d / f"{VID}.mp3.tr64k.mp3",
            "index": Path(tne.settings.output_dir) / "grabby-index.json"}


@pytest.fixture()
def library(gt):
    """A fresh library holding ONE tuned track. Rebuilt per test because a reset
    writes the catalog, the sidecar and the index, and every assertion below is
    about what a single run did."""
    cfg, db, proc, tne, routes = gt
    for suffix in ("", "-wal", "-shm"):
        Path(str(db.DB_PATH) + suffix).unlink(missing_ok=True)
    Path(db.CATALOG_PATH).unlink(missing_ok=True)
    db.init_db()
    shutil.rmtree(Path(cfg.settings.output_dir), ignore_errors=True)
    Path(os.environ["STUB_LOG"]).write_text("")
    return build_library(tne)


def run_reset(db, proc, vid: str = VID) -> dict:
    """Queue one reset through the real db, then run the real worker body."""
    jid = db.enqueue_job(query="Artist X - Studio Rip", video_id=vid,
                         title="Studio Rip", artist="Artist X",
                         url=f"https://www.youtube.com/watch?v={vid}",
                         kind="reset", force=True)
    assert jid, "the reset job must be queued"
    asyncio.run(proc.process_job(jid))
    return db.get_job(jid)


def leftovers(lib) -> list:
    """Every scratch artifact a run could have parked in the folder."""
    return [n for n in sorted(p.name for p in lib["dir"].iterdir())
            if ".reset." in n]


# --- the jobs table is the state ------------------------------------------

def test_rows_that_predate_the_column_become_explicit_downloads(gt):
    """The migration keeps an existing queue readable after the upgrade: every
    pre-existing row is recorded as 'download', so the reset panel never has to
    GUESS what an unlabelled row was (without it, yesterday's harvests would
    answer the reset query) and new rows carry the kind they were asked for."""
    db = sys.modules["db"]
    db.init_db()
    conn = sqlite3.connect(str(db.DB_PATH))
    conn.execute("INSERT INTO jobs (query, video_id, status) "
                 "VALUES ('q','PRE111','queued')")
    conn.execute("UPDATE jobs SET kind = NULL")     # every row: pre-migration
    conn.commit()
    before = [r[0] for r in conn.execute("SELECT kind FROM jobs ORDER BY id")]
    conn.close()
    assert before and all(k is None for k in before), before
    db.init_db()                                    # a later start = migration ran
    conn = sqlite3.connect(str(db.DB_PATH))
    after = [r[0] for r in conn.execute("SELECT kind FROM jobs ORDER BY id")]
    conn.close()
    assert after and all(k == "download" for k in after), after


def test_list_jobs_kind_filter_keeps_the_two_queues_apart(library):
    """One table, two questions. Without the filter a reset reads as a pending
    harvest and the Jobs panel shows reset progress as if it were a download."""
    db = sys.modules["db"]
    reset = db.enqueue_job(query="a", video_id=VID, title="t", url="u",
                           kind="reset", force=True)
    harvest = db.enqueue_job(query="b", video_id="OTHERID", title="t2", url="u2")
    resets = {j["id"] for j in db.list_jobs(kind="reset")}
    both = {j["id"] for j in db.list_jobs()}
    assert reset in resets and harvest not in resets, (reset, harvest)
    assert {reset, harvest} <= both, "an unfiltered read still sees the queue"


# --- enqueue: only the right skip drops -----------------------------------

def test_force_drops_only_the_already_downloaded_skip(library):
    """`force` is what lets a reset re-fetch a track that is already in the
    library - but the QUEUED check must survive it, or double-pressing reset
    queues the same track twice and the worker fetches it twice."""
    db = sys.modules["db"]
    assert db.enqueue_job(query="a", video_id=VID, title="t", url="u") == 0, \
        "a plain harvest of a downloaded track stays skipped"
    first = db.enqueue_job(query="a", video_id=VID, title="t", url="u",
                           kind="reset", force=True)
    assert first, "a reset must get past the already-downloaded check"
    assert db.enqueue_job(query="a", video_id=VID, title="t", url="u",
                          kind="reset", force=True) == 0, \
        "the queued check must still refuse a duplicate reset"


# --- the routes ------------------------------------------------------------

def test_reset_route_queues_library_tracks_and_skips_unknowns(library):
    """Catalog membership is the existence check: an unknown id is skipped, not
    queued blindly, and a duplicate id queues once. The rows created ARE
    kind='reset' - which is what routes them to the reset handler - and the
    watch URL is built from the id, so a reset always names the SAME upload the
    track was built from."""
    routes, db = sys.modules["api.routes"], sys.modules["db"]
    out = asyncio.run(routes.reset_tracks_to_source(
        routes.ResetSourceRequest(video_ids=[VID, "NOPE123", VID])))
    assert out["queued"] == 1 and out["video_ids"] == [VID], out
    assert out["skipped"] == ["NOPE123"], out
    rows = db.list_jobs(kind="reset")
    assert [r["video_id"] for r in rows] == [VID], rows
    assert rows[0]["kind"] == "reset" and rows[0]["status"] == "queued"
    assert rows[0]["url"] == f"https://www.youtube.com/watch?v={VID}"


def test_reset_route_refuses_when_nothing_can_be_queued(library):
    """A press that queues nothing answers 400 rather than `queued: 0`, or the
    UI would report success for a press that started no work."""
    from fastapi import HTTPException
    routes = sys.modules["api.routes"]
    with pytest.raises(HTTPException) as exc:
        asyncio.run(routes.reset_tracks_to_source(
            routes.ResetSourceRequest(video_ids=["NOPE123"])))
    assert exc.value.status_code == 400


def test_reset_status_endpoint_reads_its_rows_from_the_table(library):
    """The panel's list is a jobs-table read, so a container restart cannot empty
    it, and it shows ONLY resets - a harvest row must not dress up as one."""
    routes, db = sys.modules["api.routes"], sys.modules["db"]
    db.enqueue_job(query="harvest", video_id="OTHERID", title="other", url="u")
    asyncio.run(routes.reset_tracks_to_source(
        routes.ResetSourceRequest(video_ids=[VID])))
    rows = asyncio.run(routes.reset_source_status(limit=50))
    assert [r["video_id"] for r in rows] == [VID], rows


def test_reset_verb_is_token_guarded_alongside_the_others():
    """The button replaces library AUDIO, so it belongs in PROTECTED_POST_PATHS
    with batch-delete, clear-tuned and tunester/clear - and the list must still
    name all three it already had. Spelled out rather than a `/tracks/` prefix
    on purpose: the prefix would also catch the ungarded run request."""
    src = Path(GRABBY_DIR, "main.py").read_text()
    block = src.split("PROTECTED_POST_PATHS = (", 1)[1].split(")", 1)[0]
    paths = [ln.split('"')[1] for ln in block.split("\n") if ln.strip().startswith('"')]
    assert "/tracks/reset-source" in paths, paths
    assert {"/tracks/batch-delete", "/tracks/clear-tuned",
            "/tracks/tunester/clear"} <= set(paths), paths


# --- the reset itself ------------------------------------------------------

def test_reset_restores_the_kept_master_and_clears_tuned(library):
    """With a master stored, going back to source is a LOCAL file copy: the
    studio bytes are replaced by the master's, `tuned` goes false, the names
    follow the audio that was restored, and the master is COPIED (not moved) so
    the tune/reset cycle stays repeatable."""
    db, proc = sys.modules["db"], sys.modules["processor"]
    studio_bytes = library["mp3"].read_bytes()
    job = run_reset(db, proc)
    assert job["status"] == "completed", job["error"]
    assert library["mp3"].read_bytes() == library["bak"].read_bytes()
    assert library["mp3"].read_bytes() != studio_bytes, "the tuner's file was replaced"
    assert library["bak"].exists(), "the master must survive its own restore"
    data = json.loads(library["sidecar"].read_text())
    assert data["tuned"] is False
    assert data["tunedSource"] is None, \
        "the pick's marker goes with the file it marked: the track is the " \
        "upload again, so no ledger row may go on claiming to be its copy"
    assert data["title"] == UPLOAD_TITLE and data["author"] == UPLOAD_CHANNEL
    assert leftovers(library) == []


def test_reset_obeys_the_ownership_contract_with_drivepod(library):
    """The sidecar is MERGED, not rewritten. `createdAt` is the marker DrivePod
    uses to tell this app's tracks from its own leftovers; channelId and
    publishedAt are what its startup revert restores from; and a key only
    DrivePod writes must simply survive. Catalog and rebuilt index must agree
    with the sidecar, and index paths stay relative because DrivePod resolves
    them against its own CACHE_DIR."""
    db, proc = sys.modules["db"], sys.modules["processor"]
    run_reset(db, proc)
    data = json.loads(library["sidecar"].read_text())
    assert data["createdAt"] == SIDECAR["createdAt"], "the marker must be untouched"
    assert data["channelId"] == SIDECAR["channelId"]
    assert data["publishedAt"] == SIDECAR["publishedAt"]
    assert data["drivePodOnlyKey"] == SIDECAR["drivePodOnlyKey"]
    assert data["audioPath"] == SIDECAR["audioPath"], "index paths stay relative"
    index = json.loads(library["index"].read_text())
    assert [e["videoId"] for e in index] == [VID]
    assert index[0]["tuned"] is False
    assert index[0]["tunedSource"] is None, \
        "the index DrivePod reads must not keep a dead pick"
    assert index[0]["createdAt"] == SIDECAR["createdAt"]
    assert index[0]["audioPath"] == SIDECAR["audioPath"]
    catalog = db.load_catalog()
    assert catalog[0]["tuned"] is False
    assert catalog[0]["tunedSource"] is None, "and neither may the catalog"
    assert catalog[0]["createdAt"] == SIDECAR["createdAt"]
    assert catalog[0]["title"] == UPLOAD_TITLE


def test_reset_clears_the_stale_transcode_and_leaves_no_scratch(library):
    """FrogRock's cached transcode was built from the studio file, so it is
    wrong the moment the source changes; and a reset's scratch is NAMESPACED so
    its cleanup can never eat a track's own files - and never park partials in
    the folder DrivePod audits for one mp3, one json and at most two thumbnails."""
    db, proc = sys.modules["db"], sys.modules["processor"]
    run_reset(db, proc)
    assert not library["transcode"].exists(), "the stale transcode must go"
    assert leftovers(library) == []
    left = sorted(p.name for p in library["dir"].iterdir())
    # ASCII order: '-' (0x2d) sorts before '.' (0x2e), so the webp is first.
    assert left == [f"{VID}-small.webp", f"{VID}.json", f"{VID}.mp3",
                    f"{VID}.mp3.bak"], left


def test_reset_without_a_master_redownloads_through_the_configured_binary(library):
    """The hub's gate must cover this NEW download path too. Upstream moved the
    engine under fetch_source_audio, and the way a gate disappears silently is a
    plain `yt-dlp` literal reappearing in the extracted body - so BOTH argv heads
    must still name the configured wrapper. The stub records its own argv[0], so
    this reads what was ACTUALLY exec'd, not what the source says."""
    library["bak"].unlink()
    db, proc = sys.modules["db"], sys.modules["processor"]
    gate = proc.settings.ytdlp
    job = run_reset(db, proc)
    assert job["status"] == "completed", job["error"]
    calls = [ln for ln in Path(os.environ["STUB_LOG"]).read_text().split("\n")
             if ln.strip()]
    assert len(calls) == 2, calls                       # info call + download call
    assert all(c == gate for c in calls), \
        f"every yt-dlp head must be the gate wrapper, not a literal: {calls}"
    # The promoted bytes are NOT the stub's file: the engine transcodes whatever
    # the fetch extracted (the stub writes a `.reset.m4a`) into mp3 before
    # promoting it, exactly as a real `-f bestaudio` download is transcoded. So
    # the download is proven by what ffprobe says of the promoted file: the
    # stub's own duration, titled from the stub's dump-json metadata.
    probed = probe(str(library["mp3"]))
    assert probed.get("title") == UPLOAD_TITLE, probed
    assert abs(float(probed["duration"]) - 5.0) < 0.2, probed
    assert leftovers(library) == []

def test_a_failed_reset_leaves_the_tuned_delivery_exactly_as_it_was(library):
    """Nothing is promoted until the staged file PROBES as playable, so a
    halfway failure costs the library nothing: the studio bytes, the tuned flag
    and the transcode sidecar all stay the tuner's - and the failure still
    reaches the job row, which is what offers the retry button."""
    library["bak"].unlink()
    db, proc = sys.modules["db"], sys.modules["processor"]
    studio_bytes = library["mp3"].read_bytes()
    Path(os.environ["STUB_RAW"]).write_bytes(b"not audio at all")
    try:
        job = run_reset(db, proc)
    finally:
        build_mp3(os.environ["STUB_RAW"], 5, title=UPLOAD_TITLE,
                  artist=UPLOAD_CHANNEL)
    assert job["status"] == "failed", job
    assert library["mp3"].read_bytes() == studio_bytes, "the tuned file stays put"
    data = json.loads(library["sidecar"].read_text())
    assert data["tuned"] is True, "a failed reset must not clear the tuner's flag"
    assert data["title"] == SIDECAR["title"]
    assert library["transcode"].exists(), "nothing else in the folder changed"
    assert leftovers(library) == []


def test_reset_rejects_a_job_with_no_target(library):
    """With no video_id a reset cannot know which track to overwrite, so it
    refuses rather than guessing - and a raise is what the worker turns into a
    failed row, so it must not be swallowed."""
    db, proc = sys.modules["db"], sys.modules["processor"]
    jid = db.enqueue_job(query="x", video_id="", title="t", url="u",
                         kind="reset", force=True)
    with pytest.raises(RuntimeError, match="video_id"):
        asyncio.run(proc.process_job(jid))


# --- scoped clear-tuned ----------------------------------------------------

def add_tuned_track(tne, vid: str) -> Path:
    """A second tuned track (flag in catalog AND item JSON), as tunester left it."""
    d = Path(tne.settings.output_dir) / vid
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{vid}.json").write_text(
        json.dumps(dict(SIDECAR, videoId=vid, title=f"Other {vid}"), indent=2))
    return d


def three_tuned_tracks(tne) -> None:
    db = sys.modules["db"]
    for vid in ("AAA111", "BBB222"):
        add_tuned_track(tne, vid)
    db.save_catalog([dict(SIDECAR)] + [dict(SIDECAR, videoId=v)
                                       for v in ("AAA111", "BBB222")])


def test_clear_tuned_with_ids_clears_only_those_tracks(library):
    """The library-wide sweep used to be the ONLY kind, so clearing a handful of
    mis-flagged tracks wiped the flag every other track had earned. A selection
    limits BOTH sweeps: a filtered catalog sweep with an unfiltered JSON sweep
    would still rewrite every other track's flag on disk."""
    db, tne = sys.modules["db"], sys.modules["tunester"]
    three_tuned_tracks(tne)
    out = tne.clear_tuned([VID, "AAA111"])
    assert out == {"cleared": 2, "files": 2}, out
    after = {t["videoId"]: t["tuned"] for t in db.load_catalog()}
    assert after[VID] is False and after["AAA111"] is False
    assert after["BBB222"] is True, "an unselected track keeps its flag"
    kept = json.loads((Path(tne.settings.output_dir) / "BBB222" /
                       "BBB222.json").read_text())
    assert kept["tuned"] is True, "the JSON sweep must obey the same filter"
    assert json.loads(library["sidecar"].read_text())["tuned"] is False


def test_clear_tuned_without_ids_is_still_the_library_sweep(library):
    """The endpoint's no-body shape (null video_ids) is still every track, so the
    button that already existed - and what the UI sends for an unselected press -
    behaves exactly as it always did."""
    db, tne = sys.modules["db"], sys.modules["tunester"]
    three_tuned_tracks(tne)
    out = tne.clear_tuned(None)
    assert out == {"cleared": 3, "files": 3}, out
    assert all(t["tuned"] is False for t in db.load_catalog())
    for vid in ("AAA111", "BBB222"):
        data = json.loads((Path(tne.settings.output_dir) / vid /
                           f"{vid}.json").read_text())
        assert data["tuned"] is False


def test_clear_tuned_refuses_while_a_run_is_in_progress(library, monkeypatch):
    """A clear mid-batch races the tuner's own writes; the RuntimeError the route
    turns into a 409 is what stops a press from half-clearing a library."""
    tne = sys.modules["tunester"]
    monkeypatch.setattr(tne, "_run_active", lambda: True)
    with pytest.raises(RuntimeError):
        tne.clear_tuned([VID])


def test_clear_tuned_route_passes_both_body_shapes_through():
    """The body model is the contract with the UI: null `video_ids` (no body at
    all, `{}`, or an explicit null) stays the library-wide sweep, a list is
    exactly those tracks - and nothing in between silently means "all"."""
    routes, tne = sys.modules["api.routes"], sys.modules["tunester"]
    calls = []
    routes.tunester.clear_tuned = (
        lambda ids=None: (calls.append(ids), {"cleared": 0, "files": 0})[1])
    try:
        for body, expect in ((None, None),
                             (routes.ClearTunedRequest(), None),
                             (routes.ClearTunedRequest(video_ids=None), None),
                             (routes.ClearTunedRequest(video_ids=[VID]), [VID])):
            calls.clear()
            asyncio.run(routes.clear_tuned_flags(body))
            assert calls == [expect], (body, calls)
        assert routes.ClearTunedRequest().video_ids is None, "{} = library-wide"
    finally:
        routes.tunester.clear_tuned = tne.clear_tuned
