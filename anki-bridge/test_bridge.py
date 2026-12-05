from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bridge


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _wait_for_port(port: int, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError(f"anki.syncserver did not open port {port} within {timeout}s")


class FakeChanges:
    NO_CHANGES = 0
    NORMAL_SYNC = 1
    FULL_SYNC = 2
    FULL_DOWNLOAD = 3
    FULL_UPLOAD = 4


class FakeApi:
    def __init__(self, pending_batches: list[list[dict]]):
        self._batches = list(pending_batches)
        self.acked: list[dict] = []
        self.reviews_pushed: list[dict] = []
        self.by_day_pushed: list[list] = []
        self.inventories: list[dict | None] = []

    def get_pending(self):
        if self._batches:
            batch = self._batches.pop(0)
            return batch, len(self._batches)
        return [], 0

    def post_ack(self, acks: list[dict]):
        self.acked.extend(acks)

    def post_reviews(self, reviews: list[dict], by_day=None, inventory=None):
        self.reviews_pushed.extend(reviews)
        if by_day:
            self.by_day_pushed.extend(by_day)
        self.inventories.append(inventory)
        return {"updated": len(reviews), "created": 0, "unsynced": 0}


class BridgeTests(unittest.TestCase):
    def test_parse_bridge_users_validates_and_defaults_deck(self):
        raw = json.dumps(
            [
                {
                    "name": "sevan",
                    "lector_token": "ltr_abc",
                    "anki_user": "sevan",
                    "anki_pass": "secret",
                }
            ]
        )
        users = bridge.parse_bridge_users(raw)
        self.assertEqual(len(users), 1)
        self.assertEqual(users[0].deck, "Lector::{lang}")

        with self.assertRaises(ValueError):
            bridge.parse_bridge_users(
                json.dumps(
                    [
                        {
                            "name": "../escape",
                            "lector_token": "ltr_abc",
                            "anki_user": "sevan",
                            "anki_pass": "secret",
                        }
                    ]
                )
            )

    def test_sync_user_end_to_end_with_real_headless_anki_collection(self):
        from anki.collection import Collection

        sync_calls: list[tuple[str, object]] = []

        class InstrumentedCollection:
            def __init__(self, path: str):
                self._col = Collection(path)
                self._sync_count = 0

            def __getattr__(self, name: str):
                return getattr(self._col, name)

            def sync_login(self, username: str, password: str, endpoint: str):
                sync_calls.append(("login", (username, endpoint)))
                return SimpleNamespace(hkey="test", endpoint=endpoint)

            def sync_collection(self, auth, sync_media: bool = False):
                self._sync_count += 1
                sync_calls.append(("sync", self._sync_count))
                if self._sync_count == 1:
                    return SimpleNamespace(required=FakeChanges.NO_CHANGES, server_media_usn=1)
                return SimpleNamespace(required=FakeChanges.FULL_UPLOAD, server_media_usn=2)

            def close_for_full_sync(self):
                sync_calls.append(("close_for_full_sync", True))

            def full_upload_or_download(self, *, auth, server_usn, upload: bool):
                sync_calls.append(("full", upload))

            def reopen(self, after_full_sync: bool = False):
                sync_calls.append(("reopen", after_full_sync))

            def close(self):
                self._col.close()

        pending = [
            [
                {
                    "lectorId": "vocab-de-1",
                    "cardType": "basic",
                    "lang": "de",
                    "word": "Hund",
                    "sentenceHtml": "Der <b>Hund</b> schläft.",
                    "translation": "chien",
                    "meaning": "chien",
                    "source": "",
                    "version": 1,
                },
                {
                    "lectorId": "vocab-en-1",
                    "cardType": "basic",
                    "lang": "en",
                    "word": "don't",
                    "sentenceHtml": "Please <b>don't</b> stop.",
                    "translation": "ne pas",
                    "meaning": "ne pas",
                    "source": "",
                    "version": 1,
                },
            ]
        ]
        fake_api = FakeApi(pending)
        user = bridge.BridgeUser(
            name="sevan",
            lector_token="ltr_test",
            anki_user="sevan",
            anki_pass="pw",
        )

        with tempfile.TemporaryDirectory() as tmp:
            result = bridge.sync_user(
                user,
                lector_url="http://lector:3457",
                anki_sync_url="http://anki-sync:8080",
                data_dir=Path(tmp),
                collection_factory=InstrumentedCollection,
                api_factory=lambda _u, _t: fake_api,
                changes_enum=FakeChanges,
            )

            self.assertEqual(result["pulled"], 2)
            self.assertEqual(result["failed"], 0)
            self.assertEqual(len(fake_api.acked), 2)
            self.assertEqual(
                [a["lectorId"] for a in fake_api.acked],
                ["vocab-de-1", "vocab-en-1"],
            )
            self.assertEqual(
                sync_calls,
                [
                    ("login", ("sevan", "http://anki-sync:8080")),
                    ("sync", 1),
                    ("sync", 2),
                    ("close_for_full_sync", True),
                    ("full", True),
                    ("reopen", True),
                ],
            )

            # Verify notes and decks actually exist in the persisted SQLite collection!
            col = Collection(str(Path(tmp) / "sevan" / "collection.anki2"))
            try:
                deck_names = {d.name for d in col.decks.all_names_and_ids()}
                self.assertIn("Lector::Deutsch", deck_names)
                self.assertIn("Lector::English", deck_names)
                notes = col.find_notes('"note:Lector"')
                self.assertEqual(len(notes), 2)
                fields = {
                    col.get_note(nid)["Word"]: (
                        col.get_note(nid)["Sentence"],
                        col.get_note(nid)["Translation"],
                    )
                    for nid in notes
                }
                self.assertEqual(fields["Hund"], ("Der <b>Hund</b> schläft.", "chien"))
                self.assertEqual(fields["don't"], ("Please <b>don't</b> stop.", "ne pas"))
            finally:
                col.close()

    def test_pull_conflict_downloads_from_server_never_overwrites(self):
        from anki.collection import Collection

        actions: list[tuple[str, bool]] = []

        class ConflictCollection:
            def __init__(self, path: str):
                self._col = Collection(path)

            def __getattr__(self, name: str):
                return getattr(self._col, name)

            def sync_login(self, username: str, password: str, endpoint: str):
                return SimpleNamespace(hkey="test", endpoint=endpoint)

            def sync_collection(self, auth, sync_media: bool = False):
                return SimpleNamespace(required=FakeChanges.FULL_SYNC, server_media_usn=5)

            def close_for_full_sync(self):
                actions.append(("close_for_full_sync", True))

            def full_upload_or_download(self, *, auth, server_usn, upload: bool):
                actions.append(("full", upload))

            def reopen(self, after_full_sync: bool = False):
                actions.append(("reopen", after_full_sync))

            def close(self):
                self._col.close()

        fake_api = FakeApi([])
        user = bridge.BridgeUser(
            name="sevan",
            lector_token="ltr_test",
            anki_user="sevan",
            anki_pass="pw",
        )

        with tempfile.TemporaryDirectory() as tmp:
            bridge.sync_user(
                user,
                lector_url="http://lector:3457",
                anki_sync_url="http://anki-sync:8080",
                data_dir=Path(tmp),
                collection_factory=ConflictCollection,
                api_factory=lambda _u, _t: fake_api,
                changes_enum=FakeChanges,
            )

        self.assertEqual(
            actions,
            [
                ("close_for_full_sync", True),
                ("full", False),
                ("reopen", True),
            ],
        )

    def test_real_two_way_sync_against_live_anki_sync_server(self):
        """Full end-to-end test with the real Rust anki.syncserver + real Collection (bridge + phone)."""
        from anki.collection import Collection
        from anki.sync_pb2 import SyncCollectionResponse

        changes_enum = SyncCollectionResponse.ChangesRequired
        port = _free_port()
        sync_url = f"http://127.0.0.1:{port}"

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            server_dir = tmp_path / "syncserver"
            bridge_dir = tmp_path / "bridge"
            phone_dir = tmp_path / "phone"
            server_dir.mkdir()
            phone_dir.mkdir()

            env = dict(os.environ)
            env.update(
                {
                    "SYNC_HOST": "127.0.0.1",
                    "SYNC_PORT": str(port),
                    "SYNC_BASE": str(server_dir),
                    "SYNC_USER1": "sevan:secretpw",
                }
            )
            proc = subprocess.Popen(
                [sys.executable, "-m", "anki.syncserver"],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            try:
                _wait_for_port(port)

                user = bridge.BridgeUser(
                    name="sevan",
                    lector_token="ltr_live",
                    anki_user="sevan",
                    anki_pass="secretpw",
                )

                # 1. Phone already has an existing personal note and syncs to anki-sync-server first
                phone_col = Collection(str(phone_dir / "collection.anki2"))
                try:
                    basic_model = phone_col.models.by_name("Basic")
                    existing_note = phone_col.new_note(basic_model)
                    existing_note["Front"] = "Existing phone card"
                    existing_note["Back"] = "Must not be lost"
                    phone_col.add_note(existing_note, phone_col.decks.id("Default"))

                    phone_auth = phone_col.sync_login("sevan", "secretpw", sync_url)
                    out = phone_col.sync_collection(phone_auth, sync_media=False)
                    self.assertEqual(out.required, changes_enum.FULL_UPLOAD)
                    phone_col.close_for_full_sync()
                    phone_col.full_upload_or_download(
                        auth=phone_auth, server_usn=out.server_media_usn, upload=True
                    )
                    phone_col.reopen(after_full_sync=True)
                finally:
                    phone_col.close()

                # 2. Bridge (fresh PVC!) pulls phone's collection, adds 2 Lector cards, pushes to server
                api_round1 = FakeApi(
                    [
                        [
                            {
                                "lectorId": "vocab-de-live",
                                "cardType": "basic",
                                "lang": "de",
                                "word": "Katze",
                                "sentenceHtml": "Die <b>Katze</b> schläft.",
                                "translation": "chat",
                                "meaning": "chat",
                                "source": "",
                                "version": 1,
                            }
                        ]
                    ]
                )
                res1 = bridge.sync_user(
                    user,
                    lector_url="http://lector:3457",
                    anki_sync_url=sync_url,
                    data_dir=bridge_dir,
                    api_factory=lambda _u, _t: api_round1,
                )
                self.assertEqual(res1["pulled"], 1)
                self.assertEqual(res1["failed"], 0)
                self.assertEqual(len(api_round1.acked), 1)

                # 3. Phone syncs from server -> gets Lector card AND still has its original card,
                #    then reviews the Lector card and syncs back to server!
                phone_col = Collection(str(phone_dir / "collection.anki2"))
                try:
                    phone_auth = phone_col.sync_login("sevan", "secretpw", sync_url)
                    out = phone_col.sync_collection(phone_auth, sync_media=False)
                    if out.required in (changes_enum.FULL_DOWNLOAD, changes_enum.FULL_SYNC):
                        phone_col.close_for_full_sync()
                        phone_col.full_upload_or_download(
                            auth=phone_auth, server_usn=out.server_media_usn, upload=False
                        )
                        phone_col.reopen(after_full_sync=True)

                    # Both the pre-existing phone card and the new Lector card must exist!
                    self.assertEqual(len(phone_col.find_notes('"Existing phone card"')), 1)
                    lector_cards = phone_col.find_cards('"note:Lector"')
                    self.assertEqual(len(lector_cards), 1)

                    # Simulate reviewing the Lector card on the phone (Good = ease 3)
                    card = phone_col.get_card(lector_cards[0])
                    phone_col.decks.select(card.did)
                    queued = phone_col.sched.get_queued_cards(fetch_limit=10).cards[0]
                    card.start_timer()
                    phone_col.sched.answer_card(
                        phone_col.sched.build_answer(
                            card=card,
                            states=queued.states,
                            rating=phone_col.sched.answer_button_rating(3)
                            if hasattr(phone_col.sched, "answer_button_rating")
                            else 3,
                        )
                    )

                    # Push phone review to anki-sync-server (normal incremental sync!)
                    out = phone_col.sync_collection(phone_auth, sync_media=False)
                    self.assertIn(out.required, (changes_enum.NO_CHANGES, changes_enum.NORMAL_SYNC))
                finally:
                    phone_col.close()

                # 4. Bridge runs again (incremental NORMAL_SYNC) and sends the review back to Lector!
                api_round2 = FakeApi([])
                res2 = bridge.sync_user(
                    user,
                    lector_url="http://lector:3457",
                    anki_sync_url=sync_url,
                    data_dir=bridge_dir,
                    api_factory=lambda _u, _t: api_round2,
                )
                self.assertEqual(res2["pulled"], 0)
                self.assertEqual(len(api_round2.reviews_pushed), 1)
                pushed = api_round2.reviews_pushed[0]
                self.assertEqual(pushed["lectorId"], "vocab-de-live")
                # Card transitioned out of New (0) -> Learning (1) or Review (2)
                self.assertGreaterEqual(pushed["type"], 1)
                # And revlog daily review count was synced back for Lector's heatmap/streak
                self.assertTrue(any(count >= 1 for _day, count in api_round2.by_day_pushed))
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()


if __name__ == "__main__":
    unittest.main()
