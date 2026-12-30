"""GrabbyTube - YouTube to MP3 web app."""
import asyncio
import logging
import os
import re as _re
from contextlib import asynccontextmanager
from hmac import compare_digest
from urllib.parse import quote

import aiohttp
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from config import settings
from db import init_db, get_config
from api.routes import router, start_worker
import tunester

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(name)s] %(levelname)s: %(message)s",
)
logger = logging.getLogger("grabbytube")


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("GrabbyTube starting up...")
    init_db()
    persisted_ua = get_config("user_agent")
    if persisted_ua and "GRABBY_USER_AGENT" not in os.environ:
        settings.user_agent = persisted_ua
        logger.info("User agent restored from database")
    # Same for the yt-dlp executable / bgutil URL edited on the settings page:
    # an explicit env var (the hub sets both) outranks what a previous operator
    # typed into the UI. The env names are spelled out: the setting is `ytdlp`,
    # not `yt_dlp_path`, so a name derived from the config key would not match.
    for key, attr, env in (("yt_dlp_path", "ytdlp", "GRABBY_YTDLP"),
                           ("bgutil_url", "bgutil_url", "GRABBY_BGUTIL_URL")):
        persisted = get_config(key)
        if persisted and env not in os.environ:
            setattr(settings, attr, persisted)
            logger.info(f"{key} restored from database")
    # A batch left running when this process went away comes back: its queue
    # list is re-shown and its unfinished tracks keep tuning (tunester.restore).
    # Needs the event loop, so it happens here rather than at import time.
    resumed = tunester.restore()
    if resumed:
        logger.info(f"Tunester batch resumed: {resumed} track(s) still queued")
    start_worker()
    logger.info(f"Output directory: {settings.output_path}")
    yield
    logger.info("GrabbyTube shutting down")


app = FastAPI(title="GrabbyTube", lifespan=lifespan)

# Guarded endpoints require a shared secret (X-Grabby-Token header) when
# GRABBY_API_TOKEN is set. A valid Listen session or API key is an alternative:
# the browser does not need a second token. DrivePod can still use the shared
# secret for direct loopback calls.
PROTECTED_DELETE_PATHS = (
    "/tracks/",          # DELETE /tracks/{video_id}, POST /tracks/batch-delete
    "/jobs",             # DELETE /jobs, /jobs/all
)
PROTECTED_POST_PATHS = (
    "/tracks/batch-delete",
    "/tracks/clear-tuned",       # library-wide tuned-flag reset
    "/tracks/reset-source",      # replaces library audio with re-fetched source
    "/tracks/tunester/clear",    # cancels a running tunester batch
)
# POST /tracks/{video_id}/meta rewrites that track's MP3 tags, item JSON and
# catalog entry, so it is guarded like the destructive paths. Regex instead of
# a prefix: "/tracks/" would also catch POST /tracks/tunester (a run request).
_PROTECTED_POST_TRACK_META = _re.compile(r"^/tracks/[^/]+/meta$")
# POST /tracks/{video_id}/sources makes one cached candidate this track's audio
# (a manual override of a tuning verdict): the same class of change - library
# audio gets replaced - so the same write guard. The GET on that path is a read and
# stays unguarded.
_PROTECTED_POST_TRACK_SOURCES = _re.compile(r"^/tracks/[^/]+/sources$")


async def _listen_write_allowed(request: Request) -> bool:
    """Validate the original Listen credentials for a guarded write.

    The gateway gates this mount too, but GrabbyTube is also published directly
    on :8101. Do not trust an X-User header a direct caller could invent: ask
    hubauth to validate the cookie, bearer key, or ?key= credential instead.
    """
    if not settings.partition_slug:
        return False
    cookie = request.headers.get("cookie", "")
    authorization = request.headers.get("authorization", "")
    query = getattr(request.url, "query", "")
    if not cookie and not authorization and not query:
        return False
    url = (f"{settings.hub_auth_url}/gate/"
           f"{quote(settings.partition_slug, safe='')}")
    if query:
        url += "?" + query
    headers = {"Cookie": cookie, "Authorization": authorization}
    forwarded_for = request.headers.get("x-forwarded-for", "")
    client = getattr(request, "client", None)
    if not forwarded_for and client is not None:
        forwarded_for = client.host
    if forwarded_for:
        headers["X-Forwarded-For"] = forwarded_for
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get(
                    url, headers=headers,
                    timeout=aiohttp.ClientTimeout(total=5)) as response:
                return response.status == 200
    except (aiohttp.ClientError, asyncio.TimeoutError, OSError):
        return False


@app.middleware("http")
async def verify_guarded_token(request: Request, call_next):
    path = request.url.path
    is_destructive = (
        request.method == "DELETE" and path.startswith(PROTECTED_DELETE_PATHS)
    ) or (request.method == "POST" and (path in PROTECTED_POST_PATHS
                                        or _PROTECTED_POST_TRACK_META.match(path)
                                        or _PROTECTED_POST_TRACK_SOURCES.match(path)))
    if not is_destructive or not settings.api_token:
        return await call_next(request)
    if compare_digest(request.headers.get("x-grabby-token", ""),
                      settings.api_token):
        return await call_next(request)
    if await _listen_write_allowed(request):
        return await call_next(request)
    return JSONResponse(
        status_code=401,
        content={"detail": "Invalid or missing token or Listen session"},
    )


app.include_router(router)
app.mount("/static", StaticFiles(directory="static", html=True), name="static")


@app.get("/")
async def serve_index():
    return FileResponse("static/index.html")


# No mount-prefix handling here on purpose. The hub's gateway owns the mount:
# `location ^~ /l/<slug>/grabby/` proxies with a trailing-slash target, which
# strips the mount, so the UI served under `/l/<slug>/grabby/` asks for
# `/l/<slug>/grabby/static/...` (relative to itself) and arrives back as
# `/static/...`, and `/l/<slug>/grabby/tracks` arrives as `/tracks`. Nothing in
# the box sends this app a prefixed path otherwise: DrivePod and the vault reach
# it over loopback with bare paths, and the gateway has no /api/ alias for
# grabby's route names because nothing calls them through it (see
# platform/gen-conf.py's api/ split).
# A stripping middleware here would make this app a second place that knows
# the mount - and the token guard above compares bare paths, so it would have
# to run first or start rejecting (or admitting) the wrong requests.

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(
        "main:app",
        host=settings.host,
        port=settings.port,
        log_level="info",
    )
