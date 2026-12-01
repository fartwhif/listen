"""Run cataloged tracks through the tunester pipeline and apply its results.

tunester (separate container on the shared docker network) takes a dirty
"Artist - Title" name and delivers a verified uncensored 160 kbps CBR MP3.
Its job API carries fixup data (artist/title/year) whenever discovery
succeeds, even when no verified file is delivered:

- job done                    -> replace the track's MP3, apply fixup
- job error with fixup data   -> apply the artist/title/year fixup only
- job error without fixup     -> track untouched, reported as an error

tunester also keeps an ATTEMPT LEDGER per song: every release its last run
fetched, the gate that decided each one, and the cache key those bytes are
stored under. `attempts()` reads it for the library's Sources panel and
`apply_source()` lets a person override the verdict - deliver a copy the gates
refused - without rewriting the tuner's own decision (see `apply_source`).

When the year is known the item title becomes "TITLE (YEAR)"; otherwise
just "TITLE".
"""
import asyncio
import json
import logging
import os
import random
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path

import aiohttp

from config import settings
from db import get_config, load_catalog, save_catalog, set_config, update_track
from processor import (
    _get_audio_metadata, invalidate_transcode_sidecar, update_index_file,
)

logger = logging.getLogger("grabbytube.tunester")

POLL_INTERVAL = 5  # seconds between tunester job polls
UPSTREAM_CLEAR_TIMEOUT = 15  # seconds to wait on tunester's own queue clear
# A ledger read is two file reads on the tuner, but it arrives over HTTP via the
# gateway, and a tuner that is not answering must not hang a library poll.
ATTEMPTS_TIMEOUT = 20


def _slug_header() -> dict[str, str]:
    """Tag every tuner request with this partition, so the hub's ONE shared
    tuner pool (every tenant tunes through it) can attribute a job - and its
    blob - to the partition that asked. Empty slug means today's standalone
    one-tuner-per-host deployment, which gets NO header at all.
    """
    return {"X-Partition-Slug": settings.partition_slug} if settings.partition_slug else {}


# Progress of the current/latest batch, keyed by video_id. Persisted to the
# config table on every status change (see `_persist`) so the queue list, and
# the run itself, survive a process restart.
_progress: dict[str, dict] = {}
_run_task: asyncio.Task | None = None

# config-table row holding the batch: one JSON blob, keyed so the hub's
# per-partition DB (db.DB_PATH) gives every tenant its own queue for free.
RUN_STATE_KEY = "tunester_run"
# A row in one of these was interrupted mid-batch, so it is still owed work.
PENDING_STATUSES = ("queued", "running")
# Everything else is terminal: that track needs nothing further.
TERMINAL_STATUSES = ("done", "fixup", "error")


def _blank_row(vid: str, name: str = "") -> dict:
    """One progress row. The persisted shape, the in-memory shape and the
    `/tracks/tunester` response are all built from this, so a restored batch
    can never be missing a key the UI reads."""
    return {
        "video_id": vid,
        "name": name,
        "status": "queued",
        "message": "",
        "replaced": False,
        "artist": None,
        "title": None,
        "year": None,
    }


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _persist() -> None:
    """Write the batch out, so the queue list survives this process.

    Called on every status CHANGE (never on the 5 s log-tail ticks), so a kill
    costs at most the message of the track that was in flight - and that row is
    re-queued on the next start, so its work is redone rather than lost. A save
    failure is logged, never fatal: losing the panel is no reason to stop tuning.
    """
    try:
        set_config(RUN_STATE_KEY, json.dumps(
            {"updated_at": _now(), "tracks": list(_progress.values())},
            ensure_ascii=False))
    except (sqlite3.Error, OSError) as e:
        logger.warning(f"tunester run state NOT saved: {e}")


def _clear_saved() -> None:
    """Empty the persisted batch. A cleared queue MUST stay cleared across a
    restart, or the next startup would resurrect it and run it again."""
    try:
        set_config(RUN_STATE_KEY, json.dumps(
            {"updated_at": _now(), "tracks": []}, ensure_ascii=False))
    except (sqlite3.Error, OSError) as e:
        logger.warning(f"tunester run state NOT cleared: {e}")


def _saved_rows() -> list[dict]:
    """The persisted rows, repaired to the full row shape ([] when nothing
    usable was ever saved, or the blob is corrupt)."""
    try:
        raw = get_config(RUN_STATE_KEY)
    except (sqlite3.Error, OSError) as e:
        logger.warning(f"tunester run state unreadable: {e}")
        return []
    if not raw:
        return []
    try:
        data = json.loads(raw)
    except ValueError:
        logger.warning("tunester run state is not JSON; starting clean")
        return []
    items = data.get("tracks") if isinstance(data, dict) else data
    if not isinstance(items, list):
        return []
    rows: list[dict] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        vid = str(item.get("video_id", "")).strip()
        if not vid or vid in seen:
            continue
        seen.add(vid)
        row = _blank_row(vid, str(item.get("name", "")))
        status = str(item.get("status", "queued"))
        row["status"] = status if status in (
            PENDING_STATUSES + TERMINAL_STATUSES) else "queued"
        row["message"] = str(item.get("message", ""))[:300]
        row["replaced"] = bool(item.get("replaced"))
        for field in ("artist", "title", "year"):
            value = item.get(field)
            row[field] = str(value) if value is not None else None
        rows.append(row)
    return rows


def _catalog_map() -> dict[str, dict]:
    return {t["videoId"]: t for t in load_catalog() if t.get("videoId")}


def restore() -> int:
    """Rebuild the batch list from a run this process did not finish.

    Called once at startup (main.py lifespan), because leaving a batch running
    overnight should mean it is STILL RUNNING - not that it evaporated with the
    container:

    - interrupted batch (rows still `queued`/`running`): the run continues with
      exactly those tracks. A row that was mid-flight when the process died goes
      back to `queued`; its tuner job died with the tuner too, and re-submitting
      the same name is safe (tunester single-flights a song it is already
      fetching, and a finished one is a cache hit).
    - finished batch: nothing to run, but the list comes back, so last night's
      results are there to read instead of an empty panel.

    Returns the number of tracks handed back to the run.
    """
    global _run_task
    if _run_active() or _progress:
        return 0                      # a batch of this process is already here
    rows = _saved_rows()
    if not rows:
        return 0
    pending: list[str] = []
    for row in rows:
        if row["status"] == "running":
            row["status"] = "queued"
            row["message"] = "re-queued after a GrabbyTube restart"
        if row["status"] in PENDING_STATUSES:
            pending.append(row["video_id"])
        _progress[row["video_id"]] = row
    logger.info(f"tunester run state restored: {len(rows)} row(s), "
                f"{len(pending)} still owed work")
    if pending:
        _persist()                    # records the re-queued rows
        _run_task = asyncio.create_task(_run_batch(pending, _catalog_map()))
    else:
        # Every row is terminal, so the batch reached its end and its `finally`
        # rebuilt the DrivePod index - UNLESS the process died between the last
        # status write and that rebuild, which is exactly the divergence a
        # restart can leave. One idempotent sweep heals it.
        try:
            update_index_file()
        except OSError as e:
            logger.warning(f"index rebuild after restore failed: {e}")
    return len(pending)


def _run_active() -> bool:
    return bool(_run_task is not None and not _run_task.done())


def get_status() -> dict:
    """Progress snapshot for the UI (current or last batch)."""
    return {"active": _run_active(), "tracks": list(_progress.values())}


def start(video_ids: list[str]) -> list[str]:
    """Start a background batch run. Returns the accepted video_ids."""
    global _run_task
    if _run_active():
        raise RuntimeError("a tunester run is already in progress")
    catalog = _catalog_map()
    ids = [v for v in dict.fromkeys(video_ids) if v in catalog]
    if not ids:
        raise ValueError("no known tracks selected")
    # Enqueue in a random order so the batch doesn't track library order.
    random.shuffle(ids)
    _progress.clear()
    for vid in ids:
        t = catalog[vid]
        _progress[vid] = _blank_row(
            vid, " - ".join(x for x in (t.get("author", ""),
                                        t.get("title", "")) if x))
    # The queue is on disk BEFORE the first submit, so a crash in the next
    # second still leaves the list to restore (and the work to redo).
    _persist()
    _run_task = asyncio.create_task(_run_batch(ids, catalog))
    logger.info(f"tunester run started for {len(ids)} track(s): {ids}")
    return ids


def _set(vid: str, status: str, message: str = "", **fields):
    """Move one row to a new status (and update its fields).

    A status CHANGE is persisted; a message-only update (the tuner's log tail,
    rewritten every poll) is not - it is live display, and re-deriving it after
    a restart is what the resumed run does anyway.
    """
    entry = _progress.setdefault(vid, _blank_row(vid))
    changed = entry["status"] != status
    entry["status"] = status
    if message:
        entry["message"] = message
    entry.update(fields)
    if changed:
        _persist()


async def _run_batch(ids: list[str], catalog: dict[str, dict]):
    """Work through `ids` one at a time, then rebuild the DrivePod index.

    `catalog` is the metadata each name is built from; a resumed run passes a
    FRESH catalog read, so a track whose name was edited while the batch was
    down is tuned under its current name, and a track that was deleted in the
    meantime is reported rather than tuned from a stale row.
    """
    base = settings.tunester_url.rstrip("/")
    try:
        async with aiohttp.ClientSession() as session:
            for vid in ids:
                try:
                    if vid not in catalog:
                        _set(vid, "error",
                             "track is no longer in the library")
                        continue
                    await _run_one(session, base, vid, catalog[vid])
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    logger.exception(f"tunester run failed for {vid}")
                    _set(vid, "error", str(e)[:300])
    finally:
        try:
            update_index_file()
        except OSError as e:
            logger.warning(f"index rebuild after the tunester run failed: {e}")


async def _run_one(session: aiohttp.ClientSession, base: str, vid: str,
                   track: dict):
    query = " - ".join(
        x for x in (track.get("author", ""), track.get("title", "")) if x
    ).strip()
    if not query:
        _set(vid, "error", "track has no title to send to tunester")
        return

    _set(vid, "running", f"submitted to tunester: {query}")
    job = await _submit(session, base, query)
    jid = job["id"]
    deadline = time.monotonic() + settings.tunester_timeout
    while True:
        job = await _job(session, base, jid)
        if job.get("status") in ("done", "error"):
            break
        if time.monotonic() > deadline:
            raise RuntimeError(
                f"tunester job {jid} timed out after {settings.tunester_timeout}s")
        log_tail = (job.get("log") or [""])[-1]
        _set(vid, "running", f"tunester: {log_tail}" if log_tail
             else "waiting on tunester...")
        await asyncio.sleep(POLL_INTERVAL)

    artist, title, year = job.get("artist"), job.get("title"), job.get("year")

    if job.get("status") == "done" and job.get("file"):
        await _replace_file(session, base, jid, vid)
        duration = None
        if artist and title:
            duration = (await _get_audio_metadata(
                settings.output_path / vid / f"{vid}.mp3")).get("duration")
            apply_fixup(vid, track, artist, title, year, duration)
        # Audio data file was actually replaced via tunester.
        mark_tuned(vid)
        _set(vid, "done",
             f"replaced with verified track"
             + (f": {artist} - {title}" + (f" ({year})" if year else "")
                if artist and title else ""),
             replaced=True, artist=artist, title=title, year=year)
    elif artist and title:
        # tunester identified the song but delivered no verified file:
        # fixup only, audio untouched.
        apply_fixup(vid, track, artist, title, year)
        _set(vid, "fixup",
             "no usable file from tunester; fixup applied: "
             f"{artist} - {title}" + (f" ({year})" if year else ""),
             artist=artist, title=title, year=year)
    else:
        _set(vid, "error", (job.get("error") or "tunester failed")[:300])


async def _submit(session: aiohttp.ClientSession, base: str, name: str) -> dict:
    async with session.post(f"{base}/api/tune", json={"name": name},
                            headers=_slug_header(),
                            timeout=aiohttp.ClientTimeout(total=60)) as r:
        if r.status != 202:
            text = (await r.text())[:200]
            raise RuntimeError(f"tunester submit failed: HTTP {r.status} {text}")
        return await r.json()


async def _job(session: aiohttp.ClientSession, base: str, jid: str) -> dict:
    async with session.get(f"{base}/api/job/{jid}",
                           headers=_slug_header(),
                           timeout=aiohttp.ClientTimeout(total=60)) as r:
        if r.status != 200:
            raise RuntimeError(f"tunester job lookup failed: HTTP {r.status}")
        return await r.json()


def _hardlink_delivery(pool_path: str, mp3_path: Path) -> bool:
    """Link the shared blob store's copy onto this track's MP3.

    Same-filesystem hardlink: two partitions asking for the same song cost ONE
    download and N library entries - `stat -c %h` on the blob shows every
    partition that holds it, and deleting one library copy never touches the
    blob. Falls back to the streamed write when linking is impossible
    (cross-device, unsupported filesystem); returns False in that case.
    """
    mp3_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = mp3_path.with_suffix(".tunester.mp3")
    try:
        os.link(pool_path, tmp)
        os.replace(tmp, mp3_path)
        return True
    except OSError as e:
        logger.warning(f"could not link {pool_path} -> {mp3_path}: {e}")
        # A failed link leaves the temp behind; drop it so the streamed
        # fallback, which reuses this name, starts clean.
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
        return False


async def _replace_file(session: aiohttp.ClientSession, base: str, jid: str,
                        vid: str) -> None:
    """Take tunester's delivery and atomically swap it in as the track MP3."""
    mp3_path = settings.output_path / vid / f"{vid}.mp3"
    if not mp3_path.parent.exists():
        raise RuntimeError(f"track directory missing: {mp3_path.parent}")
    async with session.get(f"{base}/api/dl/{jid}",
                           headers=_slug_header(),
                           timeout=aiohttp.ClientTimeout(total=900)) as r:
        if r.status != 200:
            raise RuntimeError(f"tunester file download failed: HTTP {r.status}")
        # Hub tuner: the file lives in the shared content-addressed blob store
        # and X-Pool-Path names it; link it instead of copying the bytes out.
        # Standalone tuner sends no such header, so nothing here changes.
        pool_path = r.headers.get("X-Pool-Path", "").strip()
        linked = _hardlink_delivery(pool_path, mp3_path) if pool_path else False
        if not linked:
            tmp = mp3_path.with_suffix(".tunester.mp3")
            try:
                with open(tmp, "wb") as f:
                    async for chunk in r.content.iter_chunked(1 << 20):
                        f.write(chunk)
                os.replace(tmp, mp3_path)
            finally:
                # A failed/cancelled download leaves the partial delivery
                # behind; without this it would sit in the track directory
                # forever (os.replace already moved it out on success).
                if tmp.exists():
                    try:
                        tmp.unlink()
                    except OSError as e:
                        logger.warning(f"could not remove {tmp}: {e}")
    invalidate_transcode_sidecar(vid)
    logger.info(f"replaced {mp3_path} with tunester delivery")


def apply_fixup(vid: str, track: dict, artist: str, title: str,
                year: str | None, duration: float | None = None) -> None:
    """Write the fixup into the per-item JSON (DrivePod index) and the catalog.

    Item title becomes "TITLE (YEAR)" when the year is known, else "TITLE".
    """
    display_title = f"{title} ({year})" if year else title
    json_path = settings.output_path / vid / f"{vid}.json"
    if json_path.exists():
        data = json.loads(json_path.read_text())
    else:
        data = dict(track)
    data["title"] = display_title
    data["author"] = artist
    if duration is not None:
        data["duration"] = duration
    json_path.write_text(json.dumps(data, indent=2, ensure_ascii=False))
    update_track(vid, title=display_title, author=artist,
                 **({"duration": duration} if duration is not None else {}))
    logger.info(f"fixup applied to {vid}: {artist} - {display_title}")


def mark_tuned(vid: str, source_key: str | None = None) -> None:
    """Record that the track's audio file was replaced via tunester.

    Sets ``tuned: true`` in both the per-item JSON (DrivePod index data)
    and the catalog. ``source_key`` - the cached source blob of a MANUAL pick -
    goes in beside it as ``tunedSource``, because tunester's ledger records the
    RUN and a person overruling it does not change that record: without the key
    kept here, the panel could never say which refused row became this track's
    audio. A retune that replaces the file again passes nothing, which clears a
    stale key - that delivery is explained by the run's own delivered row.
    """
    json_path = settings.output_path / vid / f"{vid}.json"
    if json_path.exists():
        data = json.loads(json_path.read_text())
        data["tuned"] = True
        data["tunedSource"] = source_key
        json_path.write_text(json.dumps(data, indent=2, ensure_ascii=False))
    update_track(vid, tuned=True, tunedSource=source_key)
    logger.info(f"marked {vid} as tuned (audio replaced via tunester"
                f"{f', from source blob {source_key[:12]}' if source_key else ''})")


def clear_tuned(video_ids: list[str] | None = None) -> dict:
    """Strip the tuned flag from selected tracks - or from all of them.

    Only the bookkeeping goes - the MP3s keep whatever tunester delivered, so
    every cleared track becomes a tunester candidate again (its badge
    disappears and "Select UnTuned" starts matching it). With `video_ids` the
    sweep is limited to exactly those tracks - catalog field, per-item JSONs
    and the rebuilt index - so clearing a handful of mis-flagged tracks no
    longer wipes the flag the rest of the library earned.
    """
    if _run_active():
        raise RuntimeError("a tunester run is already in progress")

    selected = None if video_ids is None else {v for v in video_ids if v}

    catalog = load_catalog()
    cleared = 0
    for t in catalog:
        if t.get("tuned") and (selected is None or t.get("videoId") in selected):
            t["tuned"] = False
            cleared += 1
    save_catalog(catalog)

    files = 0
    for subdir in sorted(settings.output_path.iterdir()):
        if not subdir.is_dir():
            continue
        # The JSON sweep must obey the same filter as the catalog sweep, or a
        # selection would still rewrite every other track's flag on disk.
        if selected is not None and subdir.name not in selected:
            continue
        meta_file = subdir / f"{subdir.name}.json"
        if not meta_file.exists():
            continue
        try:
            data = json.loads(meta_file.read_text())
        except (json.JSONDecodeError, OSError):
            continue
        if not data.get("tuned"):
            continue
        try:
            data["tuned"] = False
            meta_file.write_text(json.dumps(data, indent=2, ensure_ascii=False))
            files += 1
        except OSError:
            logger.warning(f"could not rewrite {meta_file}")

    update_index_file()
    logger.info(
        f"cleared tuned flag: {cleared} catalog track(s), {files} item JSON(s)")
    return {"cleared": cleared, "files": files}


async def clear_run() -> dict:
    """Empty the tunester queue: stop the batch, drop its progress rows.

    Cancels the running batch (its not-yet-submitted tracks are never sent),
    asks tunester to cancel its own jobs so the in-flight track stops burning
    LLM/download work, then clears the progress panel AND its saved copy, so a
    queue the operator cleared is not resurrected by the next restart. Work
    already applied (replaced MP3s, fixups) is kept; tunester leaves its
    downloaded files in place, so the clear only drops bookkeeping and queued
    work.
    """
    global _run_task
    cancelled_run = _run_active()
    if cancelled_run:
        _run_task.cancel()
        try:
            await _run_task
        except asyncio.CancelledError:
            pass

    upstream: int | None = None
    base = settings.tunester_url.rstrip("/")
    try:
        async with aiohttp.ClientSession() as session:
            async with session.post(
                    f"{base}/api/clear",
                    headers=_slug_header(),
                    timeout=aiohttp.ClientTimeout(total=UPSTREAM_CLEAR_TIMEOUT)
            ) as r:
                if r.status == 200:
                    upstream = (await r.json()).get("cleared")
                else:
                    logger.warning(
                        f"tunester queue clear failed: HTTP {r.status}")
    except (aiohttp.ClientError, OSError) as e:
        logger.warning(f"tunester queue clear failed: {e}")

    rows = len(_progress)
    _progress.clear()
    _run_task = None
    _clear_saved()
    logger.info(
        f"tunester queue cleared: run "
        f"{'cancelled' if cancelled_run else 'idle'}, {rows} progress row(s), "
        f"{upstream} upstream job(s)")
    return {
        "cancelled_run": cancelled_run,
        "rows": rows,
        "upstream_jobs": upstream,
        "tracks": list(_progress.values()),
    }


# --- The attempt ledger: see what the tuner tried, overrule its verdict ------

def ledger_name(track: dict) -> str:
    """The name to ask the ledger about for this catalog row: EXACTLY the query
    `_run_one` sends it on the next tune ("Artist - Title"). Same string = same
    ledger, so the panel cannot show evidence for a different song than the one
    this track would be tuned as; a row whose title already carries the tuner's
    own "(YEAR)" still matches, because tunester indexes the ledger by the raw
    query it was given AND resolves a typed year group to the song identity."""
    return " - ".join(
        x for x in (track.get("author", ""), track.get("title", "")) if x
    ).strip()


async def attempts(name: str) -> dict:
    """What tunester's last run for `name` fetched and decided.

    `{"found": false, "query": ...}` when no run has ever been recorded under
    this name - an untuned track whose raw YouTube title was never sent to the
    tuner, or a tune old enough that its ledger was evicted with the cache it
    lives in - reported rather than hidden, because "no evidence for this exact
    name" is what the panel has to say instead of showing an empty box. A tuner
    that is down or slow is the same answer plus an `error`: this is a reading
    aid on top of the tuner, never a dependency of the library."""
    base = settings.tunester_url.rstrip("/")
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get(f"{base}/api/attempts", params={"name": name},
                                   timeout=aiohttp.ClientTimeout(
                                       total=ATTEMPTS_TIMEOUT)) as r:
                if r.status == 404:
                    return {"found": False, "query": name}
                if r.status != 200:
                    text = (await r.text())[:200]
                    return {"found": False, "query": name,
                            "error": f"tunester HTTP {r.status}: {text}"}
                data = await r.json()
        data["found"] = True
        data["query"] = name
        return data
    except (aiohttp.ClientError, OSError, ValueError) as e:
        return {"found": False, "query": name, "error": str(e)[:200]}


async def source_stream(store: str, key: str, range_header: str = ""):
    """Stream one cached blob (a candidate's source bytes, or a stored delivery)
    out of tunester's cache so a person can audition it.

    (status, headers, byte iterator) for EVERY answer tunester gave, including
    its 404 "not cached": the route relays that verbatim, so bytes that were
    evicted from the cache read as themselves instead of as a broken player. Only
    a transport failure raises.

    Tunester's Range answer is passed through as-is, because seeking is the entire
    point: a 60 MB FLAC album pluck has to be listenable from anywhere in it
    without downloading it first. Its Content-Length is dropped on a partial
    response (tunester already sends the range's own length, and a second,
    mismatched copy is worse than chunked transfer); a request that carried no
    Range never sends one upstream."""
    base = settings.tunester_url.rstrip("/")
    headers = {"Range": range_header} if range_header else {}
    session = aiohttp.ClientSession()
    try:
        r = await session.get(f"{base}/api/{store}/{key}", headers=headers,
                              timeout=aiohttp.ClientTimeout(total=3600))
    except (aiohttp.ClientError, OSError) as e:
        await session.close()
        raise RuntimeError(f"tunester blob fetch failed: {e}") from e
    out: dict[str, str] = {}
    for h in ("content-type", "accept-ranges", "content-disposition"):
        if h in r.headers:
            out[h] = r.headers[h]
    if r.status == 206:
        if "content-range" in r.headers:
            out["content-range"] = r.headers["content-range"]
    elif "content-length" in r.headers:
        out["content-length"] = r.headers["content-length"]

    async def chunks():
        try:
            async for chunk in r.content.iter_chunked(1 << 20):
                yield chunk
        finally:
            r.release()
            await session.close()

    return r.status, out, chunks()


async def apply_source(vid: str, track: dict, key: str, source: str) -> dict:
    """Deliver one candidate from this track's ledger, on the owner's ear.

    Runs tunester's `apply` job (re-probe, transcode to the delivery spec,
    re-verify the output - see `pipeline.apply_cached` for exactly which gates a
    human is replacing), then treats the result exactly as a tunester run treats
    ITS delivery: swap it in as the track MP3 (hardlinking the hub's shared blob
    when there is one), apply the fixup from the ledger's own song identity, mark
    the track tuned, invalidate the radio transcode sidecar and rebuild the
    DrivePod index.

    Tunester's verdict is NOT rewritten: `apply` does not write the delivery
    store, so the next automatic tune of this name re-decides on its own evidence
    and a manual pick never quietly changes what the pipeline would do next time.
    Re-applying this same copy later costs one ffmpeg pass and no fetch, because
    its source bytes are still in tunester's cache."""
    base = settings.tunester_url.rstrip("/")
    timeout = aiohttp.ClientTimeout(total=settings.tunester_timeout)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        async with session.post(f"{base}/api/apply",
                                json={"key": key, "source": source,
                                      "name": ledger_name(track)},
                                headers=_slug_header(),
                                timeout=aiohttp.ClientTimeout(total=60)) as r:
            if r.status != 202:
                text = (await r.text())[:200]
                raise RuntimeError(f"tunester apply failed: "
                                   f"HTTP {r.status} {text}")
            jid = (await r.json())["id"]

        deadline = time.monotonic() + settings.tunester_timeout
        job: dict = {}
        while True:
            async with session.get(f"{base}/api/job/{jid}",
                                   headers=_slug_header(),
                                   timeout=aiohttp.ClientTimeout(total=60)) as r:
                if r.status != 200:
                    raise RuntimeError(
                        f"tunester job lookup failed: HTTP {r.status}")
                job = await r.json()
            if job.get("status") in ("done", "error"):
                break
            if time.monotonic() > deadline:
                raise RuntimeError(
                    f"tunester apply {jid} timed out after "
                    f"{settings.tunester_timeout}s")
            await asyncio.sleep(POLL_INTERVAL)
        if job.get("status") != "done" or not job.get("file"):
            raise RuntimeError("tunester apply failed: "
                               f"{(job.get('error') or 'no file delivered')[:300]}")
        await _replace_file(session, base, jid, vid)

    artist = job.get("artist") or track.get("author") or ""
    title = job.get("title") or track.get("title") or ""
    year = job.get("year")
    duration = (await _get_audio_metadata(
        settings.output_path / vid / f"{vid}.mp3")).get("duration")
    updated = apply_fixup(vid, track, artist, title, year, duration) or track
    mark_tuned(vid, source)
    update_index_file()
    logger.info(f"manual apply on {vid}: {artist} - {title} "
                f"(source blob {source[:12]}, {job.get('filename')})")
    return {
        "video_id": vid,
        "artist": artist, "title": title, "year": year,
        "duration": duration, "filename": job.get("filename"),
        "track": updated,
    }
