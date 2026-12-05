"""Headless server-side bridge between Lector and anki-sync-server.

Reuses the official Anki Python/Rust engine (`anki.collection.Collection`) and
Lector's own GUI-free add-on modules (`api.py`, `notetypes.py`, `sync.py`) so
cards and review progress stay in sync between Lector and mobile Anki apps even
when Anki Desktop is never opened.
"""

from __future__ import annotations

import importlib.util
import json
import logging
import os
import re
import sys
import types
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [anki-bridge] %(levelname)s %(message)s",
)
log = logging.getLogger("anki-bridge")

MAX_PULL_ROUNDS = 20
SAFE_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")


def _load_lector_addon():
    """Import api/notetypes/sync without executing anki-addon/lector/__init__.py (which needs Qt)."""
    try:
        from lector_addon import api, notetypes, sync

        return api, notetypes, sync
    except ImportError:
        pass

    addon_dir = Path(__file__).resolve().parent.parent / "anki-addon" / "lector"
    pkg_name = "lector_addon"
    pkg = types.ModuleType(pkg_name)
    pkg.__path__ = [str(addon_dir)]
    sys.modules[pkg_name] = pkg

    loaded = []
    for mod_name in ("api", "notetypes", "sync"):
        spec = importlib.util.spec_from_file_location(
            f"{pkg_name}.{mod_name}",
            addon_dir / f"{mod_name}.py",
        )
        if spec is None or spec.loader is None:
            raise ImportError(f"Could not load {mod_name}.py from {addon_dir}")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[f"{pkg_name}.{mod_name}"] = mod
        spec.loader.exec_module(mod)
        setattr(pkg, mod_name, mod)
        loaded.append(mod)
    return tuple(loaded)


lector_api_mod, lector_notetypes_mod, lector_sync_mod = _load_lector_addon()


@dataclass(frozen=True)
class BridgeUser:
    name: str
    lector_token: str
    anki_user: str
    anki_pass: str
    deck: str = "Lector::{lang}"


def parse_bridge_users(raw: str) -> list[BridgeUser]:
    if not raw or not raw.strip():
        return []
    parsed = json.loads(raw)
    if not isinstance(parsed, list):
        raise ValueError("BRIDGE_USERS must be a JSON array")

    users: list[BridgeUser] = []
    seen_names: set[str] = set()
    for idx, entry in enumerate(parsed):
        if not isinstance(entry, dict):
            raise ValueError(f"BRIDGE_USERS[{idx}] must be an object")
        name = str(entry.get("name") or entry.get("anki_user") or "").strip()
        if not SAFE_NAME_RE.match(name):
            raise ValueError(f"BRIDGE_USERS[{idx}].name must match {SAFE_NAME_RE.pattern}")
        if name in seen_names:
            raise ValueError(f"Duplicate bridge user name: {name}")
        seen_names.add(name)

        lector_token = str(entry.get("lector_token") or "").strip()
        anki_user = str(entry.get("anki_user") or "").strip()
        anki_pass = str(entry.get("anki_pass") or "").strip()
        deck = str(entry.get("deck") or "Lector::{lang}").strip() or "Lector::{lang}"
        if not lector_token or not anki_user or not anki_pass:
            raise ValueError(
                f"BRIDGE_USERS[{idx}] ({name}) requires lector_token, anki_user, and anki_pass"
            )
        users.append(
            BridgeUser(
                name=name,
                lector_token=lector_token,
                anki_user=anki_user,
                anki_pass=anki_pass,
                deck=deck,
            )
        )
    return users


def _do_full_sync(col: Any, auth: Any, server_usn: int | None, *, upload: bool) -> None:
    col.close_for_full_sync()
    col.full_upload_or_download(auth=auth, server_usn=server_usn, upload=upload)
    col.reopen(after_full_sync=True)


def _sync_pull(col: Any, auth: Any, changes_enum: Any) -> None:
    out = col.sync_collection(auth, sync_media=False)
    server_usn = getattr(out, "server_media_usn", None)
    if out.required in (changes_enum.FULL_DOWNLOAD, changes_enum.FULL_SYNC):
        log.info("Pull requires full sync (%s) — downloading from server", out.required)
        _do_full_sync(col, auth, server_usn, upload=False)
    elif out.required == changes_enum.FULL_UPLOAD:
        log.info("Server collection is empty — uploading initial collection")
        _do_full_sync(col, auth, server_usn, upload=True)


def _sync_push(col: Any, auth: Any, changes_enum: Any) -> bool:
    out = col.sync_collection(auth, sync_media=False)
    server_usn = getattr(out, "server_media_usn", None)
    if out.required == changes_enum.FULL_UPLOAD:
        log.info("Push requires full upload (new note types/schema) — uploading to server")
        _do_full_sync(col, auth, server_usn, upload=True)
        return True
    if out.required == changes_enum.FULL_DOWNLOAD:
        log.info("Push saw server full-download requirement — downloading instead")
        _do_full_sync(col, auth, server_usn, upload=False)
        return False
    if out.required == changes_enum.FULL_SYNC:
        log.warning("Push hit bidirectional full-sync conflict — skipping upload to protect server data")
        return False
    return True


def sync_user(
    user: BridgeUser,
    *,
    lector_url: str,
    anki_sync_url: str,
    data_dir: Path,
    collection_factory: Callable[[str], Any] | None = None,
    api_factory: Callable[[str, str], Any] | None = None,
    changes_enum: Any = None,
) -> dict[str, int]:
    if collection_factory is None:
        from anki.collection import Collection

        collection_factory = Collection
    if changes_enum is None:
        from anki.sync_pb2 import SyncCollectionResponse

        changes_enum = SyncCollectionResponse.ChangesRequired
    if api_factory is None:
        api_factory = lector_api_mod.LectorApi

    user_dir = data_dir / user.name
    user_dir.mkdir(parents=True, exist_ok=True)
    col_path = str(user_dir / "collection.anki2")

    api = api_factory(lector_url, user.lector_token)
    col = collection_factory(col_path)
    pulled_total = 0
    failed_total = 0
    collection_modified = False

    try:
        auth = col.sync_login(user.anki_user, user.anki_pass, anki_sync_url)
        _sync_pull(col, auth, changes_enum)

        for _ in range(MAX_PULL_ROUNDS):
            pending, _remaining = api.get_pending()
            if not pending:
                break
            acks, failures, _changes = lector_sync_mod.apply_pending(col, pending, user.deck)
            failed_total += failures
            if acks:
                lector_sync_mod.post_acks(api, acks)
                pulled_total += len(acks)
                collection_modified = True
            else:
                break

        reviews, ids = lector_sync_mod.collect_sync_state(col)
        by_day = lector_sync_mod.reviews_by_day(col)
        crt = lector_sync_mod.collection_crt(col)
        inventory = dict(ids, crt=crt) if crt else None
        summary = lector_sync_mod.post_reviews(api, reviews, by_day, inventory)

        if collection_modified:
            _sync_push(col, auth, changes_enum)

        result = {
            "pulled": pulled_total,
            "failed": failed_total,
            "updated": int(summary.get("updated", 0)),
            "created": int(summary.get("created", 0)),
            "unsynced": int(summary.get("unsynced", 0)),
        }
        log.info(
            "User '%s' synced: pulled=%d failed=%d updated=%d created=%d unsynced=%d",
            user.name,
            result["pulled"],
            result["failed"],
            result["updated"],
            result["created"],
            result["unsynced"],
        )
        return result
    finally:
        col.close()


def main() -> int:
    lector_url = os.environ.get("LECTOR_API_URL", "http://lector:3457").strip()
    anki_sync_url = os.environ.get("ANKI_SYNC_URL", "http://anki-sync:8080").strip()
    data_dir = Path(os.environ.get("BRIDGE_DATA_DIR", "/data"))
    raw_users = os.environ.get("BRIDGE_USERS", "")

    try:
        users = parse_bridge_users(raw_users)
    except Exception as err:
        log.error("Invalid BRIDGE_USERS configuration: %s", err)
        return 1

    if not users:
        log.info("No users configured in BRIDGE_USERS — nothing to sync")
        return 0

    failures = 0
    for user in users:
        try:
            sync_user(
                user,
                lector_url=lector_url,
                anki_sync_url=anki_sync_url,
                data_dir=data_dir,
            )
        except Exception as err:
            failures += 1
            log.error("Sync failed for user '%s': %s", user.name, err)

    return 1 if failures == len(users) else 0


if __name__ == "__main__":
    raise SystemExit(main())
