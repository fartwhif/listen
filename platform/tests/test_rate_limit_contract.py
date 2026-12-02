"""The throttle key: what the gateway WRITES is what the backend READS.

DrivePod's backend now caps its own /api surface (2026-12-02, the second Code
Scanning round — 4 `js/missing-rate-limiting` alerts on handlers that were
unauthenticated AND expensive: a folder sweep, a 15 s GrabbyTube call, an mp3
Range stream, a DB-backed purge). In this container the cap is only correct if the
KEY is right, and the key comes from two headers this repo produces:

- `X-Partition-Slug`, a per-mount literal `gen-conf` puts on every upstream request;
- `X-User`, set from the gate's own answer (`auth_request_set $gate_user
  $upstream_http_x_user`), so a client-sent `X-User` is OVERWRITTEN.

Both matter because every request reaching a partition's backend arrives from this
container's own nginx, i.e. from 127.0.0.1: an IP-keyed limiter would hand a whole
partition ONE bucket, so one throttled member would freeze its siblings' playback and
the vault exporter's UA push would spend from the same purse as a human. A name-only
key would in turn be claimable by whoever could set a header — which is why the
gateway, not the client, is the one naming it.

So the assertions are about a contract between two files that must agree on two
strings and one order:

  * every gated API location writes BOTH names, and X-User from `$gate_user`
    (never `$http_x_user`);
  * the vendored backend reads EXACTLY those names in `rateLimitKey`, mounts the
    limiter on the `/api` prefix, and mounts it AFTER the body parsers and BEFORE
    the first `/api` route;
  * the hub mount is stripped from `req.url` before the limiter mounts, else
    `/l/owner/api/…` would miss `app.use('/api', …)` and nothing would be capped;
  * `trust proxy` is never turned on: this gateway appends the address its own peer
    sent — the VPS, seen through a WireGuard mesh, so a mesh peer can forge an XFF
    entry — and a forged header must not choose a bucket;
  * the exporter's push carries the slug header, so it lands in its partition's
    machine bucket rather than the shared loopback one, and never in a member's;
  * the regexes the same round bounded stay bounded, because the hub is where a
    5 MB yt-dlp stderr line actually arrives.

A rename on either side fails here, not in production — where the only symptom would
be "everyone shares one bucket", invisible until someone's playback starts 429-ing.
"""
import importlib
import json
import os
import re

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
PLATFORM = os.path.dirname(HERE)
REPO = os.path.dirname(PLATFORM)

gen = importlib.import_module("gen-conf")

from conftest import clean_env  # noqa: E402,F401  (fixture, used below)
from test_gen_conf import TWO, locations  # noqa: E402
from test_session_gate import vendored  # noqa: E402


@pytest.fixture
def two(clean_env, tmp_path, monkeypatch):
    """A front partition plus a shared member on its vault: the shape where one
    machine (127.0.0.1) carries several tenants' traffic, which is exactly what a
    throttle key has to survive."""
    path = tmp_path / "partitions.json"
    path.write_text(json.dumps(TWO, indent=2) + "\n")
    monkeypatch.setattr(gen, "REGISTRY", str(path))
    monkeypatch.setattr(gen, "DATA", str(tmp_path / "data"))
    monkeypatch.setattr(gen, "STACK", "/srv/stack")
    return gen.load_registry()


def read(*parts) -> str:
    with open(vendored(*parts), encoding="utf-8") as fh:
        return fh.read()


SERVER = read("drivepod", "backend", "src", "server.ts")
EXPORTER = read("vault", "cookie_exporter.py")
BACKEND_PKG = json.loads(read("drivepod", "backend", "package.json"))

LIMITER_MARK = "app.use('/api', rateLimit("


# ---- the producer: the gateway writes both names, from the gate -------------

def test_every_gated_api_location_names_the_partition_and_the_member(two):
    body = gen.nginx_locations(two)
    for name, block in locations(body):
        if not name or not name.endswith("/api/") or "proxy_pass" not in block:
            continue
        assert 'proxy_set_header X-Partition-Slug "' in block, name
        assert "proxy_set_header X-User $gate_user;" in block, name


def test_x_user_is_the_gate_answer_never_the_clients_header(two):
    """`$http_x_user` IS the client's header. Reading it would let any caller pick
    which throttle bucket — and whose progress file — it lands in."""
    body = gen.nginx_locations(two)
    assert "$http_x_user" not in body, "$http_x_user leaked into a generated location"
    api = dict(locations(body))["/l/family/api/"]
    assert "auth_request_set $gate_user $upstream_http_x_user;" in api
    assert "proxy_set_header X-User $gate_user;" in api


# ---- the consumer: the vendored backend reads exactly those names -----------

def test_the_rate_limit_key_reads_the_two_headers_the_gateway_writes():
    start = SERVER.index("export function rateLimitKey")
    body = SERVER[start:SERVER.index("\n}", start) + 2]
    assert "req.headers['x-partition-slug']" in body, body
    assert "req.headers['x-user']" in body, body
    # Nothing a caller controls may decide a bucket besides those two: XFF must not
    # appear in the function at all, and `req.ip` may appear only as the fall-through.
    assert "forwarded-for" not in body.lower(), body
    lines = body.split("\n")
    ip_lines = [l for l in lines if "req.ip" in l]
    assert len(ip_lines) == 1, lines
    assert ip_lines[0].lstrip().startswith("return "), \
        "the peer address must be the fallback branch, not a preference"
    # ipKeyGenerator is what bounds store growth for the ip-keyed branch.
    assert "ipKeyGenerator" in body, body


def test_the_limiter_mounts_on_the_api_prefix_with_real_numbers(two):
    # LIMITER_MARK is CODE text with live parens; escape it or `rateLimit(` becomes an
    # extra capturing group and the search dies with "unterminated subpattern".
    m = re.search(re.escape(LIMITER_MARK) + r"\{(.*?)\}\)\);", SERVER, re.S)
    assert m, "no `app.use('/api', rateLimit({…}))` mount in the vendored backend"
    opts = m.group(1)
    assert "windowMs: RATE_LIMIT_WINDOW_MS" in opts, opts
    assert "limit: RATE_LIMIT_MAX" in opts, opts
    assert "keyGenerator: rateLimitKey" in opts, opts
    assert "standardHeaders: true" in opts and "legacyHeaders: false" in opts, opts
    assert not re.search(r"\bmax:", opts), "`max` is the deprecated spelling of `limit`"
    decl = SERVER[SERVER.index("const RATE_LIMIT_WINDOW_MS"):
                  SERVER.index("export function rateLimitKey")]
    window = int(re.search(r"RATE_LIMIT_WINDOW_MS = ([\d_]+)", decl).group(1)
                 .replace("_", ""))
    cap = int(re.search(r"RATE_LIMIT_MAX = (\d+)", decl).group(1))
    # Sizing is measured upstream (the hub's own access log peaked at 24 req/min for a
    # WHOLE partition), so a cap under a member's peak or a window far off a minute
    # means someone changed the number without re-measuring.
    assert window == 60_000, window
    assert 100 <= cap <= 1_000, cap


def test_the_mount_runs_after_the_body_parsers_and_before_the_first_route():
    limiter = SERVER.index(LIMITER_MARK)
    for probe in ("app.use(bodyParser.json())", "app.use(upload.single('cookies'))"):
        assert SERVER.index(probe) < limiter, \
            "a refused request must still have had its body consumed"
    assert limiter < SERVER.index("app.use('/cache', express.static("), \
        "the hub serves /cache itself; the cap sits in front of the static mounts"
    first_route = min(SERVER.index(m) for m in re.findall(
        r"\napp\.(?:get|post|patch|put|delete)\('/api/", SERVER))
    assert limiter < first_route, "the limiter must mount before the routes it guards"


def test_the_hub_mount_is_stripped_from_req_url_before_the_limiter():
    """`req.url` is what a prefix mount matches. If the `HUB_URL_PREFIX` strip ran after
    the limiter, `/l/owner/api/harvest-status` would miss `app.use('/api', …)` and the
    hub — the deployment with the unauthenticated public door — would be UNLIMITED."""
    strip = SERVER.index("if (URL_PREFIX) {")
    assert "req.url = req.url.slice(URL_PREFIX.length)" in SERVER[strip:strip + 400], \
        SERVER[strip:strip + 400]
    assert strip < SERVER.index(LIMITER_MARK), \
        "the mount strip must precede the limiter"


def test_trust_proxy_is_never_turned_on():
    """With `trust proxy` true, express would read the XFF chain this gateway appends —
    and that chain ends in an address a mesh peer chose."""
    assert not re.search(r"app\.set\(\s*['\"]trust proxy['\"]", SERVER), \
        "trust proxy must stay at express's default (false)"
    assert "trustProxy: true" not in SERVER, \
        "the limiter's own trustProxy option warns about a setup this app does not have"


def test_the_stream_route_is_under_the_cap_and_still_shape_guarded():
    """One of the four flagged handlers is `GET /api/stream/:videoId`: it opens an mp3
    and answers Range requests. The single mount covers it only because the route is
    declared after the mount, under the same prefix."""
    route = SERVER.index("app.get('/api/stream/:videoId'")
    assert route > SERVER.index(LIMITER_MARK)
    assert "isIdSegment(req.params.videoId)" in SERVER[route:route + 400], \
        "the cap is not a substitute for the id whitelist"


# ---- the other caller: the vault exporter pushes on loopback ---------------

def test_the_exporter_push_names_the_partition_so_it_is_not_the_loopback_bucket():
    """`sync_user_agent()` POSTs `/api/config` to every companion backend at
    127.0.0.1. Carrying `X-Partition-Slug` puts it in its PARTITION's machine bucket
    (slug, no gate identity) instead of the shared loopback bucket every other
    loopback caller uses — and never inside a member's."""
    start = EXPORTER.index("def sync_user_agent")
    body = EXPORTER[start:start + 1200]
    assert '"X-Partition-Slug": HUB_SLUG' in body, body
    assert '"/api/config"' in body, body
    assert "headers" in body.split("_push_ua")[1], "the push must pass the headers on"


# ---- the dependency has to survive a production install --------------------

def test_the_backend_declares_the_dependency_its_boot_needs():
    """`COPY stack/drivepod/backend/package*.json` + `npm ci` (prod) feeds the image's
    `drivepod-build` stage, so a dev-only placement would boot every partition with
    `Cannot find module 'express-rate-limit'`."""
    assert "express-rate-limit" in BACKEND_PKG["dependencies"], \
        sorted(BACKEND_PKG["dependencies"])
    assert "express-rate-limit" not in BACKEND_PKG.get("devDependencies", {})


# ---- the bounded regexes stay bounded -------------------------------------

def test_the_scan_flagged_regexes_stay_bounded():
    """An open-ended class in front of a `\b…\b` TEST is quadratic on hostile text. On the
    evil shape `js/polynomial-redos` names — many repetitions of the literal — the unbounded
    forms cost 4x the time for 2x the text upstream (median of 3, node 24: the `tab` test
    ~790 ms at 150 000 chars and ~3.1 s at 300 000; the `watch?` match ~1.1 s at 180 000 and
    ~4.5 s at 360 000), where the bounded forms answer in 6–32 ms. The hub is where a
    multi-megabyte yt-dlp stderr line actually arrives, so neither bound may drift back to an
    open-ended class here either."""
    windows = {
        # The two statements the scan flagged, matched by their shipped spelling.
        "absent-tab": r"return /does not have a\[\^\\n\]\{0,(\d+)\}\\btab\\b/i\.test\(e\.stderr\)",
        "watch-url": r"const watchMatch = trimmed\.match\(/youtube\\\.com\\/watch\\\?\[\^\\n\]\{0,(\d+)\}v=",
    }
    for name, pat in windows.items():
        m = re.search(pat, SERVER)
        assert m, f"{name}: the bounded window is gone (or the statement was rewritten)"
        bound = int(m.group(1))
        # yt-dlp's widest real message ("…a videos, shorts, or live tab") is a 25-char gap
        # and the widest `watch?`→`v=` gap in this box's own 394 cached RSS files is 24
        # chars, so a window in this range is a window, not an escape hatch.
        assert 16 <= bound <= 4096, f"{name}: window {bound}"
    # Belt-and-braces on the two statements themselves: no open class, no `.*`, on either
    # line — either would re-arm the quadratic scan the windows exist to bound.
    for stmt in ("return /does not have a", "const watchMatch = trimmed.match(/youtube"):
        line = SERVER[SERVER.index(stmt):SERVER.index("\n", SERVER.index(stmt))]
        assert "[^\\n]*" not in line and ".*" not in line, f"{stmt}: an open class is back"
