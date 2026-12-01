"""SQLite job queue and JSON track catalog."""
import json
import logging
import sqlite3
from pathlib import Path

from config import PROJECT_ROOT, settings

# Per-partition when the hub sets GRABBY_DB_PATH / GRABBY_CATALOG_PATH (one
# library per tenant); otherwise today's files beside the code, so upstream's
# single-container deployment is unchanged. The hub must set them: the vendored
# tree is ONE directory that every tenant's process runs in, so the defaults
# would put all partitions' harvests in one sqlite file and one catalog.
DB_PATH = Path(settings.db_path) if settings.db_path.strip() else PROJECT_ROOT / "grabbytube.db"
CATALOG_PATH = Path(settings.catalog_path) if settings.catalog_path.strip() else PROJECT_ROOT / "grabby-tracks.json"


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


def init_db():
    conn = get_conn()
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            query TEXT NOT NULL,
            video_id TEXT,
            title TEXT,
            artist TEXT,
            url TEXT,
            status TEXT NOT NULL DEFAULT 'queued',
            output_file TEXT,
            error TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
        CREATE TABLE IF NOT EXISTS config (
            key TEXT PRIMARY KEY,
            value TEXT
        );
    """)
    # Migration: add artist column if it doesn't exist
    try:
        conn.execute("ALTER TABLE jobs ADD COLUMN artist TEXT")
    except sqlite3.OperationalError:
        pass  # column already exists
    # Migration: what kind of work a job is. 'download' harvests a NEW track;
    # 'reset' re-fetches the ORIGINAL YouTube audio over an existing track's
    # file (the "back to source" button). Every row that predates this column
    # is a plain download, which is what the UPDATE below records.
    try:
        conn.execute("ALTER TABLE jobs ADD COLUMN kind TEXT")
    except sqlite3.OperationalError:
        pass  # column already exists
    conn.execute("UPDATE jobs SET kind = 'download' WHERE kind IS NULL")
    conn.commit()
    conn.close()
    # Ensure catalog file exists
    if not CATALOG_PATH.exists():
        CATALOG_PATH.write_text("[]")


def get_config(key: str, default: str | None = None) -> str | None:
    conn = get_conn()
    row = conn.execute("SELECT value FROM config WHERE key = ?", (key,)).fetchone()
    conn.close()
    return row["value"] if row else default


def set_config(key: str, value: str) -> None:
    conn = get_conn()
    conn.execute(
        "INSERT INTO config (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value),
    )
    conn.commit()
    conn.close()


def is_video_exists(video_id: str) -> bool:
    """Check if a video_id is already downloaded (in catalog)."""
    catalog = load_catalog()
    return any(t.get("videoId") == video_id for t in catalog)


def get_existing_video_ids() -> set[str]:
    """Return a set of all video IDs already in the catalog (single load)."""
    catalog = load_catalog()
    return {t["videoId"] for t in catalog if t.get("videoId")}


def is_video_queued(video_id: str) -> bool:
    """Check if a video_id is already in the pending queue."""
    conn = get_conn()
    row = conn.execute(
        "SELECT 1 FROM jobs WHERE video_id = ? AND status = 'queued' LIMIT 1",
        (video_id,),
    ).fetchone()
    conn.close()
    return row is not None


def enqueue_job(query: str, video_id: str, title: str, url: str,
                artist: str | None = None, kind: str = "download",
                force: bool = False) -> int:
    # Skip if already downloaded or already queued. `force` drops ONLY the
    # "already downloaded" half: a reset job's whole purpose is to re-fetch a
    # video that is already in the library. The queued check stays, so pressing
    # reset twice cannot queue the same track twice.
    if (not force and is_video_exists(video_id)) or is_video_queued(video_id):
        return 0
    conn = get_conn()
    cur = conn.execute(
        "INSERT INTO jobs (query, video_id, title, artist, url, status, kind) "
        "VALUES (?, ?, ?, ?, ?, 'queued', ?)",
        (query, video_id, title, artist, url, kind),
    )
    conn.commit()
    jid = cur.lastrowid
    conn.close()
    return jid


def get_job(jid: int) -> dict:
    conn = get_conn()
    row = conn.execute("SELECT * FROM jobs WHERE id = ?", (jid,)).fetchone()
    conn.close()
    return dict(row) if row else None


def update_job(jid: int, **kwargs):
    allowed = {"status", "output_file", "error", "updated_at", "title", "artist"}
    fields = {k: v for k, v in kwargs.items() if k in allowed}
    if not fields:
        return
    sets = ", ".join(f"{k} = ?" for k in fields)
    values = list(fields.values()) + [jid]
    conn = get_conn()
    conn.execute(f"UPDATE jobs SET {sets}, updated_at = CURRENT_TIMESTAMP WHERE id = ?", values)
    conn.commit()
    conn.close()


def list_jobs(status: str | None = None, limit: int = 0,
              kind: str | None = None) -> list[dict]:
    conn = get_conn()
    # `kind` narrows to one kind of work ('download' harvests a new track,
    # 'reset' puts the original YouTube audio back), so the reset panel can
    # read its own rows out of the same table the harvest queue uses.
    where: list[str] = []
    params: list = []
    if status:
        where.append("status = ?")
        params.append(status)
    if kind:
        where.append("kind = ?")
        params.append(kind)
    sql = "SELECT * FROM jobs"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY id DESC"
    if limit > 0:
        sql += " LIMIT ?"
        params.append(limit)
    rows = conn.execute(sql, params).fetchall()
    conn.close()
    return [dict(r) for r in rows]


# Jobs the worker may start. 'queued' is the only claimable state: a claim
# (worker -> _claim_and_process) flips it to 'running' in the DB before the
# harvest starts, which is what keeps one job from being taken twice and
# what makes max_concurrent a real ceiling.
def get_claimable_jobs() -> list[dict]:
    conn = get_conn()
    rows = conn.execute(
        "SELECT * FROM jobs WHERE status = 'queued' ORDER BY id ASC"
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def claim_job(jid: int) -> bool:
    """Atomically take one job: succeeds only if it is still 'queued', so two
    workers (or two ticks of one worker) cannot run the same harvest."""
    conn = get_conn()
    cur = conn.execute(
        "UPDATE jobs SET status = 'running', updated_at = CURRENT_TIMESTAMP "
        "WHERE id = ? AND status = 'queued'",
        (jid,),
    )
    won = cur.rowcount == 1
    conn.commit()
    conn.close()
    return won


def reclaim_stale_jobs() -> int:
    """Re-queue jobs a previous process died mid-harvest on. Runs once at
    worker start, when nothing of ours can be in flight, so any
    'running'/'downloading'/'transcoding' row is an orphan by definition."""
    conn = get_conn()
    cur = conn.execute(
        "UPDATE jobs SET status = 'queued', updated_at = CURRENT_TIMESTAMP "
        "WHERE status IN ('running', 'downloading', 'transcoding')"
    )
    n = cur.rowcount
    conn.commit()
    conn.close()
    return n


# --- JSON Track Catalog ---

def load_catalog() -> list[dict]:
    if not CATALOG_PATH.exists():
        return []
    try:
        return json.loads(CATALOG_PATH.read_text())
    except (json.JSONDecodeError, OSError):
        return []


def save_catalog(tracks: list[dict]):
    CATALOG_PATH.write_text(json.dumps(tracks, indent=2, ensure_ascii=False))


def add_track(track: dict):
    catalog = load_catalog()
    # Avoid duplicates by videoId
    catalog = [t for t in catalog if t.get("videoId") != track.get("videoId")]
    catalog.append(track)
    save_catalog(catalog)


def update_track(video_id: str, **fields) -> dict | None:
    """Update fields on a catalog track by videoId. Returns the updated track."""
    catalog = load_catalog()
    for t in catalog:
        if t.get("videoId") == video_id:
            t.update(fields)
            save_catalog(catalog)
            return t
    return None


def list_tracks(sort_by: str = "createdAt", reverse: bool = True) -> list[dict]:
    catalog = load_catalog()
    key_map = {
        "title": lambda t: t.get("title", "").lower(),
        "author": lambda t: t.get("author", "").lower(),
        "createdAt": lambda t: t.get("createdAt", ""),
        "publishedAt": lambda t: t.get("publishedAt", ""),
        "duration": lambda t: t.get("duration", 0),
    }
    key_fn = key_map.get(sort_by, key_map["createdAt"])
    catalog.sort(key=key_fn, reverse=reverse)
    return catalog


def _clean_title(title: str) -> str:
    """Strip parenthesized/bracketed suffixes from YouTube titles.

    Removes things like:
      "Song (Official Video)" -> "Song"
      "Song [HD UPGRADE]" -> "Song"
      "Song (Lyrics) [4K]" -> "Song"
      "Song (Official Video) [HD Remaster]" -> "Song"
    Keeps meaningful prefixes like "Artist - Song".
    """
    import re as _re
    # Remove trailing bracketed/parenthesized blocks (can be nested)
    # Handle () and [] including nested ones like ((...))
    cleaned = _re.sub(r'\s*[([].*?[])]\s*$', '', title)
    # Remove any remaining trailing parenthesized blocks
    cleaned = _re.sub(r'\s*\(.*?\)\s*$', '', cleaned)
    cleaned = _re.sub(r'\s*\[.*?\]\s*$', '', cleaned)
    # Strip trailing punctuation and whitespace
    cleaned = cleaned.rstrip(" .-")
    return cleaned.strip()


async def find_duplicates() -> list[dict]:
    """Find potential duplicate tracks using an LLM to analyze titles.

    Sends a simple prompt with the cleaned title list to the LLM and parses
    the JSON response back into duplicate groups.
    """
    import asyncio
    import aiohttp

    from config import settings
    catalog = load_catalog()
    if len(catalog) < 2:
        return []

    if not settings.llm_api_key or not settings.llm_base_url:
        logger = logging.getLogger("grabbytube.db")
        logger.warning("LLM API key or base URL not configured — skipping duplicate detection")
        return []

    # Build the list: numbered cleaned titles with artist and duration
    lines = []
    for i, t in enumerate(catalog, 1):
        title = _clean_title(t.get("title", ""))
        author = t.get("author", "")
        dur = t.get("duration", 0) or 0
        dur_min = f"{dur / 60:.1f}m" if dur else "?m"
        lines.append(f"{i}. \"{title}\" | {author} | {dur_min}")

    items_block = "\n".join(lines)
    fmt_example = json.dumps({
        "duplicates": [{
            "track": "Artist - Title",
            "occurrences": [{"index": 1, "entry": "1. Title | Artist | 3.0m"}]
        }]
    }, indent=2)
    user_prompt = (
        "find the duplicates, give JSON output:\n"
        f"{items_block}\n\n"
        "Output format:\n"
        f"{fmt_example}\n\n"
        "Return ONLY the JSON object. No explanation, no reasoning, no text before or after the JSON."
    )

    # --- LLM call (mirrors llm_client.py pattern) ---
    api_key = settings.llm_api_key
    base_url = settings.llm_base_url.rstrip("/")

    url = base_url + "/chat/completions"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    body = {
        "model": settings.llm_model,
        "messages": [
            {"role": "system", "content": "You are a music library assistant. Output only a JSON object with a 'duplicates' key. No other text."},
            {"role": "user", "content": user_prompt},
        ],
        "max_tokens": 32768,
        "temperature": 0.0,
        "thinking": {"type": "enabled", "budget_tokens": 100},
    }

    logger = logging.getLogger("grabbytube.db")
    try:
        async with asyncio.timeout(300):
            async with aiohttp.ClientSession() as session:
                async with session.post(url, headers=headers, json=body,
                                       timeout=aiohttp.ClientTimeout(total=240)) as resp:
                    data = await resp.json()
                    msg = data.get("choices", [{}])[0].get("message", {})
                    content = msg.get("content", "")
                    if not content:
                        reasoning = msg.get("reasoning_content", "")
                        content = reasoning.strip() if reasoning else ""
    except asyncio.TimeoutError:
        logger.error("LLM duplicate detection timed out")
        return []
    except Exception as e:
        logger.error(f"LLM duplicate detection failed: {e}")
        return []

    # Parse JSON from LLM response
    import re as _re
    # Find the JSON object in the content
    content = _re.sub(r'^[^\{]*', '', content)  # strip everything before first {
    # Try to parse incrementally to find the first complete JSON
    result = None
    depth = 0
    json_start = 0
    for i, ch in enumerate(content):
        if ch == '{':
            if depth == 0:
                json_start = i
            depth += 1
        elif ch == '}':
            depth -= 1
            if depth == 0:
                candidate = content[json_start:i+1]
                try:
                    result = json.loads(candidate)
                    break
                except json.JSONDecodeError:
                    pass  # keep going
    if result is None:
        logger.warning(f"LLM returned no parseable JSON: {content[:200]}")
        return []

    # Parse new format: { "duplicates": [ { "track": "...", "occurrences": [ { "index": N, ... } ] } ] }
    duplicates = result.get("duplicates", [])
    result_groups = []
    seen_ids = set()
    for dup in duplicates:
        occurrences = dup.get("occurrences", [])
        if len(occurrences) < 2:
            continue
        tracks = []
        for occ in occurrences:
            idx = occ.get("index", 0) - 1  # 1-indexed
            if 0 <= idx < len(catalog):
                t = catalog[idx]
                vid = t.get("videoId")
                if vid and vid not in seen_ids:
                    seen_ids.add(vid)
                    tracks.append(t)
        if len(tracks) >= 2:
            result_groups.append({
                "key": dup.get("track", tracks[0].get("title", "")),
                "tracks": tracks,
                "count": len(tracks),
            })

    result_groups.sort(key=lambda g: -g["count"])
    return result_groups


def get_cleaned_titles() -> list[str]:
    """Return numbered list of cleaned titles for manual LLM testing."""
    catalog = load_catalog()
    return [f"{i}. {_clean_title(t.get('title', ''))} | {t.get('author', '')} | {t.get('duration', 0) / 60:.1f}m"
            for i, t in enumerate(catalog, 1)]


def batch_delete_tracks(video_ids: list[str]) -> list[str]:
    """Remove multiple tracks from catalog by videoId. Returns list of actually deleted IDs."""
    import shutil
    from config import settings
    from processor import update_index_file
    catalog = load_catalog()
    deleted = []
    for vid in video_ids:
        new_catalog = [t for t in catalog if t.get("videoId") != vid]
        if len(new_catalog) < len(catalog):
            catalog = new_catalog
            deleted.append(vid)
            # Delete the video directory on disk
            video_dir = settings.output_path / vid
            if video_dir.exists():
                shutil.rmtree(str(video_dir))
    if deleted:
        save_catalog(catalog)
        update_index_file()
    return deleted
