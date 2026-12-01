r"""The attempt ledger: what a tune tried, and a human overriding its verdict.

The owner's ask: "since the downloaded and tested candidates and related audio
data during the tuning process are already being cached, allow me to view the
downloads and to manually override the tuning decision about which to use or not
to use as the source data." That needs three promises from the tuner, and this
module locks each against the VENDORED tree:

1. **Every run records what it fetched and judged**, on every exit - the
   delivery, the honest "nothing verified", and a death partway through - because
   the run worth reading is the one that delivered nothing. Each row names the
   gate that decided it, the reason, the blob key its source bytes live under,
   and the provenance of the verdicts inside it (which service answered, from
   where, how long ago), which is the difference between a rejection a person can
   overrule and a number they are asked to trust.
2. **A ledger is findable by the name a panel actually holds.** A failed tune
   leaves a library row its raw (often junk) upload title, not the identity
   discovery derived from it, so the ledger is indexed by the raw query too, and
   `attempts_for` resolves both with no network.
3. **A manual pick replaces the SEARCH and the VERSION gates only.** The probe,
   the transcode and the output re-verify still run, and the DELIVERY store is
   NOT written: the tuner keeps its own verdict, so the next automatic tune of
   that name re-decides exactly as it did. That is the load-bearing invariant of
   the whole feature - automatic tuning stays first-class - asserted here by
   watching the delivery store and a following cache lookup.

`web.py` is checked too: `/api/attempts` answers by name OR by key and 404s for
neither, the blob routes honour Range requests (a 60 MB FLAC pluck must be
listenable from anywhere in it), and `/api/apply` validates both keys before
queueing anything. For the hub specifically: a pick must not claim the song's
single-flight slot, or a later automatic tune of that name would ATTACH to a
human's job and inherit its file - the failure mode that would leak the override
into the pipeline through the back door.

Nothing touches MusicBrainz, AcoustID, nzb.life, NNTP, yt-dlp, the LLM or ffmpeg:
discovery, search, download, the gates, the transcode and the probes are stubs,
every blob is a handful of bytes in a tmpdir cache, and the answer lookups a
recorded row carries are written by the real `lookups` store.
"""
import importlib
import json
import os
import sys

import pytest

BASE = os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.abspath(__file__))))
# Repo keeps the vendored tree under `stack/tunester`; the image flattens
# `stack/*` to the top of /srv/stack. Both searched, as in the sibling tests.
for _cand in (os.path.join(BASE, "stack", "tunester"),
              os.path.join(BASE, "tunester")):
    if os.path.isdir(_cand):
        TUNE_DIR = _cand
        break
else:
    TUNE_DIR = os.path.join(BASE, "stack", "tunester")  # names it in skips

MODS = ("lookups", "pipeline", "sources", "llm", "web")

ARTIST, TITLE, YEAR = "Ministry", "Bad Blood", "1999"
NAME = "Ministry - Bad Blood"
ACOUSTID_URL = "https://api.acoustid.org/v2/lookup"
KEY_A, KEY_B = "releaseAAA", "releaseBBB"


@pytest.fixture(scope="module")
def tune():
    """The vendored tuner modules, handed back to everyone else afterwards."""
    sys.path.insert(0, TUNE_DIR)
    saved = {name: sys.modules.get(name) for name in MODS}
    try:
        mods = {name: importlib.import_module(name) for name in MODS}
        mods["TUNE_DIR"] = TUNE_DIR
        yield mods
    finally:
        sys.path.remove(TUNE_DIR)
        for name, mod in saved.items():
            if mod is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = mod


@pytest.fixture
def cache(tmp_path, monkeypatch, tune):
    """A private cache root per test, agreed on by BOTH sides.

    `pipeline._cache_dir` uses `CACHE_DEFAULT`, frozen from `TUNESTER_CACHE` at
    import time, while `lookups.cache_root()` re-reads the env per call - so the
    env var alone would put the answer store in one tree and the ledger plus the
    media blobs in another. Both point at the tmpdir. The LRU ceiling is raised
    so a few hundred bytes of ledger are never mistaken for the eviction floor.
    """
    root = tmp_path / "cache"
    monkeypatch.setenv("TUNESTER_CACHE", str(root))
    for name in ("TUNESTER_LOOKUP_TTL_HOURS", "TUNESTER_SEARCH_TTL_MINUTES",
                 "TUNESTER_LLM_TTL_HOURS", "TUNESTER_ACOUSTID_KEY",
                 "TUNESTER_NZB_APIKEY", "TUNESTER_NNTP_HOST",
                 "TUNESTER_LLM_PRIMARY_BASE_URL", "TUNESTER_LLM_PRIMARY_API_KEY",
                 "TUNESTER_LLM_PRIMARY_MODEL", "TUNESTER_LLM_MODEL",
                 "OPENAI_BASE_URL", "OPENAI_API_KEY", "TUNESTER_COOKIES",
                 "TUNESTER_ATTEMPTS", "STACK_DIR", "TUNESTER_BLOBS",
                 "XDG_CACHE_HOME"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(tune["pipeline"], "CACHE_DEFAULT", root)
    monkeypatch.setattr(tune["pipeline"], "CACHE_MAX_BYTES", 1 << 40)
    return root


@pytest.fixture
def log():
    """A list that is also a callable and always truthy: a FRESH empty log would
    swallow the lines a test then looks for (see test_tunester_lookups)."""
    class Log(list):
        def __call__(self, line):
            self.append(line)

        def __bool__(self):
            return True
    return Log()


def put_source(tune, url, name, data, ext="flac"):
    """Publish candidate bytes in the SOURCE store exactly as a real fetch does,
    and return the blob key a ledger row should name for them."""
    pipe = tune["pipeline"]
    key = pipe._cache_key(url, name)
    d = pipe._cache_dir("sources", print)
    (d / f"{key}.bin").write_bytes(data)
    (d / f"{key}.json").write_text(json.dumps({"url": url, "name": name,
                                               "ext": ext}))
    return key


def cand(pipe, url, title):
    return pipe.Candidate(source="nzb", url=url, title=title,
                          uploader="Usenet", release="An Album", posted=1400.0)


@pytest.fixture
def world(tune, cache, monkeypatch):
    """`tune` against a stub world, recording every candidate verdict.

    `download` publishes source bytes the way the real one does, so a ledger
    row's blob key points at bytes that exist; `verify_download` refuses the
    SECOND candidate with a live-version veto and asks the real answer store once
    per copy, so each row's provenance is written by `lookups`, not hand-authored
    here. The transcode/probe/check stand-ins let the first copy through.
    """
    pipe, lk = tune["pipeline"], tune["lookups"]
    seen = {"verdicts": [], "delivery_writes": 0, "transcodes": 0, "probes": 0,
            "veto_url": KEY_B}
    monkeypatch.setattr(pipe, "find_cookies", lambda explicit: None)
    monkeypatch.setattr(pipe, "discover",
                        lambda raw, llm, use_llm, log: pipe.Target(
                            ARTIST, TITLE, year=YEAR))
    monkeypatch.setattr(pipe, "_delivery_get", lambda *a: None)
    monkeypatch.setattr(pipe, "_delivery_put",
                        lambda *a, **k: seen.__setitem__(
                            "delivery_writes", seen["delivery_writes"] + 1))

    def fake_download(c, tmp, cookies, target, log, use_cache):
        name = f"{c.title}.flac"
        put_source(tune, c.url, name, f"FLACBYTES::{c.url}".encode() * 60)
        return tmp / f"{c.url}.flac", name
    monkeypatch.setattr(pipe, "download", fake_download)

    def fake_verify(path, c, target, llm, use_llm, log, fname="", facts=None):
        # One answer lookup INSIDE this candidate's own record_scope: the row
        # must carry the provenance of the verdict that decided it.
        lk.cached("reference", (c.url,), lambda: b'{"results":[]}', log,
                  source=ACOUSTID_URL)
        if facts is not None:
            facts.update({"duration": 300.0, "anchor": 300.0,
                          "acoustid": {"score": 0.99, "matches_target": True}})
        # A near-identical LIVE take ranked FIRST - the real shape of the
        # mis-submitted clusters that make a fingerprint veto worth overruling.
        # A delivery ENDS the candidate loop, so the veto has to come first for
        # a run to record both verdicts.
        if c.url == seen["veto_url"]:
            seen["verdicts"].append(("rejected", "acoustid"))
            return (False, "acoustid",
                    "identifies a LIVE version (99%, live in Minneapolis)")
        seen["verdicts"].append(("delivered", "acoustid"))
        return True, "acoustid", "matches the studio recording (99%)"
    monkeypatch.setattr(pipe, "verify_download", fake_verify)

    def fake_transcode(src, dst, target):
        seen["transcodes"] += 1
        dst.write_bytes(b"ID3" + b"OUT" * 400)
    monkeypatch.setattr(pipe, "transcode", fake_transcode)

    def fake_probe(p):
        seen["probes"] += 1
        return {"duration": 300.0, "sample_rate": 44100, "channels": 2,
                "bitrate": 160000}
    monkeypatch.setattr(pipe, "probe", fake_probe)
    monkeypatch.setattr(pipe, "check_output", lambda dst, dur: [])
    monkeypatch.setattr(pipe, "pick", lambda cands, a, t: list(cands))
    monkeypatch.setattr(pipe, "nzb_configured", lambda: True)
    monkeypatch.setattr(pipe, "search_candidates", lambda *a, **k: [])
    monkeypatch.setattr(pipe, "_nzb_album_cands",
                        lambda target, urls, log: [cand(pipe, KEY_B,
                                                        f"{TITLE} (live)"),
                                                   cand(pipe, KEY_A, TITLE)])
    monkeypatch.setattr(pipe, "_nzb_comp_cands", lambda *a: [])
    monkeypatch.setattr(pipe, "_nzb_cached_cands", lambda *a: [])
    return seen


def do_tune(tune, cache, log, name=NAME, outdir=None):
    pipe = tune["pipeline"]
    return pipe.tune(name, opts=pipe.Options(
        outdir=outdir or cache / "out", use_llm=False), log=log)


def ledger(tune, name=NAME):
    return tune["pipeline"].attempts_for(name)


# ----------------------------------------------------- a run writes its ledger

def test_run_records_every_attempt_with_its_verdict(tune, cache, world, log):
    got = do_tune(tune, cache, log)
    rec = ledger(tune)
    assert rec is not None and rec["outcome"] == "delivered"
    assert (rec["artist"], rec["title"], rec["year"]) == (ARTIST, TITLE, YEAR)
    # The live take is ranked FIRST - the shape of the mis-submitted clusters
    # that make a veto worth overruling - and a delivery ends the candidate
    # loop, so the record holds BOTH verdicts in the order they happened.
    assert [(a["result"], a["gate"]) for a in rec["attempts"]] == [
        ("rejected", "acoustid"), ("delivered", "acoustid")]
    dead = rec["attempts"][0]
    assert "LIVE version" in dead["why"]
    # The bytes that were judged are named with a size, and they are STILL
    # there: an overrule has to audition exactly what the gate heard.
    assert dead["store"] == "source" and dead["ext"] == "flac"
    assert dead["bytes"] == len(f"FLACBYTES::{KEY_B}".encode()) * 60
    assert tune["pipeline"].source_blob(dead["key"]) is not None
    assert got.gate == "acoustid" and got.duration == 300.0


def test_per_copy_evidence_names_its_own_service(tune, cache, world, log):
    do_tune(tune, cache, log)
    rec = ledger(tune)
    row = rec["attempts"][1]
    answers = row["answers"]
    # Written by `lookups` inside THIS candidate's own record_scope, so the state
    # says what the run actually did: a `miss` on the disk, then the answer this
    # call FETCHED. That is the difference between "the fingerprint said live" and
    # "this box asked the fingerprint service and it said live, just now".
    assert [a["kind"] for a in answers] == ["reference", "reference"]
    assert [a["state"] for a in answers] == ["miss", "fresh"]
    assert answers[0]["source"] == "" and answers[0]["saved"] is None
    assert answers[1]["source"] == ACOUSTID_URL
    assert answers[1]["saved"] and answers[1]["age"] == 0.0
    assert answers[1]["store"] == "lookups" and answers[1]["bytes"] == 14
    # The key hash is dropped: store + kind already say what was asked, and a
    # sha1 is not readable by a person judging a veto.
    assert all("key" not in a and "ttl" not in a for a in answers)
    # Per COPY, not one pile for the run: each row carries the lookups made while
    # ITS copy was verified, the store holds one entry per release (each keyed on
    # its own url), and the run's own answer list holds NONE of this evidence -
    # which is what attaches a fingerprint verdict to the release it judged.
    assert len(answers) == 2 and len(rec["attempts"][0]["answers"]) == 2
    stored = [json.loads(p.read_text())
              for p in (cache / "lookups").glob("*.json")]
    assert len([m for m in stored if m.get("kind") == "reference"]) == 2, \
        "the two copies must not share one answer entry"
    assert all(a["source"] != ACOUSTID_URL for a in rec["answers"]), \
        "a candidate's evidence leaked into the run's own answer list"
    # The next run of the same song READS the store instead of asking again, and
    # its rows say so: `hit` + the age of the bytes it read. A panel that reported
    # a re-ask would tell the owner the service had just confirmed the veto.
    do_tune(tune, cache, log)
    again = ledger(tune)
    for a in again["attempts"]:
        assert [x["state"] for x in a["answers"]] == ["hit"], a["answers"]
        assert a["answers"][0]["source"] == ACOUSTID_URL
        assert a["answers"][0]["age"] is not None


def test_a_run_that_delivered_nothing_is_ledgered_too(tune, cache, world,
                                                     monkeypatch, log):
    pipe = tune["pipeline"]
    monkeypatch.setattr(pipe, "verify_download",
                        lambda *a, **k: (False, "duration", "212s vs ~300s"))
    with pytest.raises(pipe.TuneError):
        do_tune(tune, cache, log)
    rec = ledger(tune)
    assert rec["outcome"] == "failed" and rec["error"]
    assert [a["gate"] for a in rec["attempts"]] == ["duration", "duration"]
    # A refusal that never got bytes still gets a row: "this release never
    # fetched" is a fact a person needs before re-running the search.
    assert rec["attempts"][0]["key"] and rec["attempts"][0]["result"] == "rejected"


def test_a_failed_fetch_gets_a_row(tune, cache, world, monkeypatch, log):
    pipe = tune["pipeline"]

    monkeypatch.setattr(pipe, "download", lambda c, *a, **k: (
        (_ for _ in ()).throw(RuntimeError("NNTP server closed the connection"))
        if c.url == KEY_B else (a[0] / f"{c.url}.flac", f"{c.title}.flac")))
    monkeypatch.setattr(pipe, "verify_download",
                        lambda *a, **k: (False, "duration", "212s vs ~300s"))
    with pytest.raises(pipe.TuneError):
        do_tune(tune, cache, log)
    rec = ledger(tune)
    dead = [a for a in rec["attempts"] if a["result"] == "failed"]
    assert [a["gate"] for a in dead] == ["download"]
    assert "closed the connection" in dead[0]["why"]


def test_the_ledger_describes_the_last_run(tune, cache, world, log, monkeypatch):
    pipe = tune["pipeline"]
    do_tune(tune, cache, log)
    first = ledger(tune)
    # A LATER run that failed honestly: what replaces the record must be the NEW
    # run. A panel still showing yesterday's delivery beside today's two refusals
    # would send the owner auditioning a copy this run never even fetched.
    monkeypatch.setattr(pipe, "verify_download",
                        lambda *a, **k: (False, "acoustid",
                                         "identifies a LIVE version (88%)"))
    with pytest.raises(pipe.TuneError):
        do_tune(tune, cache, log)
    again = ledger(tune)
    assert again["key"] == first["key"], "one song must land on one record"
    # The run's own error is tuner prose, not a copy's: `verify_download` refusing
    # both copies leaves "all sources exhausted" at the tail of the run, and it is
    # the ATTEMPT rows that name what the fingerprint said.
    assert again["outcome"] == "failed"
    assert "exhausted" in again["error"]
    assert again["started"] >= first["started"]
    assert [a["result"] for a in again["attempts"]] == ["rejected", "rejected"]
    assert all("88%" in a["why"] for a in again["attempts"]), \
        "the old run's reasons survived into the new record"


def test_attempts_for_resolves_the_query_a_panel_holds(tune, cache, world, log):
    do_tune(tune, cache, log, name='Flix Soundtracks Track 9. "Bad Blood" Ministry')
    pipe = tune["pipeline"]
    # The raw dirty upload title the library row still carries...
    raw = pipe.attempts_for('Flix Soundtracks Track 9. "Bad Blood" Ministry')
    assert raw is not None and raw["title"] == TITLE
    # ...and the typed identity that same row would be tuned as, resolve to ONE
    # ledger. Discovery's answer is not something a panel can re-derive offline.
    typed = pipe.attempts_for("Ministry - Bad Blood (1999)")
    assert typed is not None and typed["key"] == raw["key"]
    # A different query is a different record, and no record is None, not {}.
    assert pipe.attempts_for("Track 9. Bad Blood") is None
    assert pipe.attempts_for("Nobody - Nothing At All") is None
    assert pipe.attempts_by_key("not-a-key") is None
    assert pipe.attempts_by_key(raw["key"])["key"] == raw["key"]


def test_identity_of_needs_the_artist_dash_title_shape(tune):
    pipe = tune["pipeline"]
    got = pipe._identity_of("Ministry - Bad Blood (1999)")
    assert (got.artist, got.title, got.year) == (ARTIST, TITLE, YEAR)
    assert pipe._identity_of("the loud rtm song about killing") is None


# ------------------------------------------------- the manual override itself

def pick_pair(tune):
    """(song key, source key) of the copy the stubbed run VETOED."""
    rec = ledger(tune)
    dead = next(a for a in rec["attempts"] if a["result"] == "rejected")
    return rec["key"], dead["key"]


def test_apply_delivers_the_picked_copy_without_a_search(tune, cache, world,
                                                        log, monkeypatch):
    pipe = tune["pipeline"]
    do_tune(tune, cache, log)
    key, source = pick_pair(tune)
    # The search is the part a human replaces: nothing below may re-run it.
    def nope(*a, **k):
        raise AssertionError("an override must not search again")
    monkeypatch.setattr(pipe, "discover", nope)
    monkeypatch.setattr(pipe, "search_candidates", nope)
    monkeypatch.setattr(pipe, "_nzb_album_cands", nope)
    monkeypatch.setattr(pipe, "download", nope)
    probes, transcodes = world["probes"], world["transcodes"]
    out = cache / "picked"
    res = pipe.apply_cached(key, source, out, log=log)
    assert res.gate == "manual"
    assert (res.artist, res.title) == (ARTIST, TITLE)
    assert res.file.parent == out
    assert res.file.name == f"{ARTIST} - {TITLE} ({YEAR}).mp3"
    assert res.duration == 300.0
    # The probe, the transcode and the output check DID run.
    # Delta, not absolute: the tune above already transcoded the copy it delivered,
    # so an absolute count measures the fixture as much as the override.
    assert world["transcodes"] == transcodes + 1 and world["probes"] > probes
    assert res.file.read_bytes().startswith(b"ID3")
    # What the human overruled is named, so the pick is auditable afterwards.
    assert any("overruling: acoustid" in line for line in log)
    assert any("LIVE version" in line for line in log)


def test_apply_never_writes_the_delivery_store(tune, cache, world, log):
    """THE invariant: a manual pick must not change what the next automatic
    tune of the same name decides."""
    pipe = tune["pipeline"]
    do_tune(tune, cache, log)
    writes = world["delivery_writes"]
    key, source = pick_pair(tune)
    pipe.apply_cached(key, source, cache / "picked", log=log)
    assert world["delivery_writes"] == writes, "an override wrote the delivery store"
    store = cache / "deliveries"
    assert not store.exists() or not list(store.glob("*.bin"))
    # And the song is still a cache MISS for the pipeline: the next tune searches.
    assert pipe._delivery_get(pipe.Target(ARTIST, TITLE, year=YEAR),
                              cache / "other", log) is None


def test_apply_refuses_a_source_the_recorded_run_never_attempted(tune, cache,
                                                                world, log,
                                                                monkeypatch):
    pipe = tune["pipeline"]
    do_tune(tune, cache, log)
    key, _ = pick_pair(tune)
    other = put_source(tune, "someOtherRelease", "Track 01.flac", b"X" * 4000)
    with pytest.raises(pipe.TuneError, match="not one the recorded run attempted"):
        pipe.apply_cached(key, other, cache / "picked", log=log)
    with pytest.raises(pipe.TuneError, match="no attempt ledger"):
        pipe.apply_cached("0" * 40, other, cache / "picked", log=log)
    # Both keys are re-read from the store, never taken on trust from a request.
    with pytest.raises(pipe.TuneError, match="no attempt ledger"):
        pipe.apply_cached("notahex", other, cache / "picked", log=log)


def test_apply_refuses_source_bytes_that_were_evicted(tune, cache, world, log):
    pipe = tune["pipeline"]
    do_tune(tune, cache, log)
    key, source = pick_pair(tune)
    d = cache / "sources"
    for p in (d / f"{source}.bin", d / f"{source}.json"):
        p.unlink()
    with pytest.raises(pipe.TuneError, match="no longer cached"):
        pipe.apply_cached(key, source, cache / "picked", log=log)


def test_apply_reports_a_bad_output_instead_of_landing_it(tune, cache, world,
                                                        log, monkeypatch):
    """The output spec is not up for a human to waive: whoever picked the audio
    still has to receive the delivery format."""
    pipe = tune["pipeline"]
    do_tune(tune, cache, log)
    key, source = pick_pair(tune)
    monkeypatch.setattr(pipe, "check_output",
                        lambda dst, dur: ["not 160 kbps CBR"])
    out = cache / "picked"
    with pytest.raises(pipe.TuneError, match="160 kbps"):
        pipe.apply_cached(key, source, out, log=log)
    assert not (out / f"{ARTIST} - {TITLE} ({YEAR}).mp3").exists()


def test_apply_works_with_no_ledger_of_its_own_for_a_cached_delivery(tune,
                                                                    cache,
                                                                    world, log,
                                                                    monkeypatch):
    """A cache-hit run answers from the delivery store, and its ledger row points
    at THAT blob - so auditioning a tuned track has something to serve."""
    pipe = tune["pipeline"]
    do_tune(tune, cache, log)
    key = ledger(tune)["key"]
    target = pipe.Target(ARTIST, TITLE, year=YEAR)
    assert pipe._delivery_key(target) == key
    assert pipe.delivery_blob(key) is None  # nothing was delivered this far
    monkeypatch.setattr(pipe, "discover",
                        lambda raw, llm, use_llm, log: pipe.Target(
                            ARTIST, TITLE, year=YEAR))
    monkeypatch.setattr(pipe, "_delivery_get",
                        lambda t, outdir, log: (
                            _seed_delivery(tune, pipe, t, outdir, log),
                            {"source": "nzb", "url": "https://nzb.life/r/1",
                             "name": "Ministry - Bad Blood (1999).mp3"},
                            300.0))
    out = cache / "again"
    res = pipe.tune(NAME, opts=pipe.Options(outdir=out, use_llm=False), log=log)
    assert res.gate == "cache"
    rec = ledger(tune)
    row = rec["attempts"][0]
    assert row["store"] == "delivery" and row["gate"] == "cache"
    assert pipe.delivery_blob(row["key"]) is not None


def _seed_delivery(tune, pipe, target, outdir, log):
    """Put a finished MP3 in the delivery store, the way a real run does."""
    out = outdir / pipe.target_filename(target)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(b"ID3" + b"DELIV" * 400)
    d = pipe._cache_dir("deliveries", log)
    key = pipe._delivery_key(target)
    (d / f"{key}.bin").write_bytes(out.read_bytes())
    (d / f"{key}.json").write_text(json.dumps(
        {"source": "nzb", "url": "https://nzb.life/r/1", "name": out.name,
         "year": YEAR}))
    return out


# ------------------------------------------------------------ the HTTP surface

def test_attempts_endpoint_answers_by_name_or_key(tune, cache, world, log):
    pipe = tune["pipeline"]
    do_tune(tune, cache, log)
    rec = ledger(tune)
    assert pipe.attempts_by_key(rec["key"])["key"] == rec["key"]


def test_attempts_and_blob_routes_404_for_nothing_to_show(tune, cache, monkeypatch):
    """GrabbyTube's helper branches on a 404, so the shape IS the contract."""
    web = tune["web"]
    for path in ("/api/attempts?name=No%20Such%20Song",
                 "/api/attempts?key=" + "f" * 40, "/api/attempts",
                 "/api/source/" + "e" * 40, "/api/delivery/" + "e" * 40):
        h = _H(web, "GET", path)
        h.do_GET()
        assert h.code == 404, path
        assert "error" in json.loads(h.body)


class _Out:
    def __init__(self):
        self.data = b""

    def write(self, d):
        self.data += d


def _H(web, method: str, path: str, headers=None, body: bytes = b""):
    """One tunester request, driven through buffers instead of a socket.

    Built from the REAL Handler class (`__new__`, so the socket handshake in
    `BaseHTTPRequestHandler.__init__` never runs) and not duck-typed: the routes
    answer through `_json`/`_send`/`_serve_blob`/`_body`, and a look-alike object
    missing one of them fails INSIDE a route with `AttributeError` - the harness
    reading as if the endpoint were broken. Only the wire side is replaced."""
    class TestHandler(web.Handler):
        body = property(lambda self: self.wfile.data)

        def send_response(self, code, *a):
            self.code = code

        def send_header(self, k, v):
            self.sent[k] = v

        def end_headers(self):
            pass

        def log_message(self, *a):
            pass

    h = TestHandler.__new__(TestHandler)
    h.path, h.command = path, method
    h.headers = dict(headers or {})
    h.rfile, h.wfile = _Body(body), _Out()
    h.code, h.sent = None, {}
    return h


class _Body:
    def __init__(self, data):
        self._data = data
        self.pos = 0

    def read(self, n=-1):
        out = self._data[self.pos:] if n < 0 else self._data[self.pos:self.pos + n]
        self.pos += len(out)
        return out


def test_source_blob_serves_one_range_from_either_end(tune, cache):
    """Seeking is the whole point of auditioning: a 206 + Content-Range for a
    byte range, a suffix range resolving from the END of the file, 416 past it."""
    web = tune["web"]
    payload = bytes(range(256)) * 10          # 2560 bytes
    key = put_source(tune, KEY_B, "Bad Blood (live).flac", payload, ext="flac")
    blob, meta = tune["pipeline"].source_blob(key)
    for rng, want, size in (("bytes=0-99", "bytes 0-99/2560", 100),
                            ("bytes=2000-", "bytes 2000-2559/2560", 560),
                            ("bytes=-100", "bytes 2460-2559/2560", 100)):
        h = _H(web, "GET", f"/api/source/{key}", {"Range": rng})
        h.outdir = cache / "out"
        h.do_GET()
        assert h.code == 206, rng
        assert h.sent["Content-Range"] == want, rng
        assert h.sent["Accept-Ranges"] == "bytes"
        assert h.sent["Content-Type"] == "audio/flac", rng
        assert len(h.body) == size, rng
        assert h.sent["Content-Length"] == str(size)
    h = _H(web, "GET", f"/api/source/{key}")
    h.outdir = cache / "out"
    h.do_GET()
    assert h.code == 200 and len(h.body) == 2560
    assert h.sent["Content-Type"] == "audio/flac"
    h = _H(web, "GET", f"/api/source/{key}", {"Range": "bytes=9000-9100"})
    h.outdir = cache / "out"
    h.do_GET()
    assert h.code == 416


def test_blob_routes_name_the_file_and_the_store_it_came_from(tune, cache):
    """The download name is the name the SOURCE served (the QC gate judges
    multi-track releases on it), so a saved audition is recognisable."""
    web = tune["web"]
    key = put_source(tune, KEY_A, "07 - Fight for Your Right.flac",
                     b"FLAC" * 2000, ext="flac")
    h = _H(web, "GET", f"/api/source/{key}")
    h.outdir = cache / "out"
    h.do_GET()
    assert "07 - Fight for Your Right.flac" in h.sent["Content-Disposition"]
    # A blob with no recorded name falls back to its own stem plus extension.
    d = cache / "sources"
    (d / f"{key}.json").write_text(json.dumps({"url": "u", "name": "",
                                               "ext": "flac"}))
    h = _H(web, "GET", f"/api/source/{key}")
    h.outdir = cache / "out"
    h.do_GET()
    assert h.sent["Content-Disposition"].endswith('.flac"')
    # A container a browser cannot play is still offered with its own type, so
    # the player downloads it instead of pretending to stream it.
    vkey = put_source(tune, "vidrelease", "concert.mkv", b"x" * 4000, ext="mkv")
    h = _H(web, "GET", f"/api/source/{vkey}")
    h.outdir = cache / "out"
    h.do_GET()
    assert h.sent["Content-Type"] == "video/x-matroska"


def test_apply_validates_both_keys_before_queueing_anything(tune, cache,
                                                           monkeypatch):
    """A typo'd key must fail the request, not die in a worker thread."""
    web = tune["web"]
    started = []
    monkeypatch.setattr(web.threading, "Thread",
                        lambda target=(), args=(), **k: _NoStart(started, args))

    def post(body, slug=""):
        headers = {"Content-Type": "application/json",
                   "Content-Length": str(len(body))}
        if slug:
            headers["X-Partition-Slug"] = slug
        h = _H(web, "POST", "/api/apply", headers, body)
        h.outdir = cache / "out"
        h.do_POST()
        return h

    good = json.dumps({"key": "a" * 40, "source": "b" * 40}).encode()
    h = post(good)
    assert h.code == 202 and set(json.loads(h.body)) == {"id"}
    assert len(started) == 1, "an apply must queue exactly one worker"
    assert started[0]["kind"] == "apply"
    for bad in ({"key": "short", "source": "b" * 40},
                {"key": "a" * 40, "source": "zz"},
                {"key": "", "source": ""}):
        started.clear()
        h = post(json.dumps(bad).encode())
        assert h.code == 400 and started == []
        assert "error" in json.loads(h.body)


class _NoStart:
    def __init__(self, sink, args):
        self.sink = sink
        self.args = args

    def start(self):
        job = self.args[0] if self.args else {}
        self.sink.append({"id": job.get("id"), "kind": job.get("kind"),
                          "key": job.get("key"), "slug": job.get("slug")})


def test_a_pick_does_not_claim_the_songs_search_slot(tune, cache, monkeypatch):
    """THE hub hazard. Single-flight makes a partition's request for a song the
    pool is already finding ATTACH to it, so a manual pick that registered as the
    song's in-flight download would give the next automatic tune a human's file
    instead of a search - the override leaking into the pipeline sideways."""
    web = tune["web"]
    jobs = {}
    monkeypatch.setattr(web, "_JOBS", jobs)
    monkeypatch.setattr(web, "_PENDING", {})
    started = []
    monkeypatch.setattr(web.threading, "Thread",
                        lambda target=(), args=(), **k: _NoStart(started, args))
    monkeypatch.setattr(web, "_run", lambda job, name, outdir: None)

    def post(path, body, slug="owner"):
        h = _H(web, "POST", path,
               {"Content-Type": "application/json",
                "Content-Length": str(len(body)),
                "X-Partition-Slug": slug}, body)
        h.outdir = cache / "out"
        h.do_POST()
        return h

    apply_body = json.dumps({"name": NAME, "key": "a" * 40,
                             "source": "b" * 40}).encode()
    post("/api/apply", apply_body)
    apply_job = next(iter(jobs.values()))
    assert apply_job["kind"] == "apply" and apply_job["slug"] == "owner"
    assert "ckey" not in apply_job, "an apply must not hold the single-flight key"
    assert web._PENDING.get(web._pending_key(NAME)) is None
    assert started[0]["kind"] == "apply"
    # A search for the SAME name then behaves exactly as before: it registers,
    # and a second partition asking for it attaches instead of fetching twice.
    post("/api/tune", json.dumps({"name": NAME}).encode())
    tune_job = [j for j in jobs.values() if j["kind"] == "tune"][0]
    assert web._PENDING[web._pending_key(NAME)] is tune_job
    post("/api/tune", json.dumps({"name": NAME}).encode(), slug="family")
    assert tune_job["waiters"] == ["family"]
    assert sum(1 for j in jobs.values() if j["kind"] == "tune") == 1


def test_jobs_projection_reports_the_kind(tune, cache, monkeypatch):
    """`/api/jobs` is what the tuner's own UI and every partition reads; a pick
    has to be distinguishable from a search there or a queue looks like a tune."""
    web = tune["web"]
    jobs = {"a": {"id": "a", "name": NAME, "status": "running", "filename": None,
                  "error": None, "kind": "apply"}}
    monkeypatch.setattr(web, "_JOBS", jobs)
    h = _H(web, "GET", "/api/jobs")
    h.do_GET()
    assert json.loads(h.body)["jobs"][0]["kind"] == "apply"


# --------------------------------------------------------- the standalone shape

def test_no_hub_variables_means_todays_responses(tune, cache, monkeypatch, log):
    """Every hub behaviour here is keyed on something an upstream request never
    carries. With no `X-Partition-Slug` and no `TUNESTER_BLOBS`, the new endpoints
    answer and the OLD ones answer exactly as before."""
    web = tune["web"]
    monkeypatch.delenv("TUNESTER_BLOBS", raising=False)
    jobs = {}
    monkeypatch.setattr(web, "_JOBS", jobs)
    monkeypatch.setattr(web, "_PENDING", {})
    monkeypatch.setattr(web.threading, "Thread",
                        lambda target=(), args=(), **k: _NoStart([], args))
    body = json.dumps({"name": NAME}).encode()
    h = _H(web, "POST", "/api/tune",
           {"Content-Type": "application/json", "Content-Length": str(len(body))},
           body)
    h.outdir = cache / "out"
    h.do_POST()
    plain = json.loads(h.body)
    assert plain == {"id": plain["id"]}, "a header-less tune gained hub keys"
    assert jobs[plain["id"]].get("slug") is None
    assert web._PENDING == {}, "a standalone deploy must not register a slot"
