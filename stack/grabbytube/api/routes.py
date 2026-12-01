"""FastAPI routes for GrabbyTube."""
import asyncio
import json
import logging
import re as _re
from pathlib import Path

import aiohttp
import yt_dlp
from fastapi import APIRouter, HTTPException, Request, UploadFile, File
from fastapi.responses import StreamingResponse, FileResponse, Response
from pydantic import BaseModel

from config import settings
from db import (
    init_db, enqueue_job, get_job, list_jobs,
    list_tracks, load_catalog, add_track, save_catalog,
    find_duplicates, batch_delete_tracks, get_cleaned_titles,
    get_existing_video_ids, set_config, CATALOG_PATH,
)
from processor import worker
import tunester

logger = logging.getLogger("grabbytube")
router = APIRouter()

# --- Playlist scraping (adapted from youtube_playlist_ids.py) ---

# Prefer an explicit list= param over v=/embed/youtu.be: a watch URL like
# https://www.youtube.com/watch?v=X&list=RD... carries the playlist in list=,
# and grabbing the v= ID instead 404s when treated as a playlist.
_YT_LIST_PARAM_RE = _re.compile(r'[?&]list=([A-Za-z0-9_-]{11,})')
_YT_PLAYLIST_RE = _re.compile(
    r'(?:youtube\.com/(?:watch\?.*v=|playlist\?.*list=|embed/)|youtu\.be/)([A-Za-z0-9_-]{11,})'
)
_YT_PL_ID_RE = _re.compile(r'^[A-Za-z0-9_-]{11,}$')

BROWSE_API = "https://www.youtube.com/youtubei/v1/browse"

YT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/120.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}


def _find_json(html: str, marker: str) -> dict:
    idx = html.find(marker)
    if idx == -1:
        return {}
    start = html.find("{", idx)
    if start == -1:
        return {}
    depth = 0
    for i in range(start, len(html)):
        if html[i] == "{":
            depth += 1
        elif html[i] == "}":
            depth -= 1
            if depth == 0:
                return json.loads(html[start : i + 1])
    return {}


def _extract_playlist_ids(data: dict) -> tuple[list[str], list[str]]:
    ids = []
    tokens = []

    def _process_items(items: list):
        for item in items:
            vm = item.get("lockupViewModel", {})
            cid = vm.get("contentId")
            ctype = vm.get("contentType")
            if cid and ctype == "LOCKUP_CONTENT_TYPE_VIDEO":
                ids.append(cid)
            civm = item.get("continuationItemViewModel", {})
            cmd = civm.get("continuationCommand", {})
            inner = cmd.get("innertubeCommand", {})
            inner_cmd = inner.get("continuationCommand", {})
            token = cmd.get("token") or inner_cmd.get("token")
            if token:
                tokens.append(token)

    for action in data.get("onResponseReceivedActions", []):
        append = action.get("appendContinuationItemsAction", {})
        continuation_items = append.get("continuationItems", [])
        if continuation_items:
            _process_items(continuation_items)

    def walk(obj):
        if isinstance(obj, dict):
            sec = obj.get("itemSectionRenderer")
            if sec:
                _process_items(sec.get("contents", []))
                for ct in sec.get("continuations", []):
                    token = ct.get("continuationCommand", {}).get("token")
                    if token:
                        tokens.append(token)
            for v in obj.values():
                walk(v)
        elif isinstance(obj, list):
            for item in obj:
                walk(item)

    walk(data)
    return ids, tokens


def _alert_text(s) -> str:
    if isinstance(s, dict):
        if "simpleText" in s:
            return s["simpleText"]
        if "runs" in s:
            return "".join(r.get("text", "") for r in s["runs"])
        return " ".join(_alert_text(v) for v in s.values())
    if isinstance(s, str):
        return s
    if isinstance(s, list):
        return " ".join(_alert_text(v) for v in s)
    return ""


def _extract_alerts(data: dict) -> str:
    """Collect alertRenderer texts from a ytInitialData / browse response."""
    texts = []

    def walk(o):
        if isinstance(o, dict):
            ar = o.get("alertRenderer")
            if ar:
                t = _alert_text(ar.get("text", "")).strip()
                if t:
                    texts.append(t)
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)

    walk(data)
    return " ".join(dict.fromkeys(texts)).strip()


async def _fetch_playlist_ids(playlist_id: str) -> tuple[list[str], str]:
    """Return (video_ids, error). error is '' on success, else a user-facing message."""
    async with aiohttp.ClientSession(headers=YT_HEADERS) as session:
        # Visit homepage first for cookies
        try:
            async with session.get("https://www.youtube.com/", timeout=aiohttp.ClientTimeout(total=15)) as resp:
                resp.raise_for_status()
        except Exception:
            pass  # non-critical; cookies help but aren't required

        url = f"https://www.youtube.com/playlist?list={playlist_id}"
        try:
            async with session.get(url, timeout=aiohttp.ClientTimeout(total=30)) as resp:
                resp.raise_for_status()
                html = await resp.text()
        except (aiohttp.ClientError, asyncio.TimeoutError) as e:
            logger.error(f"HTTP error fetching playlist {url}: {e}")
            return [], f"Could not reach YouTube: {type(e).__name__}: {e}"

        initial_data = _find_json(html, "ytInitialData")
        if not initial_data:
            logger.error("Could not find ytInitialData on playlist page")
            return [], "YouTube returned a page with no playlist data (blocked or malformed response)"

        visitor_data = ""
        vd_match = _re.search(r'"VISITOR_DATA"\s*:\s*"([^"]+)"', html)
        if vd_match:
            visitor_data = vd_match.group(1)

        api_key = ""
        ak_match = _re.search(r'"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"', html)
        if ak_match:
            api_key = ak_match.group(1)

        ids, continuations = _extract_playlist_ids(initial_data)

        max_passes = 30
        passes = 0
        while continuations and passes < max_passes:
            passes += 1
            token = continuations.pop(0)
            try:
                payload = {
                    "continuation": token,
                    "context": {
                        "client": {
                            "clientName": "WEB",
                            "clientVersion": "2.20240125.08.00",
                        },
                        "thirdParty": {},
                    },
                }
                if visitor_data:
                    payload["context"]["client"]["visitorData"] = visitor_data

                params = {"key": api_key} if api_key else {}
                async with session.post(
                    BROWSE_API,
                    json=payload,
                    params=params,
                    timeout=aiohttp.ClientTimeout(total=30),
                ) as resp:
                    resp.raise_for_status()
                    more_data = await resp.json()

                more_ids, more_tokens = _extract_playlist_ids(more_data)
                ids.extend(more_ids)
                continuations.extend(more_tokens)
            except Exception as e:
                logger.error(f"Continuation error: {e}")
                break

    if not ids:
        alert = _extract_alerts(initial_data)
        if alert:
            # Translate the common YouTube alert into an actionable message.
            if "unviewable" in alert.lower():
                msg = (
                    f"YouTube: '{alert}' — this is a saved/library playlist (RD prefix). "
                    "It can only be read while signed in as the owning account in the "
                    "ytcookies browser session; re-login there and retry, or share the "
                    "playlist and use its PL/OL URL instead."
                )
            else:
                msg = f"YouTube: {alert}"
            logger.warning(f"Playlist {playlist_id} blocked: {alert}")
            return [], msg
        logger.warning(f"Playlist {playlist_id} returned no video IDs (0 continuations followed)")
        return [], "Playlist loaded but contained no videos (empty, or YouTube blocked the scrape)"
    return ids, ""


def _extract_playlist_id(text: str) -> str | None:
    """Extract a playlist ID from a URL or bare ID."""
    text = text.strip()
    m = _YT_LIST_PARAM_RE.search(text)
    if m:
        return m.group(1)
    m = _YT_PLAYLIST_RE.search(text)
    if m:
        return m.group(1)
    if _YT_PL_ID_RE.match(text) and len(text) >= 12:
        return text
    return None

# Background task handle
_worker_task: asyncio.Task | None = None


def start_worker():
    global _worker_task
    if _worker_task is None or _worker_task.done():
        _worker_task = asyncio.create_task(worker())
        logger.info("Processor worker started")


class SearchRequest(BaseModel):
    query: str
    limit: int = 10


class DownloadRequest(BaseModel):
    video_id: str
    title: str
    url: str
    search_query: str | None = None
    artist: str | None = None


class BatchQueueRequest(BaseModel):
    text: str


class TrackListRequest(BaseModel):
    sort_by: str = "createdAt"
    reverse: bool = True


class TunesterRunRequest(BaseModel):
    video_ids: list[str]


class ResetSourceRequest(BaseModel):
    video_ids: list[str]


class ClearTunedRequest(BaseModel):
    # Null (what a library-wide press sends) = clear every track, exactly what
    # this endpoint always did. A list = clear exactly those tracks.
    video_ids: list[str] | None = None


class BatchDeleteRequest(BaseModel):
    video_ids: list[str]


class PlaylistQueueRequest(BaseModel):
    url: str


class TrackMetaRequest(BaseModel):
    # Manual artist/title override: stored verbatim (no year composition),
    # so an empty artist means "query by title only" next tunester run.
    artist: str = ""
    title: str


class TrackSourceApplyRequest(BaseModel):
    # Manual override of a tuning verdict. `key` is the SONG key of the attempt
    # ledger this track's name resolves to, `source` the blob key of ONE release
    # in it; tunester re-reads both from that ledger instead of trusting the
    # request, so a stale panel cannot deliver some other song's audio.
    key: str
    source: str


def _hex40(value: str, what: str) -> str:
    value = (value or "").strip()
    if not _re.fullmatch(r"[0-9a-f]{40}", value):
        raise HTTPException(400, f"{what} must be a 40-hex key")
    return value


def _catalog_track(video_id: str) -> dict:
    """The catalog row for `video_id`, or 404. Doubles as the existence check
    every per-track route needs."""
    track = next((t for t in load_catalog() if t.get("videoId") == video_id),
                 None)
    if track is None:
        raise HTTPException(404, "Track not found")
    return track


# --- Startup ---

@router.on_event("startup")
async def startup():
    init_db()
    start_worker()


# --- Search ---

@router.post("/search")
async def search(req: SearchRequest):
    """Search YouTube for a song/track."""
    query = f"ytsearch{req.limit}:{req.query}"
    ydl_opts = {
        "extract_flat": True,
        "quiet": True,
        "no_warnings": True,
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(query, download=False)
    except Exception as e:
        raise HTTPException(400, f"Search failed: {e}")

    entries = info.get("entries", [])
    results = []
    for e in entries:
        vid = e.get("id", "")
        thumb_url = e.get("thumbnail", "") or ""
        if not thumb_url:
            thumbs = e.get("thumbnails", [])
            if thumbs:
                thumb_url = thumbs[-1].get("url", "")
        results.append({
            "id": vid,
            "title": e.get("title", ""),
            "uploader": e.get("uploader", "") or e.get("channel", ""),
            "duration": e.get("duration", 0),
            "thumbnail": thumb_url,
            "url": f"https://www.youtube.com/watch?v={vid}",
        })
    return results


# --- Queue ---

@router.post("/queue")
async def queue_download(req: DownloadRequest):
    """Add a video to the download queue."""
    query = req.search_query or req.title
    jid = enqueue_job(
        query=query,
        video_id=req.video_id,
        title=req.title,
        url=req.url,
        artist=req.artist,
    )
    if jid == 0:
        return {"job_id": 0, "status": "skipped", "message": "Already queued or downloaded"}
    return {"job_id": jid, "status": "queued"}


# Batch regex patterns
_YT_ID_RE = _re.compile(r'(?:v=|youtu\.be/|embed/|watch\?.*v=)([A-Za-z0-9_-]{11})')
_YT_BARE_ID_RE = _re.compile(r'(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])')
_YT_URL_RE = _re.compile(r"(https?://(?:www\.)?(?:youtube\.com|youtu\.be)/[^\s<>]+)")


@router.post("/queue/batch")
async def batch_queue(req: BatchQueueRequest):
    """Extract YouTube URLs/IDs from raw text and enqueue them all."""
    ids_seen = set()
    queued = 0
    skipped = 0
    for line in req.text.splitlines():
        line = line.strip()
        if not line:
            continue
        # First try to find full YouTube URLs on the line
        urls_found = False
        for url in _YT_URL_RE.findall(line):
            urls_found = True
            m = _YT_ID_RE.search(url)
            if m:
                vid = m.group(1)
                if vid in ids_seen:
                    skipped += 1
                    continue
                ids_seen.add(vid)
                jid = enqueue_job(query=url, video_id=vid, title="", url=url)
                if jid:
                    queued += 1
                else:
                    skipped += 1
        # If no URL found, try bare video IDs
        if not urls_found:
            m = _YT_ID_RE.search(line)
            if not m:
                m = _YT_BARE_ID_RE.search(line)
            if m:
                vid = m.group(1)
                url = f"https://www.youtube.com/watch?v={vid}"
                if vid in ids_seen:
                    skipped += 1
                    continue
                ids_seen.add(vid)
                jid = enqueue_job(query=url, video_id=vid, title="", url=url)
                if jid:
                    queued += 1
                else:
                    skipped += 1
    return {"queued": queued, "skipped": skipped}


@router.post("/queue/playlist")
async def queue_playlist(req: PlaylistQueueRequest):
    """Fetch video IDs from a YouTube playlist URL and enqueue them all."""
    playlist_id = _extract_playlist_id(req.url)
    if not playlist_id:
        raise HTTPException(400, "Could not extract playlist ID from URL")

    logger.info(f"Fetching playlist {playlist_id}")
    video_ids, fetch_error = await _fetch_playlist_ids(playlist_id)
    if not video_ids:
        raise HTTPException(400, fetch_error or "No videos found in playlist (or fetch failed)")

    ids_seen = set()
    queued = 0
    skipped = 0
    existing_ids = get_existing_video_ids()
    for vid in video_ids:
        if vid in ids_seen:
            skipped += 1
            continue
        ids_seen.add(vid)
        if vid in existing_ids:
            skipped += 1
            continue
        url = f"https://www.youtube.com/watch?v={vid}"
        jid = enqueue_job(query=f"Playlist: {playlist_id}", video_id=vid, title="", url=url)
        if jid:
            queued += 1
        else:
            skipped += 1

    return {"queued": queued, "skipped": skipped, "total": len(video_ids)}


@router.get("/jobs")
async def get_jobs(status: str | None = None, limit: int = 0):
    """List jobs, optionally filtered by status."""
    return list_jobs(status=status, limit=limit)


@router.get("/jobs/{jid}")
async def get_job_detail(jid: int):
    """Get a single job's status."""
    job = get_job(jid)
    if not job:
        raise HTTPException(404, "Job not found")
    return job


@router.delete("/jobs")
async def clear_jobs(status: str | None = None):
    """Clear jobs by status. If status provided, clear only that status. Otherwise clear completed/failed."""
    from db import get_conn
    conn = get_conn()
    if status:
        cur = conn.execute("DELETE FROM jobs WHERE status = ?", (status,))
    else:
        cur = conn.execute(
            "DELETE FROM jobs WHERE status IN ('completed', 'failed', 'transcoding', 'downloading', 'running')"
        )
    deleted = cur.rowcount
    conn.commit()
    conn.close()
    return {"cleared": deleted}


@router.delete("/jobs/all")
async def clear_all_jobs():
    """Clear ALL jobs regardless of status."""
    from db import get_conn
    conn = get_conn()
    cur = conn.execute("DELETE FROM jobs")
    deleted = cur.rowcount
    conn.commit()
    conn.close()
    return {"cleared": deleted}


@router.post("/jobs/{jid}/retry")
async def retry_job(jid: int, query: str | None = None):
    """Re-search using the original query (or provided query) and return results."""
    job = get_job(jid)
    if not job:
        raise HTTPException(404, "Job not found")
    search_query = query or job.get("query", "")
    if not search_query:
        raise HTTPException(400, "No search query stored for this job")
    # Re-run the search
    ydl_opts = {
        "extract_flat": True,
        "quiet": True,
        "no_warnings": True,
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(f"ytsearch15:{search_query}", download=False)
    except Exception as e:
        raise HTTPException(400, f"Search failed: {e}")

    entries = info.get("entries", [])
    results = []
    for e in entries:
        vid = e.get("id", "")
        thumb_url = e.get("thumbnail", "") or ""
        if not thumb_url:
            thumbs = e.get("thumbnails", [])
            if thumbs:
                thumb_url = thumbs[-1].get("url", "")
        results.append({
            "id": vid,
            "title": e.get("title", ""),
            "uploader": e.get("uploader", "") or e.get("channel", ""),
            "duration": e.get("duration", 0),
            "thumbnail": thumb_url,
            "url": f"https://www.youtube.com/watch?v={vid}",
        })
    return results


# --- Tracks catalog ---

@router.get("/tracks")
async def get_tracks(sort_by: str = "createdAt", reverse: bool = True):
    """List all cataloged tracks."""
    return list_tracks(sort_by=sort_by, reverse=reverse)


@router.get("/tracks/count")
async def get_track_count():
    """Get total track count."""
    return {"count": len(load_catalog())}


@router.get("/tracks/file")
async def get_tracks_json():
    """Download the raw grabby-tracks.json."""
    # The partition's catalog, not a CWD-relative name: in the hub the process
    # starts in the shared vendored tree, where a copy of that filename is not
    # this partition's library.
    catalog_path = CATALOG_PATH
    if not catalog_path.exists():
        return {"tracks": []}
    return json.loads(catalog_path.read_text())


@router.get("/tracks/rebuild")
async def rebuild_tracks():
    """Re-probe all MP3 files in the output directory and update the catalog."""
    import asyncio
    from processor import _get_audio_metadata
    catalog = load_catalog()
    updated = 0
    for track in catalog:
        # DrivePod-compatible: audioPath is relative (e.g. "fJ9rUzIMcZQ/fJ9rUzIMcZQ.mp3")
        audio_rel = track.get("audioPath") or track.get("audio_path", "")
        fp = settings.output_path / audio_rel if "/" in audio_rel else Path(audio_rel)
        if not fp.exists():
            # Fallback: try as absolute path (legacy)
            fp = Path(audio_rel)
        if fp.exists():
            meta = await _get_audio_metadata(fp)
            if meta.get("duration"):
                track["duration"] = meta["duration"]
            updated += 1
    save_catalog(catalog)
    return {"rebuilt": updated, "total": len(catalog)}


# --- Tunester (run catalog tracks through the tunester pipeline) ---

@router.post("/tracks/tunester")
async def run_tracks_through_tunester(req: TunesterRunRequest):
    """Send selected catalog tracks through tunester, one at a time.

    Replaces each track's MP3 with tunester's verified delivery and applies
    the artist/title/year fixup (item title becomes "TITLE (YEAR)" when the
    year is known). If tunester has fixup data but no usable file, only the
    artist/title/year are updated.
    """
    try:
        ids = tunester.start(req.video_ids)
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"started": len(ids), "video_ids": ids}


@router.get("/tracks/tunester")
async def tunester_run_status():
    """Progress of the current/latest tunester batch."""
    return tunester.get_status()


@router.post("/tracks/tunester/clear")
async def clear_tunester_queue():
    """Empty the tunester queue: cancel the batch, drop its progress rows.

    Tracks that tunester has not been asked about yet are simply never sent;
    MP3s and fixups already applied by the run are kept.
    """
    return await tunester.clear_run()


@router.post("/tracks/clear-tuned")
async def clear_tuned_flags(req: ClearTunedRequest | None = None):
    """Strip the tuned flag from selected tracks - or from every track.

    Clears the catalog field, the per-item metadata JSONs and the rebuilt
    DrivePod index; the MP3s themselves are untouched, so every cleared track
    is a tunester candidate again. A null `video_ids` (no body, `{}`, or an
    explicit null) keeps the library-wide reset this endpoint has always been.
    """
    try:
        return tunester.clear_tuned(req.video_ids if req else None)
    except RuntimeError as e:
        raise HTTPException(409, str(e))


@router.post("/tracks/reset-source")
async def reset_tracks_to_source(req: ResetSourceRequest):
    """Queue a re-fetch of each selected track's ORIGINAL YouTube audio.

    The inverse of a tunester run: where the tuner replaced the file with a
    verified studio rip, this puts back the YouTube upload the track was built
    from - from the kept ``<vid>.mp3.bak`` master when the library has one,
    otherwise a fresh download of the same video id. tuned goes false and the
    item's name/duration follow whatever the source audio carries. Progress
    shows in the jobs queue; a reset that fails leaves the tuned file exactly
    where it was.
    """
    catalog = {t["videoId"]: t for t in load_catalog() if t.get("videoId")}
    queued: list[str] = []
    skipped: list[str] = []
    for vid in dict.fromkeys(req.video_ids):
        track = catalog.get(vid)
        if track is None:
            skipped.append(vid)          # not in this library
            continue
        jid = enqueue_job(
            query=" - ".join(x for x in (track.get("author"), track.get("title")) if x),
            video_id=vid,
            title=track.get("title", "") or vid,
            url=f"https://www.youtube.com/watch?v={vid}",
            artist=track.get("author") or None,
            kind="reset",
            force=True,                  # it IS already downloaded - that's the point
        )
        if jid:
            queued.append(vid)
        else:
            skipped.append(vid)          # 0 = already queued
    if not queued:
        raise HTTPException(400, "no tracks to reset (none known, or all queued)")
    return {"queued": len(queued), "video_ids": queued, "skipped": skipped}


@router.get("/tracks/reset-source")
async def reset_source_status(limit: int = 50):
    """Recent 'back to source' jobs, newest first (the panel's own list).

    Reading the jobs table instead of a module dict is what makes this list
    survive a restart: a queued reset is still owed work and the worker picks
    it up, and a finished one is still here to read.
    """
    return list_jobs(kind="reset", limit=max(0, min(limit, 200)))


# --- Serve audio files ---

@router.get("/audio/{video_id}")
async def serve_audio(video_id: str):
    """Serve a completed MP3 file (DrivePod-style per-item directory)."""
    fp = settings.output_path / video_id / f"{video_id}.mp3"
    if not fp.exists():
        raise HTTPException(404, "File not found")
    return FileResponse(
        str(fp),
        media_type="audio/mpeg",
        filename=f"{video_id}.mp3",
    )


# --- Serve thumbnails ---

@router.get("/thumb/{video_id}")
async def serve_thumb(video_id: str):
    """Serve a thumbnail for a video."""
    fp = settings.output_path / video_id / f"{video_id}-small.webp"
    if not fp.exists():
        raise HTTPException(404, "Thumbnail not found")
    return FileResponse(
        str(fp),
        media_type="image/webp",
    )


# --- Serve per-item metadata JSON ---

@router.get("/meta/{video_id}")
async def serve_meta(video_id: str):
    """Serve the per-item metadata JSON."""
    fp = settings.output_path / video_id / f"{video_id}.json"
    if not fp.exists():
        raise HTTPException(404, "Metadata not found")
    return json.loads(fp.read_text())


# --- Manual artist/title override ---

@router.post("/tracks/{video_id}/meta")
async def set_track_meta(video_id: str, req: TrackMetaRequest):
    """Overwrite a track's artist and song title by hand.

    Writes the typed strings verbatim into the MP3 ID3 tags (audio bytes
    untouched), the per-item JSON (DrivePod's index source), the catalog and
    grabby-index.json - so players, the library display and the next tunester
    query ("Artist - Title") all agree. Requires the API token, like the
    destructive endpoints.
    """
    from processor import apply_track_metadata, update_index_file

    title = req.title.strip()
    artist = req.artist.strip()
    if not title:
        raise HTTPException(400, "title must not be empty")
    if len(title) > 300 or len(artist) > 300:
        raise HTTPException(400, "artist/title too long")
    try:
        track = apply_track_metadata(video_id, artist, title)
    except FileNotFoundError:
        raise HTTPException(404, "Track not found")
    except RuntimeError as e:
        raise HTTPException(500, f"tag write failed: {e}")
    update_index_file()
    return track


# --- Tunester evidence: what it tried, and a manual override ---

@router.get("/tracks/{video_id}/sources")
async def get_track_sources(video_id: str):
    """What tunester's last run for this track tried, gate by gate.

    The tuner keeps an attempt ledger per song: every release it fetched, the
    verdict that accepted or refused each one (length anchor, AcoustID
    attribution, LLM version gate), and where the answer each verdict rests on
    came from and how old it is. This hands that record to the library - keyed by
    the EXACT query this track would be tuned as - next to what the library holds
    for it right now, so a refused copy can be judged against the file that was
    delivered instead. A track no tune has ever been recorded for answers
    `found: false` with the name that was asked about, not an empty box.
    """
    from processor import _get_audio_metadata  # as in /tracks/rebuild
    track = _catalog_track(video_id)
    got = await tunester.attempts(tunester.ledger_name(track))
    mp3 = settings.output_path / video_id / f"{video_id}.mp3"
    now: dict = {}
    try:
        if mp3.exists():
            now = await _get_audio_metadata(mp3)
    except Exception:  # a probe failure must not hide the evidence
        now = {}
    got["library"] = {
        "video_id": video_id,
        "artist": track.get("author"), "title": track.get("title"),
        "tuned": bool(track.get("tuned")),
        "duration": now.get("duration") or track.get("duration"),
        # ffprobe's stream key is `bitrate` (see `_get_audio_metadata`); the
        # field this endpoint names for the panel stays `bit_rate`.
        "bit_rate": now.get("bitrate"),
        # A MANUAL pick is recorded on the track, not in the ledger: the ledger
        # describes the run, and a person ruling on it does not change that.
        # Without this the panel could not show which refused row became audio.
        "tuned_source": track.get("tunedSource") or None,
        "bytes": mp3.stat().st_size if mp3.exists() else None,
    }
    return got


@router.get("/tracks/{video_id}/sources/blob/{store}/{key}")
async def get_track_source_blob(video_id: str, store: str, key: str,
                                request: Request):
    """Audition one cached candidate - or the stored delivery - in full.

    Served out of tunester's own cache, which holds exactly the bytes the gates
    heard: judging a "that is the live take" veto on somebody else's re-encode
    would be judging a different recording. Range requests are relayed, so a
    seeking player can hear the chorus of a 60 MB FLAC album pluck without
    downloading the album first.
    """
    _catalog_track(video_id)
    if store not in ("source", "delivery"):
        raise HTTPException(404, "No such blob store")
    _hex40(key, "blob key")
    try:
        status, headers, body = await tunester.source_stream(
            store, key, request.headers.get("range", "").strip())
    except RuntimeError as e:
        raise HTTPException(502, str(e))
    if status not in (200, 206):
        # Tunester's own answer (usually "not cached"): relay it verbatim, so a
        # blob that was evicted from the cache reads as itself rather than as a
        # broken player.
        detail = await body.read() if hasattr(body, "read") else b""
        return Response(status_code=status,
                        content=detail or b'{"error": "not cached"}',
                        media_type=headers.get("content-type",
                                               "application/json"))
    return StreamingResponse(body, status_code=status, headers=headers)


@router.post("/tracks/{video_id}/sources")
async def apply_track_source(video_id: str, req: TrackSourceApplyRequest):
    """Make one of those candidates this track's audio, overriding the tuner.

    Tunester re-probes the cached bytes, transcodes them to the delivery spec and
    re-verifies the output (the search and the version gates are the parts a human
    is replacing); the result is swapped in as the track MP3, the item's name and
    duration follow it, `tuned` goes true, the radio transcode sidecar is dropped
    and the DrivePod index is rebuilt. Tunester's own verdict is left alone, so
    the next automatic tune of this name decides on its own evidence again.
    Requires the API token, like every other path that rewrites library audio.
    """
    track = _catalog_track(video_id)
    key = _hex40(req.key, "song key")
    source = _hex40(req.source, "source key")
    try:
        return await tunester.apply_source(video_id, track, key, source)
    except RuntimeError as e:
        raise HTTPException(502, str(e))


# --- Delete track ---

@router.delete("/tracks/{video_id}")
async def delete_track(video_id: str):
    """Delete a track: remove from catalog, delete files, rebuild index."""
    import shutil
    from processor import update_index_file

    # Remove from catalog
    catalog = load_catalog()
    new_catalog = [t for t in catalog if t.get("videoId") != video_id]
    if len(new_catalog) == len(catalog):
        raise HTTPException(404, "Track not found")
    save_catalog(new_catalog)

    # Delete the video directory on disk
    video_dir = settings.output_path / video_id
    if video_dir.exists():
        shutil.rmtree(str(video_dir))

    # Rebuild index
    update_index_file()

    return {"deleted": video_id}


# --- Duplicates ---

@router.get("/tracks/duplicates")
async def get_duplicates():
    """Find potential duplicate tracks using LLM analysis."""
    groups = await find_duplicates()
    return {"groups": groups, "total_groups": len(groups)}


@router.get("/tracks/cleaned-titles")
async def get_cleaned_titles_endpoint():
    """Get numbered list of cleaned titles for manual LLM testing."""
    return get_cleaned_titles()


@router.post("/tracks/batch-delete")
async def batch_delete(req: BatchDeleteRequest):
    """Delete multiple tracks at once."""
    deleted = batch_delete_tracks(req.video_ids)
    return {"deleted": deleted, "count": len(deleted)}


# --- Cookies (browser cookies for YouTube auth) ---

from processor import _COOKIES_FILE, effective_cookies_file

@router.post("/cookies")
async def upload_cookies(file: UploadFile = File(...)):
    """Upload Netscape-format cookies file (e.g. from EditThisCookie/Get cookies.txt extension).

    Note: the shared ytcookies export (/shared-cookies) takes precedence when present."""
    content = await file.read()
    _COOKIES_FILE.write_bytes(content)
    return {"status": "ok", "message": f"Cookies saved ({len(content)} bytes)", "file": str(_COOKIES_FILE)}

@router.delete("/cookies")
async def clear_cookies():
    """Remove stored cookies (shared ytcookies export, if mounted, still takes precedence)."""
    if _COOKIES_FILE.exists():
        _COOKIES_FILE.unlink()
    return {"status": "ok", "message": "Cookies cleared"}

@router.get("/cookies/status")
async def cookies_status():
    """Check if cookies are configured."""
    effective = effective_cookies_file()
    return {
        "has_cookies": effective is not None,
        "path": str(effective) if effective else None,
        "source": "shared-ytcookies" if effective and str(effective).startswith("/shared-cookies") else "local",
    }


# --- Tester ---

import shlex
from processor import _COOKIES_FILE

class TestCommandRequest(BaseModel):
    command: str

@router.post("/test/run")
async def run_test_command(req: TestCommandRequest):
    """Run a test command with {COOKIESFILE} replaced by the actual cookies path."""
    cmd = req.command.strip()
    if not cmd:
        raise HTTPException(400, "Command is empty")

    # Replace {COOKIESFILE} token
    effective = effective_cookies_file()
    if effective:
        cmd = cmd.replace("{COOKIESFILE}", str(effective))
    else:
        cmd = cmd.replace("{COOKIESFILE}", "")

    try:
        args = shlex.split(cmd)
    except ValueError as e:
        raise HTTPException(400, f"Invalid command syntax: {e}")

    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await proc.communicate(timeout=60)

    stdout_text = stdout.decode("utf-8", errors="replace")
    stderr_text = stderr.decode("utf-8", errors="replace")
    output = stdout_text + stderr_text

    logger.info(f"[TEST] Command: {cmd}")
    logger.info(f"[TEST] Output:\n{output}")

    return {
        "exit_code": proc.returncode,
        "output": output,
        "command": cmd,
    }


# --- Settings ---

class UserAgentRequest(BaseModel):
    user_agent: str

@router.post("/settings/user-agent")
async def set_user_agent(req: UserAgentRequest):
    """Set the user agent for yt-dlp (persisted in the database)."""
    settings.user_agent = req.user_agent
    set_config("user_agent", req.user_agent)
    return {"status": "ok", "user_agent": settings.user_agent}

@router.get("/settings/user-agent")
async def get_user_agent():
    """Get the current user agent."""
    return {"user_agent": settings.user_agent}


class YtDlpRequest(BaseModel):
    yt_dlp_path: str
    bgutil_url: str


@router.get("/settings/yt-dlp")
async def get_yt_dlp():
    """The yt-dlp executable and bgutil PO-Token URL actually in use.

    Reported from settings rather than as fixed text: in the hub the
    executable is the concurrency-gate wrapper and the URL is the one shared
    loopback sidecar, so echoing the packaged defaults here would lie.
    """
    return {"yt_dlp_path": settings.ytdlp, "bgutil_url": settings.bgutil_url}


@router.post("/settings/yt-dlp")
async def set_yt_dlp(req: YtDlpRequest):
    """Set the yt-dlp executable and the bgutil URL (persisted in the
    database, the same store as the user agent; an explicit env var still wins
    at startup). Both feed harvests live - processor.py reads settings per
    invocation, so the next job uses them."""
    path = req.yt_dlp_path.strip()
    url = req.bgutil_url.strip()
    if not path or not url:
        raise HTTPException(400, "yt_dlp_path and bgutil_url must not be empty")
    settings.ytdlp = path
    settings.bgutil_url = url
    set_config("yt_dlp_path", path)
    set_config("bgutil_url", url)
    return {"status": "ok", "yt_dlp_path": settings.ytdlp, "bgutil_url": settings.bgutil_url}


# --- Health ---

@router.get("/health")
async def health():
    return {"status": "ok", "tracks": len(load_catalog())}
