"""Background processor: download, transcode, catalog tracks."""
import asyncio
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import mutagen
from mutagen.id3 import Encoding, TPE1, TIT2

import yt_dlp

from config import settings
from db import (claim_job, get_claimable_jobs, get_job, reclaim_stale_jobs,
                update_job, add_track, load_catalog, update_track)

logger = logging.getLogger("grabbytube.processor")

# Cookie files. In the hub every tenant gets its partition's own vault export
# (GRABBY_COOKIES_FILE / COOKIES_FILE, both mapped to settings.cookies_file),
# so the shared mount and the ./data upload must lose to it. Unset, those two
# candidates below are exactly what ran before.
_SHARED_COOKIES_FILE = Path("/shared-cookies/cookies.txt")
_LOCAL_COOKIES_FILE = Path("/app/data/cookies.txt")


def effective_cookies_file() -> Path | None:
    """Return the cookies file yt-dlp should use: partition export first."""
    candidates: list[Path] = []
    if settings.cookies_file.strip():
        candidates.append(Path(settings.cookies_file))
    candidates.extend((_SHARED_COOKIES_FILE, _LOCAL_COOKIES_FILE))
    for candidate in candidates:
        if candidate.exists() and candidate.stat().st_size > 0:
            return candidate
    return None


# Where the cookie upload/delete endpoints write. The env-named file IS the
# partition's cookies.txt in the hub, so those endpoints must target it rather
# than the hardcoded /app/data path the single-container deployment used.
_COOKIES_FILE = Path(settings.cookies_file) if settings.cookies_file.strip() else _LOCAL_COOKIES_FILE


def _get_cookies_flag() -> list[str]:
    """Return ['--cookies', path] if a cookies file is available."""
    path = effective_cookies_file()
    if path:
        return ["--cookies", str(path)]
    return []


def _get_yt_dlp_base_flags() -> list[str]:
    """Return common yt-dlp flags (cookies, user agent, PO Token)."""
    flags = _get_cookies_flag()
    if settings.user_agent.strip():
        flags.extend(["--user-agent", settings.user_agent])
    # PO Token via bgutil sidecar + EJS solver + mweb client. The hub runs ONE
    # sidecar on loopback for every tenant (GRABBY_BGUTIL_URL); the default is
    # still the compose service name, so upstream's deployment is unchanged.
    flags.extend([
        "--remote-components", "ejs:github",
        "--extractor-args", "youtube:player_client=mweb",
        "--extractor-args", f"youtubepot-bgutilhttp:base_url={settings.bgutil_url}",
        "--min-sleep-interval", "5",
        "--max-sleep-interval", "15",
    ])
    return flags


def update_index_file():
    """Rebuild output/grabby-index.json from the item JSONs this app authored.

    The output dir IS DrivePod's cache (shared mount), and DrivePod writes a
    per-item JSON for every video it harvests. A bare folder sweep therefore
    catalogued DrivePod's own YouTube videos into this index - and DrivePod read
    it back as its music catalog, flipped its rows to isGrabby, and reset every
    watched item among them to unwatched on each recondition, so videos the
    owner had listened to months ago came back into the queue forever.

    An entry is ours only when BOTH membership proofs hold: the item JSON
    carries a non-empty ``createdAt`` (written here and by nothing else in that
    directory - DrivePod's two sidecar writers omit it) AND the catalog lists
    the videoId. The catalog is this app's membership list (download, delete,
    batch-delete, meta edit and tunester all maintain it), so a DrivePod file
    can never enter by acquiring a timestamp, and a track deleted here leaves in
    the same rebuild. An entry with createdAt but no catalog record is reported
    instead of silently dropped: that divergence means a catalog write failed,
    which the operator must be able to see.
    """
    output_dir = settings.output_path
    index_path = output_dir / "grabby-index.json"
    catalog_ids = {t.get("videoId") for t in load_catalog()}
    items = []
    foreign = 0
    uncataloged = []
    for subdir in sorted(output_dir.iterdir()):
        if not subdir.is_dir():
            continue
        meta_file = subdir / f"{subdir.name}.json"
        if meta_file.exists():
            try:
                data = json.loads(meta_file.read_text())
            except (json.JSONDecodeError, OSError):
                pass
            else:
                vid = data.get("videoId")
                if not str(data.get("createdAt", "")).strip():
                    foreign += 1
                    continue
                if vid not in catalog_ids:
                    uncataloged.append(vid or subdir.name)
                    continue
                items.append(data)
    items.sort(key=lambda t: t.get("createdAt", ""), reverse=True)
    index_path.write_text(json.dumps(items, indent=2, ensure_ascii=False))
    note = f" (skipped {foreign} folder(s) authored by another app)" if foreign else ""
    warn = f" [WARN] createdAt but not in catalog: {uncataloged[:8]}" if uncataloged else ""
    logger.info(f"Index rebuilt: {len(items)} items -> {index_path}{note}{warn}")


def _write_mp3_tags(mp3_path: Path, artist: str, title: str) -> None:
    """Rewrite the ID3 title/artist frames, audio bytes untouched.

    mutagen replaces only the tag block, so the frame stream (and its Xing
    header) stays byte-identical - a re-encode would churn the file. The save
    bumps the mtime, which is how FrogRock's transcode sidecar
    (<vid>.mp3.tr64k.mp3) notices the source changed and rebuilds it. A file
    with no tag gets a fresh ID3v2.4 tag. Other frames (album/date/genre/TXXX
    leftovers) are kept.

    An nlink > 1 file is one of the hub's blob links (tunester hardlinks
    /data/pool/blobs/<sha256>.mp3 into each partition that asked for the song):
    mutagen's save writes through the open fd, so retitling this copy would
    silently rewrite the shared blob and leave its sha256 name describing the
    wrong bytes - the next partition to ask for that hash would be handed this
    partition's retitled file. So link a private copy into place first. A
    nlink-1 file - and every file in a deployment with no partition slug set,
    i.e. upstream's own container - is saved in place exactly as before, with
    no extra stat() at all.
    """
    if settings.partition_slug:  # hub tenant only; standalone skips this
        st = os.lstat(mp3_path)
        if st.st_nlink > 1:
            tmp = mp3_path.with_name(f"{mp3_path.name}.tags")
            shutil.copyfile(mp3_path, tmp)  # copyfile: bytes only, no follow-link
            os.replace(tmp, mp3_path)       # this copy detaches; the blob lives on
    audio = mutagen.File(mp3_path)
    if audio is None:
        raise RuntimeError(f"unrecognized audio file: {mp3_path.name}")
    if audio.tags is None:
        audio.add_tags()
    audio.tags.add(TIT2(encoding=Encoding.UTF8, text=[title]))
    if artist:
        audio.tags.add(TPE1(encoding=Encoding.UTF8, text=[artist]))
    else:
        audio.tags.delall("TPE1")
    audio.save()


def apply_track_metadata(video_id: str, artist: str, title: str) -> dict:
    """Overwrite a track's artist/title everywhere it is stored, verbatim.

    Unlike the tunester fixup there is no year to compose, so the MP3 tags,
    the per-item JSON (DrivePod's index source) and the GrabbyTube catalog all
    get exactly what was typed - which is also what the next tunester run
    queries as "Artist - Title". The caller rebuilds grabby-index.json.

    Raises FileNotFoundError when the track is not in the catalog.
    """
    entry = next((t for t in load_catalog() if t.get("videoId") == video_id), None)
    if entry is None:
        raise FileNotFoundError(f"track not in catalog: {video_id}")

    track_dir = settings.output_path / video_id
    # Tags first: if the write fails, nothing else has been touched.
    mp3_path = track_dir / f"{video_id}.mp3"
    if mp3_path.exists():
        _write_mp3_tags(mp3_path, artist, title)

    json_path = track_dir / f"{video_id}.json"
    if track_dir.is_dir():
        try:
            data = json.loads(json_path.read_text())
        except (json.JSONDecodeError, OSError):
            data = dict(entry)
        data["title"] = title
        data["author"] = artist
        json_path.write_text(json.dumps(data, indent=2, ensure_ascii=False))

    logger.info(f"manual metadata edit for {video_id}: {artist} - {title}")
    return update_track(video_id, title=title, author=artist)


# Safe filename pattern
_SAFE_RE = re.compile(r'[^\w\-\.\(\) ]')


def _sanitize(name: str) -> str:
    return _SAFE_RE.sub("", name).strip()


def _sanitize_ext(name: str) -> str:
    """Sanitize but keep the file extension."""
    base, ext = os.path.splitext(name)
    return _sanitize(base) + ext


def invalidate_transcode_sidecar(vid: str) -> None:
    """Remove a stale FrogRock transcode sidecar for this track's MP3.

    FrogRock caches a transcode of each non-target original as
    ``<vid>.mp3.tr64k.mp3`` alongside the source. When that source is replaced,
    the derivative was built from the *old* audio and is no longer a valid
    cache of the new one - delete it so the next play rebuilds from the current
    source. Deleting beats relying on mtimes: a replacement that hardlinks a
    pre-existing blob in (the hub's shared tuner store) carries the blob's own,
    possibly OLDER, timestamp, which would read as a fresh sidecar. Best
    effort: a missing sidecar (nothing ever transcoded) is not an error.

    Lives here rather than in tunester.py because both the tuner's replacement
    and the "back to source" reset need it, and tunester.py imports this
    module - the other direction would be a cycle.
    """
    sidecar = settings.output_path / vid / f"{vid}.mp3.tr64k.mp3"
    if not sidecar.exists():
        return
    try:
        sidecar.unlink()
    except OSError as e:
        logger.warning(f"could not remove transcode sidecar {sidecar}: {e}")
        return
    logger.info(f"invalidated transcode sidecar {sidecar}")


# --- "Back to source" (reset) plumbing ------------------------------------


def reset_prefix(video_id: str) -> str:
    """Namespace for one reset's scratch files: ``<video_id>.reset.``.

    yt-dlp names its raw download after the requested output template and its
    thumbnail after ``%(id)s``, so a reset run into a folder that already holds
    ``<vid>.mp3`` / ``<vid>.json`` / ``<vid>-small.webp`` would have the track's
    own files mistaken for download products. A literal ``reset`` component in
    the template puts every scratch artifact - raw audio, thumbnail, partials -
    under one glob that can never name a track's own file, which is what the
    cleanup and the file scan below key on.
    """
    return f"{video_id}.reset."


def clean_reset_temps(video_dir: Path, prefix: str) -> None:
    """Delete every ``<prefix>*`` scratch file in a track directory.

    Runs before a reset writes anything (a crash mid-reset leaves its partials
    behind, and the next attempt must not treat yesterday's leftovers as its
    own output) and again on every exit path, so a failed reset never parks
    scratch files in a folder DrivePod audits for exactly one mp3, one json and
    at most two thumbnails.
    """
    for f in sorted(video_dir.glob(f"{prefix}*")):
        if f.is_file():
            try:
                f.unlink()
            except OSError as e:
                logger.warning(f"could not remove reset temp {f}: {e}")


def merge_sidecar_json(json_path: Path, fallback: dict, **fields) -> dict:
    """Rewrite a track's per-item JSON with SOME keys replaced, the rest kept.

    A reset must not delete this file: its ``createdAt`` is the ownership
    marker DrivePod's ``sidecarIsGrabbyAuthored`` reads (without it the folder
    looks like DrivePod's own leftover and gets reclaimed as an orphan), and it
    is the only per-track copy of channelId/publishedAt that
    ``revertForeignGrabbyRows`` restores from. Writing the new values into the
    text already there keeps every key this app does not manage; the catalog
    entry is the fallback when the sidecar is missing or torn.
    """
    try:
        data = json.loads(json_path.read_text())
        if not isinstance(data, dict):
            data = dict(fallback)
    except (json.JSONDecodeError, OSError):
        data = dict(fallback)
    data.update(fields)
    json_path.parent.mkdir(parents=True, exist_ok=True)
    json_path.write_text(json.dumps(data, indent=2, ensure_ascii=False))
    return data


async def fetch_source_audio(video_id: str, url: str, *, video_dir: Path,
                             mp3_target: Path, small_thumb: Path, log,
                             prefix: str | None = None, status_cb=None) -> dict:
    """Fetch a video's best audio and build the MP3 the library wants.

    The ONE place that says how GrabbyTube turns a YouTube upload into a
    library MP3: the harvest (`process_job`) and the "back to source" reset both
    run through it, so a format/bitrate change lands once. `mp3_target` and
    `small_thumb` are the caller's choice - a harvest writes straight onto the
    names the track will keep, a reset writes BESIDE them and promotes only once
    the new file has been probed, so a failed reset cannot damage audio the
    owner already has. With `prefix` (see reset_prefix) the download is asked
    for that name; without it the output pattern and the file scan are exactly
    what the harvest has always used.

    Returns ``{mp3, info, ffprobe_meta, meta, raw, thumb_src, thumb_ok}`` with
    every file STILL IN PLACE - the caller promotes the MP3 and deletes the
    scratch. Raises on a failed download or transcode; nothing is deleted here,
    because on a failure the track's existing files must be untouched.
    `status_cb`, when given, is called with "transcoding" just before ffmpeg
    runs, so the harvest's job row shows the status it always showed.
    """
    outtmpl = (str(video_dir / f"{prefix}%(ext)s") if prefix
               else str(video_dir / "%(id)s.%(ext)s"))

    # Build yt-dlp download command. settings.ytdlp is the plain binary
    # upstream; the hub points it at the flock gate wrapper so harvests queue
    # rather than hammering one Google session.
    cmd = [settings.ytdlp]
    cmd.extend(_get_yt_dlp_base_flags())
    cmd.extend([
        "-f", "b[acodec!=none][height<=360]/b[acodec!=none]/ba/b",
        "--write-thumbnail",
        "--no-overwrites",
        "--continue",
        "--retries", "3",
        "--fragment-retries", "3",
        "--extractor-retries", "3",
        "-o", outtmpl,
        url,
    ])

    # Extract info first
    info_cmd = [settings.ytdlp]
    info_cmd.extend(_get_yt_dlp_base_flags())
    info_cmd.extend(["--dump-json", url])

    log(f"CMD: {' '.join(cmd)}")
    log(f"INFO: {' '.join(info_cmd)}")
    proc = await asyncio.create_subprocess_exec(
        *info_cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    info_stdout, _ = await proc.communicate()
    info = None
    if proc.returncode == 0:
        info = json.loads(info_stdout.decode("utf-8", errors="replace"))

    # Download
    rc, _, stderr = await _run(cmd)
    if rc != 0:
        stderr_text = stderr.decode(errors="replace") if stderr else ""
        raise RuntimeError(f"yt-dlp failed: {stderr_text[:300]}")

    # Find the downloaded file (and the thumbnail beside it)
    fresh = sorted(f for f in video_dir.iterdir() if f.is_file())
    if prefix:
        # Only this run's scratch counts; the track's own mp3/json/thumbnail
        # sit in the same folder and would be mistaken for download products.
        fresh = [f for f in fresh if f.name.startswith(prefix)]
    downloaded_file = None
    for f in fresh:
        if f == mp3_target:      # the staged target is never its own input
            continue
        if f.suffix.lower() not in (".jpg", ".jpeg", ".webp", ".png", ".json"):
            downloaded_file = str(f)
            break
    # The full-size thumbnail beside it. The resized small webp the library
    # serves is excluded: it is an OUTPUT name, and treating a leftover copy of
    # it as this download's thumbnail would have ffmpeg rewrite the file onto
    # itself and then delete it (which is what the harvest used to do to a
    # track whose mp3 had been removed but whose artwork survived).
    thumb_src = next((f for f in fresh
                      if f != small_thumb
                      and f.suffix.lower() in (".jpg", ".jpeg", ".webp", ".png")),
                     None)
    if not downloaded_file or not Path(downloaded_file).exists():
        raise RuntimeError("Download completed but output file not found")

    log(f"Transcoding: {Path(downloaded_file).name}")

    # Transcode to MP3 (inside video_dir)
    # Embed metadata from yt-dlp info into the MP3
    ffprobe_meta = {}
    if isinstance(info, dict):
        cats = info.get("categories", [])
        ffprobe_meta = {
            "title": info.get("title", ""),
            "artist": info.get("uploader", "") or info.get("channel", ""),
            "album": info.get("playlist_title", ""),
            "genre": cats[0] if isinstance(cats, list) and cats else "",
            "date": info.get("upload_date", "")[:4] if info.get("upload_date") else "",
        }

    ff_cmd = [
        "ffmpeg", "-y", "-i", downloaded_file,
        "-codec:a", "libmp3lame",
    ]
    # Apply bitrate setting (CBR or VBR)
    if settings.audio_bitrate_mode.lower() == "vbr":
        ff_cmd.extend(["-q:a", "2"])  # VBR quality 2 (~160-250k avg)
    else:
        ff_cmd.extend(["-b:a", settings.audio_bitrate])
    ff_cmd.extend([
        "-ar", str(settings.audio_sample_rate),
        "-ac", str(settings.audio_channels),
        "-id3v2_version", "3",
    ])
    # Add metadata tags
    for tag_key, tag_val in ffprobe_meta.items():
        if tag_val:
            ff_cmd.extend(["-metadata", f"{tag_key}={tag_val}"])
    ff_cmd.extend(["-map_metadata", "0", str(mp3_target)])

    if status_cb:
        status_cb("transcoding")
    rc, ffmpeg_stdout, ffmpeg_stderr = await _run(ff_cmd)
    if rc != 0:
        err = ffmpeg_stderr.decode(errors="replace") if ffmpeg_stderr else ""
        raise RuntimeError(f"ffmpeg failed: {err[:200]}")
    if not mp3_target.exists():
        raise RuntimeError("Transcode finished but MP3 not found")

    # Process thumbnail -> resize to small webp. An artwork file the folder
    # already had counts as good (thumb_ok feeds thumbnailPath), so a download
    # that yields no thumbnail never leaves a track with none.
    thumb_ok = small_thumb.exists()
    if thumb_src:
        try:
            await _run([
                "ffmpeg", "-y", "-i", str(thumb_src),
                "-vf", "scale=400:225:force_original_aspect_ratio=decrease",
                "-y", str(small_thumb),
            ])
            if small_thumb.exists():
                thumb_ok = True
                log(f"Thumbnail resized: {small_thumb.name}")
        except Exception as e:
            log(f"Thumbnail resize failed: {e}")

    # Get final metadata from the MP3
    meta = await _get_audio_metadata(mp3_target)

    return {
        "mp3": mp3_target,
        "info": info,
        "ffprobe_meta": ffprobe_meta,
        "meta": meta,
        "raw": Path(downloaded_file),
        "thumb_src": thumb_src,
        "thumb_ok": thumb_ok,
        "small_thumb": small_thumb,
    }


async def process_reset_job(jid: int, job: dict) -> None:
    """Put a track's ORIGINAL YouTube audio back where tunester's file sits.

    The tuner's counterpart: where tunester replaces the file with a verified
    studio rip, this replaces it with the source the library started from. Two
    sources, best one first:

    - ``<vid>.mp3.bak`` - the pre-conversion master convert_library.py kept
      (byte-faithful YouTube audio carrying its own original ID3 tags).
      Restored by copy, so the master survives the next tune/reset cycle and
      the whole operation is a local file copy: no network, no PO-token queue,
      works while YouTube is down.
    - otherwise re-download the very video id the track was built from. Every
      track tuned after that conversion has nothing local to go back to, so
      YouTube's own upload is the only faithful audio left.

    The new audio is staged as ``<vid>.reset.mp3`` and only takes the track's
    name once it exists and has been probed: a reset that dies halfway leaves
    the tuned delivery exactly as it was. The sidecar JSON is MERGED (see
    merge_sidecar_json) and `tuned` goes false together with the names and
    duration the source audio itself carries - the file IS the YouTube upload
    again, so the next tunester run queries the name that upload has.
    """
    video_id = (job.get("video_id") or "").strip()
    if not video_id:
        raise RuntimeError("reset job has no video_id")
    url = (job.get("url") or "").strip() or f"https://www.youtube.com/watch?v={video_id}"
    video_dir = settings.output_path / video_id
    prefix = reset_prefix(video_id)
    stage = video_dir / f"{prefix}mp3"       # new audio, before it is promoted
    bak = video_dir / f"{video_id}.mp3.bak"  # pre-conversion master, if kept

    def log(msg: str) -> None:
        logger.info(f"[{jid}] {msg}")

    entry = next((t for t in load_catalog() if t.get("videoId") == video_id), None)

    def promote(meta: dict, info: dict) -> dict:
        """Rewrite the bookkeeping, then move the staged MP3 into the slot.

        createdAt is deliberately NOT touched: it is the ownership marker
        DrivePod reads and the clock its purge and clustering pin. A brand new
        sidecar gets now(). The catalog write mirrors the merged sidecar, so the
        two can never disagree; os.replace is atomic, so a reader never sees a
        half-written audio file.
        """
        title = (meta.get("title") or info.get("title")
                 or (entry or {}).get("title") or video_id)
        artist = (meta.get("artist") or info.get("uploader") or info.get("channel")
                  or (entry or {}).get("author") or "")
        fields = {
            "videoId": video_id,
            "channelId": info.get("channel_id") or (entry or {}).get("channelId") or "",
            "title": title,
            "author": artist,
            "publishedAt": info.get("upload_date") or (entry or {}).get("publishedAt") or "",
            "thumbnailPath": (f"{video_id}/{video_id}-small.webp"
                              if (video_dir / f"{video_id}-small.webp").exists()
                              else (entry or {}).get("thumbnailPath")),
            "audioPath": f"{video_id}/{video_id}.mp3",
            "duration": meta.get("duration", 0),
            "tuned": False,
            # A manual pick's marker goes with the file it marked: this track is
            # the YouTube upload again, so no ledger row is "the library's copy"
            # until the next tune or pick replaces it. (MERGED sidecar, so the
            # key must be written as null rather than left out.)
            "tunedSource": None,
            "createdAt": (entry or {}).get("createdAt")
                         or datetime.now(timezone.utc).isoformat(),
        }
        merged = merge_sidecar_json(video_dir / f"{video_id}.json", dict(fields),
                                    **fields)
        os.replace(stage, video_dir / f"{video_id}.mp3")
        invalidate_transcode_sidecar(video_id)
        if entry is None:
            add_track(merged)
        else:
            update_track(video_id, **{k: merged[k] for k in fields})
        update_index_file()
        log(f"reset to source: {artist} - {title}")
        return merged

    update_job(jid, status="downloading")
    log(f"Resetting to source: {(entry or {}).get('title') or video_id}")
    video_dir.mkdir(parents=True, exist_ok=True)
    clean_reset_temps(video_dir, prefix)

    try:
        if bak.is_file():
            update_job(jid, status="transcoding")
            log(f"restoring from {bak.name} (kept pre-tunester master)")
            shutil.copyfile(bak, stage)
            meta = await _get_audio_metadata(stage)
            if not meta.get("duration"):
                raise RuntimeError("backup audio did not probe as playable")
            merged = promote(meta, {})
        else:
            got = await fetch_source_audio(
                video_id, url, video_dir=video_dir, mp3_target=stage,
                small_thumb=video_dir / f"{video_id}-small.webp",
                log=log, prefix=prefix)
            merged = promote(got["meta"], got["info"] if isinstance(got["info"], dict) else {})
            # Scratch goes only after the promote: the track already has the
            # new audio by then, and the raw download/thumb are pure temp.
            for path in (got["raw"], got["thumb_src"]):
                if path is not None:
                    try:
                        Path(path).unlink(missing_ok=True)
                    except OSError as e:
                        log(f"could not remove {path}: {e}")
        update_job(jid, status="completed", output_file=str(video_dir / f"{video_id}.mp3"),
                   title=merged["title"], artist=merged["author"])
    except Exception as e:
        err_msg = str(e)[:500]
        logger.error(f"[{jid}] Reset failed: {err_msg}")
        update_job(jid, status="failed", error=err_msg)
    finally:
        clean_reset_temps(video_dir, prefix)


async def _run(cmd: list[str]) -> tuple[int, bytes, bytes]:
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await proc.communicate()
    return proc.returncode, stdout, stderr


async def _get_audio_metadata(filepath: Path) -> dict:
    """Probe an audio file with ffprobe and extract metadata."""
    try:
        rc, stdout, stderr = await _run([
            "ffprobe", "-v", "quiet", "-print_format", "json",
            "-show_format", "-show_streams", str(filepath),
        ])
        data = json.loads(stdout.decode("utf-8", errors="replace"))
    except Exception as e:
        logger.error(f"ffprobe failed for {filepath}: {e}")
        return {}

    fmt = data.get("format", {})
    streams = data.get("streams", [])
    audio_stream = next((s for s in streams if s.get("codec_type") == "audio"), {})

    meta = fmt.get("tags", {})

    duration = float(fmt.get("duration", 0))
    filesize = int(fmt.get("size", 0))

    def _safe_int(v, default=0):
        if v is None:
            return default
        try:
            return int(v)
        except (ValueError, TypeError):
            return default

    return {
        "title": meta.get("title", ""),
        "artist": meta.get("artist", "") or meta.get("artist_sort", ""),
        "album": meta.get("album", ""),
        "album_artist": meta.get("album_artist", ""),
        "genre": meta.get("genre", ""),
        "date": meta.get("date", "") or meta.get("creation_time", ""),
        "track_number": meta.get("track", ""),
        "disc_number": meta.get("disc", ""),
        "duration": round(duration, 2),
        "filesize": filesize,
        "codec": audio_stream.get("codec_name", ""),
        "bitrate": _safe_int(audio_stream.get("bit_rate") or fmt.get("bit_rate")),
        "sample_rate": _safe_int(audio_stream.get("sample_rate")),
        "channels": _safe_int(audio_stream.get("channels")),
        "bits_per_sample": _safe_int(audio_stream.get("bits_per_sample")),
    }


async def process_job(jid: int):
    """Process a single job: download -> transcode -> catalog.

    Stores each item in its own subdirectory named by video_id (DrivePod-style):
        output/
          {video_id}/
            {video_id}.mp3
            {video_id}-small.webp
            {video_id}.json
    A job whose kind is 'reset' re-fetches a track that is ALREADY in the
    library, so it goes to its own handler: the mp3 whose presence short-
    circuits the download below is exactly what a reset is there to replace,
    and the fresh-harvest bookkeeping would stomp the track's ownership marker.
    """
    job = get_job(jid)
    if not job:
        return

    if (job.get("kind") or "download") == "reset":
        await process_reset_job(jid, job)
        return

    video_id = job.get("video_id", "")
    output_dir = settings.output_path
    video_dir = output_dir / video_id

    update_job(jid, status="downloading")
    logger.info(f"[{jid}] Downloading: {job['title']}")

    # Create per-video directory
    video_dir.mkdir(parents=True, exist_ok=True)

    # Check if already completed
    mp3_path = video_dir / f"{video_id}.mp3"
    if mp3_path.exists():
        logger.info(f"[{jid}] Already exists: {mp3_path}")
        update_job(jid, status="completed", output_file=str(mp3_path))
        return

    # Fetch and transcode through the shared engine (see fetch_source_audio):
    # a first harvest writes straight onto the names the track keeps.
    try:
        got = await fetch_source_audio(
            video_id, job["url"], video_dir=video_dir, mp3_target=mp3_path,
            small_thumb=video_dir / f"{video_id}-small.webp",
            log=lambda msg: logger.info(f"[{jid}] {msg}"),
            status_cb=lambda st: update_job(jid, status=st))
        info = got["info"] if isinstance(got["info"], dict) else {}
        ffprobe_meta = got["ffprobe_meta"]
        meta = got["meta"]
        thumb_path = str(got["small_thumb"]) if got["thumb_ok"] else None

        # Clean up the raw download and the full-size thumbnail
        for path in (got["raw"], got["thumb_src"]):
            if path is not None:
                try:
                    Path(path).unlink(missing_ok=True)
                except OSError:
                    pass

        # Write per-item metadata JSON (DrivePod-compatible schema).
        # audioPath/thumbnailPath stay RELATIVE and unprefixed on purpose:
        # DrivePod is the only cross-service reader and resolves them against
        # its own CACHE_DIR (resolveGrabbyAudioPath), while this app's own UI
        # is served from under its own mount, where a relative path already
        # lands in the right place. Hub media URLs are prefixed by the gateway,
        # not here - DB rows and index entries stay filesystem-relative.
        track_entry = {
            "videoId": video_id,
            "channelId": info.get("channel_id", "") if isinstance(info, dict) else "",
            "title": meta.get("title") or (info.get("title", "") if isinstance(info, dict) else "") or job.get("title", ""),
            "author": meta.get("artist") or (info.get("uploader", "") if isinstance(info, dict) else "") or ffprobe_meta.get("artist", ""),
            "publishedAt": info.get("upload_date", "") if isinstance(info, dict) else "",
            "thumbnailPath": f"{video_id}/{video_id}-small.webp" if thumb_path else None,
            "audioPath": f"{video_id}/{video_id}.mp3",
            "duration": meta.get("duration", 0),
            "tuned": False,
            "createdAt": datetime.now(timezone.utc).isoformat(),
        }
        json_path = video_dir / f"{video_id}.json"
        json_path.write_text(json.dumps(track_entry, indent=2, ensure_ascii=False))
        logger.info(f"[{jid}] Metadata written: {json_path.name}")

        update_job(jid, status="completed", output_file=str(mp3_path), title=track_entry["title"], artist=track_entry["author"])
        logger.info(f"[{jid}] Completed: {video_dir.name}/")

        # Add to catalog
        add_track(track_entry)
        logger.info(f"[{jid}] Cataloged: {track_entry['title']}")

        # Rebuild the index.json (DrivePod-style)
        update_index_file()

    except Exception as e:
        err_msg = str(e)[:500]
        logger.error(f"[{jid}] Failed: {err_msg}")
        update_job(jid, status="failed", error=err_msg)


async def worker():
    """Background worker loop. settings.max_concurrent (GRABBY_MAX_CONCURRENT)
    caps how many harvests run at once; the hub sets it per partition from
    partitions.json quota.concurrentDownloads, and the global flock gate
    (platform/ytdlgated) still caps yt-dlp across partitions.

    Claiming is what makes the cap real: a job moves to 'running' in the DB
    before its task starts, so the next tick's get_claimable_jobs() cannot
    pick it again, and N harvests genuinely overlap instead of the old
    await-one-at-a-time loop that made max_concurrent inert above 1.
    A fresh process also re-queues jobs left 'running'/'downloading' by a
    crash - nothing is in flight here, and 'queued' is the only state the
    claimer reads, so they would otherwise hang forever."""
    reclaim_stale_jobs()
    inflight: set[asyncio.Task] = set()
    while True:
        slots = settings.max_concurrent - len(inflight)
        started = 0
        if slots > 0:
            for job in get_claimable_jobs()[:slots]:
                # Claim first, spawn second: the row leaves 'queued' in the
                # database before its task exists, so no job is ever taken by
                # two ticks (or two processes) and the slot count is honest.
                if claim_job(job["id"]):
                    inflight.add(asyncio.create_task(process_job(job["id"])))
                    started += 1
        if inflight:
            done, inflight = await asyncio.wait(inflight, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                if task.exception():
                    logger.error(f"Worker task died on job: {task.exception()}")
        elif started:
            pass  # just launched the fill; loop to reap
        else:
            await asyncio.sleep(2)
