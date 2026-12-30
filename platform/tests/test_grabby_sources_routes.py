r"""The library's window onto the tuner's evidence, and the override door.

GrabbyTube is the app the owner actually looks at, so four things have to hold on
the vendored tree for tunester's attempt ledger to be usable from it:

1. **The evidence is asked for with the track's own query.** `ledger_name` builds
   the name exactly as `_run_one` builds the tune request ("Artist - Title"), so
   a panel cannot show evidence for a different song than the one this row would
   be tuned as. A tuner that is down, slow, or has never recorded this name
   answers `found: false` (+ `error` for a transport failure) rather than raising:
   the ledger is a reading aid on top of the tuner, never a dependency of the
   library, and a library page must not go 500 because a tuner is restarting.
2. **Auditioning relays tunester's answer instead of re-deciding it.** A person
   judging a "that is the live take" veto has to hear what the gate heard, and a
   60 MB FLAC album pluck has to be listenable from anywhere in it, so 206 +
   `Content-Range` pass through and a blob that was evicted from the cache arrives
   as tunester's own 404, not as a broken player. Only a transport failure is
   converted (to 502, with tunester's reason), and the body is streamed, never
   buffered - auditioning a pluck on a small tuner must not cost RAM here.
3. **The override door is guarded and lands through the retune path.** `POST
   /tracks/{video_id}/sources` rewrites library audio, so it sits behind the same
   token as deletion and a name rewrite, while the GET on the same path stays open
   like every other library read; and a pick swaps its file in through
   `_replace_file`/`apply_fixup`/`mark_tuned`/`update_index_file`, the machinery
   the automatic retune already uses, rather than inventing a second way to land a
   file - which is how the DrivePod ownership marker and the radio transcode
   sidecar keep working for a manually-picked track too.
4. **The hub half of the new calls is the hub half only.** The apply chain carries
   `X-Partition-Slug` (the shared pool attributes the job and its blob to a
   partition, and the finished file lands in the store that partition hardlinks
   from); the ledger read and the blob stream are reads and do not need it; with
   no slug configured nothing is sent at all, which is today's standalone body.

Nothing talks to tunester, YouTube or the network: `aiohttp` is a recorder, and
the routes are called as coroutines against the vendored tree. Needs the image's
dependencies, so it skips without them like the sibling modules.
"""
import asyncio
import contextlib
import importlib
import json
import os
import re
import sys
import types

import pytest

pytest.importorskip("aiohttp")
pytest.importorskip("mutagen")
pytest.importorskip("yt_dlp")
pytest.importorskip("pydantic_settings")

BASE = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
# Repo keeps the vendored tree under `stack/grabbytube`; the image flattens
# `stack/*` to the top of /srv/stack. Both searched, as in the sibling tests.
for _cand in (os.path.join(BASE, "stack", "grabbytube"),
              os.path.join(BASE, "grabbytube")):
    if os.path.isdir(_cand):
        GRABBY_DIR = _cand
        break
else:
    GRABBY_DIR = os.path.join(BASE, "stack", "grabbytube")  # names it in skips

MODS = ("config", "db", "processor", "tunester", "api", "api.routes", "main")

TOKEN = "s3cret-token"
TUNESTER_URL = "http://tunester.test:8102"
KEY = "0123456789abcdef0123456789abcdef01234567"            # an example SONG key
SOURCE = "fedcba9876543210fedcba9876543210fedcba98"        # a SOURCE blob key
ROW = {"videoId": "vidAAA", "author": "Ministry", "title": "Bad Blood (1999)",
       "tuned": False, "duration": 300.0}
QUERY = "Ministry - Bad Blood (1999)"
ACOUSTID_URL = "https://api.acoustid.org/v2/lookup"


def http(status, body=b"", headers=None, chunks=None):
    """One scripted tunester answer. Serves BOTH call shapes the vendored code
    uses - `async with session.get(...) as r` and `r = await session.get(...)` -
    because `attempts`/`_submit`/`_job`/`_replace_file` use the first and
    `source_stream` the second: a fake supporting only one fails with "does not
    support the asynchronous context manager protocol", which the vendored
    `except` reports as a tunester failure - the harness reading as the feature
    being broken."""
    return {"status": status, "body": body, "headers": dict(headers or {}),
            "chunks": chunks if chunks is not None else [body]}


def scripted(**by_path):
    """Answers keyed `METHOD path-suffix`; `default` answers the rest."""
    def answer(method, url, kwargs):
        path = url.split("?", 1)[0]
        for spec, value in by_path.items():
            if spec == "default":
                continue
            verb, want = spec.split(" ", 1)
            if verb == method and path.endswith(want):
                return value
        return by_path.get("default", http(404, b'{"detail": "not found"}'))
    return answer


def broken(exc):
    """A transport failure instead of an answer."""
    def answer(method, url, kwargs):
        raise exc
    return answer


@contextlib.contextmanager
def _tree(monkeypatch, tmp_path, answers=None, **extra_env):
    """Import the vendored tree fresh, pointed at a tmpdir, with `aiohttp`
    replaced by a recorder; yields (modules, calls, cache_dir).

    FRESH on every entry, because `config` freezes its settings object (and `db`
    its catalog/DB paths) at import time, which is what a container start is - so
    a test that wants a different environment re-enters rather than mutating one.
    The directory stays on `sys.path` for the WHOLE block: the vendored modules
    import their siblings by bare name AT CALL TIME (`from processor import
    _get_audio_metadata` inside a route), so restoring the path early makes a
    later call die with `ModuleNotFoundError`, which this tree's own `except
    Exception` reports as "the tuner failed" - pointing the finger at the wrong
    process. `cwd` moves to the tree because `main` mounts `static` relative to
    it."""
    cache = (tmp_path / "cache").resolve()
    env = {"GRABBY_CATALOG_PATH": str(tmp_path / "grabby-tracks.json"),
           "GRABBY_DB_PATH": str(tmp_path / "grabby.db"),
           "GRABBY_OUTPUT_DIR": str(cache),
           "GRABBY_TUNESTER_URL": TUNESTER_URL,
           "GRABBY_TUNESTER_TIMEOUT": "30",
           "GRABBY_API_TOKEN": TOKEN,
           "GRABBY_LLM_BASE_URL": "", "GRABBY_LLM_API_KEY": "",
           "GRABBY_PARTITION_SLUG": "", "HUB_SLUG": "",
           "GRABBY_COOKIES_FILE": str(tmp_path / "cookies.txt"),
           "COOKIES_FILE": "", "GRABBY_YTDLP": "yt-dlp",
           "GRABBY_BGUTIL_URL": "http://bgutil.test:4416",
           "STACK_DIR": "", "TUNESTER_BLOBS": "",
           "HUB_AUTH_URL": ""}
    env.update(extra_env)
    saved_env = {k: os.environ.get(k) for k in env}
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    calls = []
    fake = _make_aiohttp(calls, answers or scripted())
    saved = {name: sys.modules.get(name) for name in MODS}
    cwd = os.getcwd()
    sys.path.insert(0, GRABBY_DIR)
    os.chdir(GRABBY_DIR)
    try:
        for name in MODS:
            sys.modules.pop(name, None)
        mods = {name: importlib.import_module(name) for name in MODS}
        # The fake goes on the LIVE module objects, not on sys.modules: the
        # vendored call sites read `aiohttp` out of their own namespace at call
        # time, and whichever module object those names live in is exactly the
        # one the import above just returned.
        for name in ("tunester", "api.routes", "processor", "db", "main"):
            if hasattr(mods[name], "aiohttp"):
                mods[name].aiohttp = fake
        yield mods, calls, cache
    finally:
        os.chdir(cwd)
        sys.path.remove(GRABBY_DIR)
        for name, mod in saved.items():
            if mod is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = mod
        for k, v in saved_env.items():
            if v is None:
                monkeypatch.delenv(k, raising=False)
            else:
                monkeypatch.setenv(k, v)


class _Resp:
    def __init__(self, plan, method, url, kwargs, session):
        self.status = plan["status"]
        self._body = plan.get("body") or b""
        self.headers = dict(plan.get("headers") or {})
        self._chunks = plan.get("chunks") or [self._body]
        self.session = session
        self.method, self.url, self.kwargs = method, url, kwargs
        self.released = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        self.release()
        return False

    def __await__(self):
        yield from ()
        return self

    async def text(self):
        return self._body.decode("utf-8", "replace")

    async def json(self):
        return json.loads(self._body)

    @property
    def content(self):
        resp = self

        class Content:
            def iter_chunked(self, size):
                async def go():
                    for chunk in resp._chunks:
                        yield chunk
                return go()
        return Content()

    def release(self):
        self.released = True


def _make_aiohttp(calls, answer):
    class ClientTimeout:
        def __init__(self, total=None, **kw):
            self.total = total

    class ClientError(Exception):
        pass

    class Session:
        def __init__(self):
            self.closed = False

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            await self.close()

        async def close(self):
            self.closed = True

        def _go(self, method, url, kwargs):
            calls.append({"method": method, "url": url,
                          "params": dict(kwargs.get("params") or {}),
                          "headers": dict(kwargs.get("headers") or {}),
                          "json": kwargs.get("json")})
            plan = answer(method, url, kwargs)
            return _Resp(plan if isinstance(plan, dict) else http(200, plan),
                         method, url, kwargs, self)

        def get(self, url, **kwargs):
            return self._go("GET", url, kwargs)

        def post(self, url, **kwargs):
            return self._go("POST", url, kwargs)

    # NOT a class body: `ClientTimeout = ClientTimeout` inside one is a NameError,
    # because the assignment makes the name local to the class block and a class
    # body does not see the enclosing function's locals - the fake would then be
    # unbuildable, i.e. every test in this file errors in its own fixture.
    return types.SimpleNamespace(ClientSession=lambda *a, **k: Session(),
                                 ClientTimeout=ClientTimeout,
                                 ClientError=ClientError)


class _ReqH:
    """Enough of a FastAPI Request for the blob route: one header lookup."""

    def __init__(self, headers=None):
        self.headers = dict(headers or {})


class _GuardReq(_ReqH):
    """Enough of one for `main`'s middleware: method, url.path, query, headers."""

    def __init__(self, method, path, headers=None, query=""):
        super().__init__(headers)
        self.method = method
        self.url = type("U", (), {"path": path, "query": query})()
        self.client = None


class _Req:
    """A validated request body for the apply route."""

    def __init__(self, key=KEY, source=SOURCE):
        self.key = key
        self.source = source


def body_bytes(got):
    """The bytes a StreamingResponse (async iterator) or a Response (`.body`) is
    carrying - FastAPI's two ways of sending a body, which is why the blob
    route's 206 and its 404 have to be drained differently."""
    if hasattr(got, "body_iterator"):
        async def go():
            # `[...]`, not a bare async comprehension: `bytes.join` refuses an
            # async iterator ("can only join an iterable"), so the list form is
            # the one that materialises the stream.
            return b"".join([c if isinstance(c, bytes) else str(c).encode()
                             async for c in got.body_iterator])
        return asyncio.run(go())
    return got.body

def drain(aiter):
    """Read a byte iterator to the end in its own loop - `asyncio.run` cannot be
    nested, and `source_stream` already came back through one."""
    async def go():
        return b"".join([x async for x in aiter])
    return asyncio.run(go())


def catalog(tmp_path, rows=(ROW,)):
    (tmp_path / "grabby-tracks.json").write_text(json.dumps(list(rows)))


def land(track_dir, mods, landed=None, old=b"OLD" * 400):
    """Lay out one track folder and RECORD the library-side verbs of
    `apply_source` in the order they run.

    `_get_audio_metadata` is replaced with an ASYNC stand-in because the real one
    is awaited: a sync lambda returns a coroutine nobody awaits, RuntimeWarnings
    aside, and the duration silently arrives None - which would have made this
    test assert nothing about the duration the library is told to publish. Its
    answer uses ffprobe's OWN key spelling (`bitrate`, see
    `processor._get_audio_metadata`), so a consumer reading the wrong name fails
    here instead of quietly publishing None.

    `mark_tuned`'s stub records the source key it is handed: which cached blob
    became this track's file is the only record a MANUAL pick gets, because the
    ledger describes the run and ruling on it does not change that record.
    """
    track_dir.mkdir(parents=True, exist_ok=True)
    (track_dir / f"{ROW['videoId']}.mp3").write_bytes(old)
    sink = landed if landed is not None else []
    t = mods["tunester"]

    async def meta(path):
        return {"duration": 299.7, "bitrate": 160000}

    t._get_audio_metadata = meta
    t.apply_fixup = lambda vid, track, artist, title, year, dur=None: (
        sink.append(("fixup", vid, artist, title, year, dur))
        or dict(track, author=artist, title=title))
    t.mark_tuned = lambda vid, source_key=None: sink.append(("tuned", vid,
                                                             source_key))
    t.update_index_file = lambda: sink.append(("index",))
    return sink


# ---------------------------------------------- the query the ledger is keyed on

def test_the_panel_asks_with_the_tracks_own_tune_query(tmp_path, monkeypatch):
    catalog(tmp_path)
    # The retune path itself, not a hand-written string: the ledger is keyed by
    # the name the tuner was GIVEN, so the panel must ask with that same string.
    answers = scripted(**{
        "POST /api/tune": http(202, json.dumps({"id": "j1"}).encode()),
        "GET /api/job/j1": http(200, json.dumps({
            "status": "error", "artist": "Ministry", "title": "Bad Blood",
            "year": "1999", "error": "all sources exhausted"}).encode())})
    with _tree(monkeypatch, tmp_path, answers=answers) as (mods, calls, cache):
        t = mods["tunester"]
        done = []
        t.apply_fixup = lambda vid, track, artist, title, year, dur=None: (
            done.append((vid, artist, title, year)))
        name = t.ledger_name(ROW)
        session = t.aiohttp.ClientSession()
        asyncio.run(t._run_one(session, TUNESTER_URL, ROW["videoId"], ROW))
    sent = [c for c in calls if c["url"].endswith("/api/tune")]
    assert len(sent) == 1
    assert name == QUERY == sent[0]["json"]["name"], \
        "the panel's query and the tune request must be the same string"
    # A title-only row is still a name (the tuner searches it bare); a row with
    # nothing to search is an empty name, which is what makes `_run_one` refuse.
    with _tree(monkeypatch, tmp_path) as (mods2, calls2, cache2):
        t2 = mods2["tunester"]
        assert t2.ledger_name({"author": "", "title": "  Solo  "}) == "Solo"
        assert t2.ledger_name({"author": "", "title": ""}) == ""


def test_a_tuner_with_no_record_for_this_name_says_so(tmp_path, monkeypatch):
    answers = scripted(**{"default": http(
        404, b'{"error":"no attempt record for that name"}')})
    with _tree(monkeypatch, tmp_path, answers=answers) as (mods, calls, cache):
        got = asyncio.run(mods["tunester"].attempts("Nobody - Nothing"))
    assert got == {"found": False, "query": "Nobody - Nothing"}


def test_a_tuner_that_is_down_does_not_take_the_library_with_it(tmp_path, monkeypatch):
    catalog(tmp_path)
    answers = broken(OSError("connection refused"))
    with _tree(monkeypatch, tmp_path, answers=answers) as (mods, calls, cache):
        got = asyncio.run(mods["tunester"].attempts("Ministry - Bad Blood"))
        assert got["found"] is False and got["query"] == "Ministry - Bad Blood"
        assert "connection refused" in got["error"]
        # What the owner sees is the panel's answer, not a 500: the route turns
        # this into "no evidence" plus the name it asked about.
        out = asyncio.run(mods["api.routes"].get_track_sources(ROW["videoId"]))
    assert out["found"] is False and out["query"] == QUERY
    assert out["library"]["video_id"] == ROW["videoId"]


def test_a_tuner_that_answered_hands_the_ledger_through(tmp_path, monkeypatch):
    body = json.dumps({"key": KEY, "artist": "Ministry", "title": "Bad Blood",
                       "outcome": "delivered",
                       "attempts": [{"gate": "acoustid", "result": "rejected"}]})
    with _tree(monkeypatch, tmp_path, answers=scripted(**{
            "default": http(200, body.encode())})) as (mods, calls, cache):
        got = asyncio.run(mods["tunester"].attempts(QUERY))
    asked = calls[-1]
    assert got["found"] is True and got["outcome"] == "delivered"
    assert got["query"] == QUERY
    assert asked["params"] == {"name": QUERY}
    assert asked["headers"] == {}, "a ledger read needs no partition header"


# ------------------------------------------------------------- auditioning bytes

def test_auditioning_relays_range_answers(tmp_path, monkeypatch):
    """Seeking is the whole point: 206 + Content-Range pass through, and
    Content-Length is not duplicated onto a partial body."""
    answers = scripted(**{"default": http(
        206, headers={"content-type": "audio/flac", "accept-ranges": "bytes",
                      "content-range": "bytes 0-99/4096", "content-length": "100",
                      "content-disposition": 'inline; filename="a.flac"',
                      "x-pool-path": "/tunester/internal/blob"},
        chunks=[b"S" * 100])})
    with _tree(monkeypatch, tmp_path, answers=answers) as (mods, calls, cache):
        status, headers, body = asyncio.run(mods["tunester"].source_stream(
            "source", KEY, "bytes=0-99"))
        data = drain(body)
    assert status == 206 and data == b"S" * 100
    assert headers["content-range"] == "bytes 0-99/4096"
    assert headers["content-type"] == "audio/flac"
    assert headers["accept-ranges"] == "bytes"
    assert "content-length" not in headers, "a second length on a partial body"
    assert "x-pool-path" not in headers, "tunester internals are not the browser's"


def test_a_full_audition_keeps_its_length_and_sends_no_range(tmp_path, monkeypatch):
    answers = scripted(**{"default": http(200, chunks=[b"T" * 512],
                                         headers={"content-type": "audio/mpeg",
                                                  "content-length": "512"})})
    with _tree(monkeypatch, tmp_path, answers=answers) as (mods, calls, cache):
        status, headers, body = asyncio.run(mods["tunester"].source_stream(
            "delivery", KEY))
        data = drain(body)
    assert status == 200 and data == b"T" * 512
    assert headers["content-length"] == "512" and "content-range" not in headers
    assert all(c["headers"] == {} for c in calls), \
        "a range-less audition must not send a Range header"
    assert calls[0]["url"] == f"{TUNESTER_URL}/api/delivery/{KEY}"


def test_auditioning_reports_a_blob_that_was_evicted(tmp_path, monkeypatch):
    answers = scripted(**{"default": http(404, b'{"error": "not cached"}',
                                         headers={"content-type":
                                                  "application/json"})})
    with _tree(monkeypatch, tmp_path, answers=answers) as (mods, calls, cache):
        status, headers, body = asyncio.run(mods["tunester"].source_stream(
            "source", KEY))
        data = drain(body)
    assert status == 404 and data == b'{"error": "not cached"}'
    assert headers["content-type"] == "application/json"


def test_only_a_transport_failure_raises(tmp_path, monkeypatch):
    with _tree(monkeypatch, tmp_path, answers=broken(
            OSError("socket reset"))) as (mods, calls, cache):
        with pytest.raises(RuntimeError, match="blob fetch failed"):
            asyncio.run(mods["tunester"].source_stream("source", KEY))


# --------------------------------------------------------------------- the routes

def test_the_panel_reports_the_library_alongside_the_evidence(tmp_path, monkeypatch):
    catalog(tmp_path)
    row = {"gate": "acoustid", "result": "rejected", "why": "live version",
           "key": SOURCE, "bytes": 21200, "ext": "flac", "uploader": "Usenet",
           "title": "Bad Blood (live)",
           "acoustid": {"best": 0.99, "nrecs": 6, "top": "a",
                        "matched": ["r", "Bad Blood (live)", "rel", 0.99]},
           "llm": {"version": "live", "match": False, "reason": "crowd"},
           "answers": [{"state": "fresh", "kind": "reference",
                        "source": ACOUSTID_URL, "saved": 1700000000.0,
                        "age": 12.0, "store": "lookups"}]}
    body = json.dumps({"key": KEY, "outcome": "delivered",
                       "attempts": [row]}).encode()
    with _tree(monkeypatch, tmp_path, answers=scripted(**{
            "default": http(200, body)})) as (mods, calls, cache):
        mp3 = cache / ROW["videoId"]
        mp3.mkdir(parents=True)
        (mp3 / f"{ROW['videoId']}.mp3").write_bytes(b"ID3" + b"M" * 5000)

        # ffprobe's stream key is `bitrate` (processor._get_audio_metadata); the
        # route must read THAT name and publish it as `bit_rate`.
        async def meta(path):
            return {"duration": 299.7, "bitrate": 160000}
        mods["processor"]._get_audio_metadata = meta
        out = asyncio.run(mods["api.routes"].get_track_sources(ROW["videoId"]))
    assert out["found"] is True and len(out["attempts"]) == 1
    got = out["attempts"][0]
    # The panel's value over "tuner said no": WHO answered, and how old that
    # answer is. A 99 % veto served from a stored reply is a different claim from
    # one the service gave this minute - exactly what a person needs in front of
    # a rejection they are being asked to overrule.
    assert got["answers"][0]["state"] == "fresh"
    assert got["answers"][0]["source"] == ACOUSTID_URL
    assert got["answers"][0]["age"] == 12.0
    assert got["acoustid"]["best"] == 0.99 and got["llm"]["version"] == "live"
    assert out["library"] == {"video_id": ROW["videoId"], "artist": "Ministry",
                              "title": "Bad Blood (1999)", "tuned": False,
                              "duration": 299.7, "bit_rate": 160000,
                              "tuned_source": None, "bytes": 5003}
    # The evidence shown IS this row's: the name asked about is the row's own
    # tune query.
    assert out["query"] == QUERY


def test_the_panel_answers_even_with_no_file_and_no_tuner(tmp_path, monkeypatch):
    """A row whose audio went missing, and a tuner that has never heard of it,
    still get a readable panel: `bytes` None and `found` false, not an error."""
    catalog(tmp_path)
    with _tree(monkeypatch, tmp_path, answers=scripted(**{"default": http(
            404, b'{"error":"no attempt record for that name"}')})) as (
            mods, calls, cache):
        out = asyncio.run(mods["api.routes"].get_track_sources(ROW["videoId"]))
    assert out["found"] is False and out["library"]["bytes"] is None
    assert out["library"]["duration"] == 300.0, "the catalog's own duration"


def test_an_unknown_track_is_404_on_every_sources_verb(tmp_path, monkeypatch):
    from fastapi import HTTPException
    catalog(tmp_path)
    with _tree(monkeypatch, tmp_path) as (mods, calls, cache):
        routes = mods["api.routes"]
        for coro in (routes.get_track_sources("nope"),
                     routes.get_track_source_blob("nope", "source", KEY, _ReqH()),
                     routes.apply_track_source("nope", _Req())):
            with pytest.raises(HTTPException) as e:
                asyncio.run(coro)
            assert e.value.status_code == 404
            assert e.value.detail == "Track not found"


def test_the_blob_route_validates_the_store_and_the_key(tmp_path, monkeypatch):
    from fastapi import HTTPException
    catalog(tmp_path)
    with _tree(monkeypatch, tmp_path) as (mods, calls, cache):
        routes = mods["api.routes"]

        def code(store, key):
            try:
                asyncio.run(routes.get_track_source_blob(ROW["videoId"], store,
                                                        key, _ReqH()))
            except HTTPException as e:
                return e.status_code, e.detail
            return None, None

        assert code("deliveries", KEY)[0] == 404, "a typo'd store is not a store"
        for bad in ("short", "ZZZ", "e" * 39, "e" * 41, "", None):
            got = code("source", bad)
            assert got[0] == 400 and "40-hex" in got[1], bad
        assert calls == [], "a bad key must not fetch anything"


def test_the_blob_route_relays_status_headers_and_body(tmp_path, monkeypatch):
    catalog(tmp_path)
    answers = scripted(**{"default": http(206, chunks=[b"A" * 128],
                                         headers={"content-type": "audio/flac",
                                                  "accept-ranges": "bytes",
                                                  "content-range":
                                                  "bytes 0-127/512"})})
    with _tree(monkeypatch, tmp_path, answers=answers) as (mods, calls, cache):
        got = asyncio.run(mods["api.routes"].get_track_source_blob(
            ROW["videoId"], "source", KEY, _ReqH({"range": "bytes=0-127"})))
    assert got.status_code == 206
    assert got.headers["content-range"] == "bytes 0-127/512"
    assert got.headers["content-type"] == "audio/flac"
    assert body_bytes(got) == b"A" * 128
    assert calls[0]["headers"] == {"Range": "bytes=0-127"}, \
        "the browser's Range has to reach tunester or seeking is lost"

    # A blob tunester no longer holds keeps tunester's answer - status AND body -
    # so a stale panel says "not cached" instead of showing a dead player.
    with _tree(monkeypatch, tmp_path, answers=scripted(**{"default": http(
            404, b'{"error": "not cached"}',
            headers={"content-type": "application/json"})})) as (m2, c2, cache2):
        got = asyncio.run(m2["api.routes"].get_track_source_blob(
            ROW["videoId"], "delivery", KEY, _ReqH()))
    assert got.status_code == 404 and got.body == b'{"error": "not cached"}'


def test_a_tuner_that_cannot_be_reached_is_502_with_the_reason(tmp_path, monkeypatch):
    from fastapi import HTTPException
    catalog(tmp_path)
    with _tree(monkeypatch, tmp_path, answers=broken(
            OSError("connection refused"))) as (mods, calls, cache):
        with pytest.raises(HTTPException) as e:
            asyncio.run(mods["api.routes"].get_track_source_blob(
                ROW["videoId"], "source", KEY, _ReqH()))
    assert e.value.status_code == 502
    assert "connection refused" in e.value.detail, \
        "the reason must reach the panel, not just the fact of failure"


# ------------------------------------------------- the override door and its guard

def test_only_the_rewrite_needs_the_token(tmp_path, monkeypatch):
    """The hub gateway forwards ANY member's request, so the verb that replaces
    library audio is guarded like deletion and a tag rewrite while the read on
    the SAME path stays open like every other library read."""
    with _tree(monkeypatch, tmp_path) as (mods, calls, cache):
        guard = mods["main"].verify_guarded_token

        async def call_next(req):
            return "PASSED"

        def ask(method, path, token=None):
            headers = {} if token is None else {"x-grabby-token": token}
            return asyncio.run(guard(_GuardReq(method, path, headers),
                                     call_next))

        for bad in (None, "wrong-token"):
            res = ask("POST", "/tracks/vidAAA/sources", bad)
            assert res.status_code == 401, bad
        assert ask("POST", "/tracks/vidAAA/sources", TOKEN) == "PASSED"
        for path in ("/tracks/vidAAA/sources",
                     f"/tracks/vidAAA/sources/blob/source/{KEY}"):
            assert ask("GET", path) == "PASSED", f"{path} is a read"
        # The neighbours must not have moved: a run request stays open (the queue
        # panel POSTs it), a tag rewrite and every destructive verb stay behind
        # the token.
        assert ask("POST", "/tracks/vidAAA/meta").status_code == 401
        assert ask("POST", "/tracks/vidAAA/meta", TOKEN) == "PASSED"
        assert ask("POST", "/tracks/tunester") == "PASSED"
        assert ask("POST", "/tracks/reset-source").status_code == 401
        assert ask("POST", "/tracks/tunester/clear").status_code == 401
        assert ask("DELETE", "/tracks/vidAAA").status_code == 401
        assert ask("GET", "/tracks") == "PASSED"


def test_a_listen_session_or_api_key_can_replace_the_browser_token(
        tmp_path, monkeypatch):
    with _tree(monkeypatch, tmp_path,
               answers=lambda method, url, kwargs: (
                   http(200) if (
                       kwargs["headers"].get("Cookie") == "listen_sess=valid"
                       or kwargs["headers"].get("Authorization") == "Bearer lk_valid"
                       or "key=lk_valid" in url
                   ) else http(401)),
               HUB_SLUG="family", HUB_AUTH_URL="http://listen.test:8099") as (
                   mods, calls, cache):
        guard = mods["main"].verify_guarded_token

        async def call_next(req):
            return "PASSED"

        def ask(headers=None, query=""):
            req = _GuardReq("POST", "/tracks/vidAAA/sources", headers, query)
            return asyncio.run(guard(req, call_next))

        # No X-Grabby-Token is needed when hubauth accepts the Listen identity.
        assert ask({"cookie": "listen_sess=valid"}) == "PASSED"
        assert ask({"authorization": "Bearer lk_valid"}) == "PASSED"
        assert ask(query="key=lk_valid") == "PASSED"
        assert ask({"x-grabby-token": "wrong",
                    "cookie": "listen_sess=valid"}) == "PASSED"
        assert ask({"cookie": "listen_sess=bad"}).status_code == 401
        assert ask().status_code == 401
        assert calls and all("/gate/family" in c["url"] for c in calls)


def test_the_apply_posts_the_song_and_both_keys(tmp_path, monkeypatch):
    from fastapi import HTTPException
    catalog(tmp_path)
    answers = scripted(**{
        "POST /api/apply": http(202, json.dumps({"id": "job7"}).encode()),
        "GET /api/job/job7": http(200, json.dumps({
            "status": "done", "file": "/nowhere/x.mp3", "artist": "Ministry",
            "title": "Bad Blood", "year": "1999",
            "filename": "Ministry - Bad Blood (1999).mp3"}).encode()),
        "GET /api/dl/job7": http(200, chunks=[b"ID3" + b"NEW" * 300])})
    with _tree(monkeypatch, tmp_path, answers=answers) as (mods, calls, cache):
        track_dir = cache / ROW["videoId"]
        land(track_dir, mods)
        got = asyncio.run(mods["tunester"].apply_source(ROW["videoId"], ROW,
                                                       KEY, SOURCE))
    posts = [c for c in calls if c["url"].endswith("/api/apply")]
    assert len(posts) == 1
    assert posts[0]["json"] == {"key": KEY, "source": SOURCE, "name": QUERY}, \
        "the apply names the SONG, so a stale panel cannot deliver another song"
    assert got["artist"] == "Ministry" and got["duration"] == 299.7
    # Key validation is the ROUTE's job, and it happens before anything is sent.
    with _tree(monkeypatch, tmp_path) as (m2, c2, cache2):
        def post(key, source):
            try:
                return asyncio.run(m2["api.routes"].apply_track_source(
                    ROW["videoId"], _Req(key, source)))
            except HTTPException as e:
                return e.status_code, e.detail
        for bad in (("nope", SOURCE), (KEY, "zz"), ("", ""), ("E" * 40, SOURCE),
                    (None, SOURCE)):
            got = post(*bad)
            assert got[0] == 400 and "40-hex" in got[1], bad
        assert c2 == [], "a rejected request must not touch the tuner"


def test_a_pick_lands_like_a_retune_and_carries_the_partition(tmp_path, monkeypatch):
    """The hub promise: the pick reuses the retune path (hardlink the shared
    blob, fixup, tuned flag, index rebuild, radio sidecar dropped) and tags every
    tuner call with this partition; a standalone deploy tags nothing."""
    blob_dir = tmp_path / "pool" / "blobs" / "d"
    blob_dir.mkdir(parents=True)
    blob = blob_dir / "ab"
    blob.write_bytes(b"ID3" + b"NEW" * 900)
    answers = scripted(**{
        "POST /api/apply": http(202, json.dumps({"id": "job7"}).encode()),
        "GET /api/job/job7": http(200, json.dumps({
            "status": "done", "file": str(blob), "artist": "Ministry",
            "title": "Bad Blood", "year": "1999",
            "filename": "Ministry - Bad Blood (1999).mp3"}).encode()),
        "GET /api/dl/job7": http(200, headers={"X-Pool-Path": str(blob)},
                                 chunks=[])})
    with _tree(monkeypatch, tmp_path, answers=answers,
              GRABBY_PARTITION_SLUG="family") as (mods, calls, cache):
        track_dir = cache / ROW["videoId"]
        landed = land(track_dir, mods)
        stale = track_dir / f"{ROW['videoId']}.mp3.tr64k.mp3"
        stale.write_bytes(b"STALE-RADIO-COPY")
        got = asyncio.run(mods["tunester"].apply_source(ROW["videoId"], ROW,
                                                       KEY, SOURCE))
    mp3 = track_dir / f"{ROW['videoId']}.mp3"
    assert mp3.read_bytes() == b"ID3" + b"NEW" * 900
    assert mp3.stat().st_ino == blob.stat().st_ino, \
        "a hub delivery is LINKED, so N partitions cost one download"
    assert not stale.exists(), "the radio transcode of the OLD audio must go"
    assert got["artist"] == "Ministry" and got["year"] == "1999"
    assert got["duration"] == 299.7 and got["track"]["title"] == "Bad Blood"
    assert landed == [("fixup", ROW["videoId"], "Ministry", "Bad Blood",
                       "1999", 299.7), ("tuned", ROW["videoId"], SOURCE),
                      ("index",)], \
        "the pick goes through the retune path, not a second way, and records " \
        "the blob it chose"
    assert sorted(p.name for p in track_dir.iterdir()) == [
        f"{ROW['videoId']}.mp3"], "no scratch in the folder DrivePod audits"
    assert all(c["headers"] == {"X-Partition-Slug": "family"} for c in calls), \
        "the shared pool must know which partition made this pick"
    assert {c["url"] for c in calls} == {f"{TUNESTER_URL}/api/apply",
                                         f"{TUNESTER_URL}/api/job/job7",
                                         f"{TUNESTER_URL}/api/dl/job7"}

    # Standalone (no slug configured): the same call sends NO header at all, and
    # a tuner with no blob store is served by streaming its bytes out.
    answers2 = scripted(**{
        "POST /api/apply": http(202, json.dumps({"id": "j2"}).encode()),
        "GET /api/job/j2": http(200, json.dumps({
            "status": "done", "file": "/nowhere/x.mp3", "artist": "A",
            "title": "B"}).encode()),
        "GET /api/dl/j2": http(200, chunks=[b"ID3" + b"STREAM" * 300])})
    with _tree(monkeypatch, tmp_path, answers=answers2) as (m2, c2, cache2):
        track_dir2 = cache2 / ROW["videoId"]
        land(track_dir2, m2)
        asyncio.run(m2["tunester"].apply_source(ROW["videoId"], ROW, KEY, SOURCE))
    assert all(c["headers"] == {} for c in c2), "no slug, no header, as today"
    assert (track_dir2 / f"{ROW['videoId']}.mp3").read_bytes() == \
        b"ID3" + b"STREAM" * 300


def test_an_apply_that_never_landed_leaves_the_tracks_audio_alone(tmp_path, monkeypatch):
    answers = scripted(**{"POST /api/apply": http(500, b"pool is out of disk")})
    with _tree(monkeypatch, tmp_path, answers=answers) as (mods, calls, cache):
        track_dir = cache / ROW["videoId"]
        landed = land(track_dir, mods)
        with pytest.raises(RuntimeError, match="pool is out of disk"):
            asyncio.run(mods["tunester"].apply_source(ROW["videoId"], ROW, KEY,
                                                     SOURCE))
        assert (track_dir / f"{ROW['videoId']}.mp3").read_bytes() == b"OLD" * 400
        assert not list(track_dir.glob("*.tunester.mp3")), "no scratch left"
        assert landed == [], "a pick that never landed renamed nothing"

    # A job that ERRORS is reported with tunester's reason, and nothing moves:
    # a stale panel's expired blob must not half-apply.
    answers2 = scripted(**{
        "POST /api/apply": http(202, json.dumps({"id": "j3"}).encode()),
        "GET /api/job/j3": http(200, json.dumps({
            "status": "error", "error": "those source bytes are no longer "
                                         "cached"}).encode())})
    with _tree(monkeypatch, tmp_path, answers=answers2) as (m2, c2, cache2):
        track_dir2 = cache2 / ROW["videoId"]
        landed2 = land(track_dir2, m2, old=b"KEEP" * 40)
        with pytest.raises(RuntimeError, match="no longer cached"):
            asyncio.run(m2["tunester"].apply_source(ROW["videoId"], ROW, KEY,
                                                   SOURCE))
        assert landed2 == []
        assert (track_dir2 / f"{ROW['videoId']}.mp3").read_bytes() == b"KEEP" * 40


# ---------------------------------------------------------- the panel is wired

def test_the_panel_is_wired_to_the_routes_the_hub_serves(tmp_path):
    """The URLs the vendored frontend builds must be the routes above spelled the
    same way, because the hub mounts the app under `/l/<slug>/grabby/` and the
    player's `src` resolves relative to THAT mount."""
    appjs = open(os.path.join(GRABBY_DIR, "static", "js", "app.js"),
                 encoding="utf-8").read()
    html = open(os.path.join(GRABBY_DIR, "static", "index.html"),
                encoding="utf-8").read()
    # Derived from the page's own base URI, so a mount prefix is carried for free
    # (a standalone box has none) - the same convention as the YT link.
    assert 'new URL(".", document.baseURI)' in appjs
    assert "${API}/tracks/${encodeURIComponent(vid)}/sources/blob/${store}/" in appjs
    assert '<audio class="src-audio" controls preload="metadata" src="' in appjs
    # The override posts to the GUARDED path, and the buttons exist to press.
    assert "/sources`, {" in appjs, "the pick must POST, not GET"
    assert "btn-source-use" in appjs and "btn-sources-track" in appjs
    # Cache-bust bumped: the gateway serves this file, and a stale copy would
    # ship a panel that posts the wrong shape to a guarded route.
    assert "app.js?v=32" in html
    assert 'id="sources-modal"' in html and 'id="sources-body"' in html
    # Escaping checked as a PROPERTY of the panel's own region rather than
    # against hand-copied substrings (which here sliced a range the renderer had
    # already moved out of, so a `title="..."` carried on another line would have
    # "passed" while being unescaped): no attribute may be built from a ledger
    # field or the video id without `escAttr`, because release names come from
    # Usenet post subjects and YouTube titles and quote a `"` or a `>` of their
    # own.
    region = appjs[appjs.index("function srcAnswers("):
                   appjs.index("async function loadSources(")]
    bad = []
    for m in re.finditer(r'([A-Za-z-]+)="(?:`\s*\+|\$\{([^{}]*)\})', region):
        tail = (m.group(2) or "") + region[m.end():m.end() + 60]
        value = tail.split("</")[0]
        if re.search(r"\ba\.[a-z]|\bvid\b", value) and "escAttr(" not in value[:55]:
            bad.append((m.group(1), value[:60]))
    assert not bad, f"unescaped attributes in the panel: {bad}"
    assert region.count("escAttr(") >= 4, "the panel stopped escaping at all"


def test_a_landed_pick_lets_the_panel_read_again(tmp_path):
    """`sourcesBusy` is the panel's one-request-at-a-time lock, and `loadSources`
    opens by REFUSING when it is set. The apply handler therefore had to give up
    its own claim before asking for the re-read that shows the pick landed: it
    did not, and a successful press left the panel on the press's own state for
    the rest of the session - button still "Applying...", every row still
    disabled, the library line still describing the OLD file - because the
    innerHTML that re-enables the buttons was never written. Assert the ORDER,
    not just the presence of the two statements: releasing after the call is the
    bug, and a `finally` that also clears the flag is no help when the refresh
    already returned without doing anything.
    """
    appjs = open(os.path.join(GRABBY_DIR, "static", "js", "app.js"),
                 encoding="utf-8").read()
    region = appjs[appjs.index("const useBtn = e.target.closest('.btn-source-use');"):
                   appjs.index("function closeSources(")]
    assert "if (sourcesBusy) return;" in appjs[
        appjs.index("async function loadSources("):], \
        "loadSources still refuses while the lock is held - so the ORDER below is load-bearing"
    release = region.index("sourcesBusy = false;")
    refresh = region.index("await loadSources(")
    assert release < refresh, \
        "the handler must release the lock BEFORE calling loadSources"
    assert region.count("sourcesBusy = false;") >= 2, \
        "the failure path still has to release it"
    assert "buttons.forEach(b => { b.disabled = false; });" in region, \
        "a failed press re-enables the rows it disabled"


# --------------------------------------------- what a pick leaves on the track

def test_a_pick_records_which_blob_became_the_tracks_audio(tmp_path, monkeypatch):
    """The ledger describes the RUN; a person overruling it changes no row there.

    So the ONLY place a manual pick is written is the track itself: `tunedSource`
    in the catalog row, in the per-item JSON and in the index entry that copies
    it - and `GET /tracks/<vid>/sources` hands it back as `library.tuned_source`,
    which is what marks the chosen row as this track's audio in the panel. Run
    against the REAL catalog/sidecar/index writers (only ffprobe is stood in
    for), because the whole value of the marker is that it survives to the next
    read.
    """
    catalog(tmp_path)
    answers = scripted(**{
        "POST /api/apply": http(202, json.dumps({"id": "job7"}).encode()),
        "GET /api/job/job7": http(200, json.dumps({
            "status": "done", "file": "/nowhere/x.mp3", "artist": "Ministry",
            "title": "Bad Blood", "year": "1999",
            "filename": "Ministry - Bad Blood (1999).mp3"}).encode()),
        "GET /api/dl/job7": http(200, chunks=[b"ID3" + b"PICK" * 300])})
    with _tree(monkeypatch, tmp_path, answers=answers) as (mods, calls, cache):
        track_dir = cache / ROW["videoId"]
        track_dir.mkdir(parents=True)
        (track_dir / f"{ROW['videoId']}.mp3").write_bytes(b"OLD" * 400)
        sidecar = track_dir / f"{ROW['videoId']}.json"
        sidecar.write_text(json.dumps({
            **ROW, "createdAt": "2026-01-01T00:00:00+00:00",
            "drivePodOnlyKey": "kept, because nothing here manages it"}))

        async def meta(path):
            return {"duration": 299.7, "bitrate": 160000}
        mods["tunester"]._get_audio_metadata = meta
        mods["processor"]._get_audio_metadata = meta
        asyncio.run(mods["tunester"].apply_source(ROW["videoId"], ROW, KEY, SOURCE))

        data = json.loads(sidecar.read_text())
        assert data["tuned"] is True and data["tunedSource"] == SOURCE
        assert data["title"] == "Bad Blood (1999)" and data["duration"] == 299.7
        assert data["drivePodOnlyKey"] == "kept, because nothing here manages it", \
            "the sidecar is MERGED: DrivePod's own keys survive a pick"
        assert data["createdAt"] == "2026-01-01T00:00:00+00:00", \
            "and its ownership marker is not the pick's business"
        cat = mods["db"].load_catalog()
        assert cat[0]["tuned"] is True and cat[0]["tunedSource"] == SOURCE, \
            "the catalog agrees with the sidecar"
        index = json.loads((cache / "grabby-index.json").read_text())
        assert index[0]["tunedSource"] == SOURCE, "DrivePod reads the index"
        assert (track_dir / f"{ROW['videoId']}.mp3").read_bytes() == b"ID3" + b"PICK" * 300
        out = asyncio.run(mods["api.routes"].get_track_sources(ROW["videoId"]))
    assert out["library"]["tuned_source"] == SOURCE, \
        "the panel is told which row became this track's file"
    assert out["library"]["bit_rate"] == 160000


def test_the_next_delivery_clears_a_stale_pick(tmp_path, monkeypatch):
    """`mark_tuned` is the marker's only writer, so the retune path - which hands
    it no source key - must clear it. A fresh automatic delivery is explained by
    that run's own delivered row; a key left over from yesterday's pick would go
    on marking a REFUSED row as the library's copy, on a file it is not."""
    catalog(tmp_path)
    with _tree(monkeypatch, tmp_path) as (mods, calls, cache):
        track_dir = cache / ROW["videoId"]
        track_dir.mkdir(parents=True)
        sidecar = track_dir / f"{ROW['videoId']}.json"
        sidecar.write_text(json.dumps(dict(ROW, tuned=True, tunedSource=SOURCE)))
        mods["tunester"].mark_tuned(ROW["videoId"])
        data = json.loads(sidecar.read_text())
        assert data["tuned"] is True and data["tunedSource"] is None
        assert mods["db"].load_catalog()[0]["tunedSource"] is None, \
            "catalog and sidecar move together"

        mods["tunester"].mark_tuned(ROW["videoId"], SOURCE)
        assert json.loads(sidecar.read_text())["tunedSource"] == SOURCE
        assert mods["db"].load_catalog()[0]["tunedSource"] == SOURCE


# ------------------------------------------------- the panel's own two readings

def test_the_panel_marks_a_pick_as_current_and_dates_the_row(tmp_path):
    """The panel's value dies if it cannot say which row IS the library's file.

    The ledger still calls that row REJECTED (the run that refused it is the
    record), so the only thing that can mark it is the key the track carries; a
    delivered run needs no such hint and falls back to the delivered row. And a
    `posted` that prints as `1596-29-42` is a release epoch read as a YouTube
    YYYYMMDD - a date the owner cannot judge a release on.
    """
    appjs = open(os.path.join(GRABBY_DIR, "static", "js", "app.js"),
                 encoding="utf-8").read()
    css = open(os.path.join(GRABBY_DIR, "static", "css", "style.css"),
               encoding="utf-8").read()
    # The pick's key is preferred to the run's delivered row, and it is the key
    # spelled the way the route emits it.
    assert "lib.tuned_source" in appjs, "the route emits tuned_source"
    pick = re.search(r"const currentKey = \(([^;]*?);", appjs, re.S)
    assert pick and "tuned_source" in pick.group(1) and \
        "result === 'delivered'" in pick.group(1), \
        "currentKey must be the pick first, then the delivered row"
    assert "srcRow(a, lib.video_id || '',\n      currentKey)" in appjs, \
        "and that key is what the rows are rendered against"
    # A pick must not look like an untouched refusal.
    assert re.search(r"\.src-current \.src-size::after \{[^}]*in use", css), \
        "the row the library is holding says so"
    facts = re.search(r"const facts = \[[^;]*?;", appjs, re.S)
    assert facts and "posted ${fmtWhen(a.posted)}Z" in facts.group(0), \
        "posted is epoch seconds, so it prints as a date, not 1596-29-42"
    assert "fmtUploadDate" not in appjs, "the YYYYMMDD slicer is gone with its bug"
