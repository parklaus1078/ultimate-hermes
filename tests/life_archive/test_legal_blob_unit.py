import os
import unittest
from unittest import mock

from test_dedup_unit import StubConnection, make_db, sql_of


class LockedStub(StubConnection):
    """fetchall of the advisory-lock select returns one row per owned blob."""

    def __init__(self, owned=1, target=None, orphaned=False):
        super().__init__()
        self.owned = owned
        self.target = target if target is not None else {"archived_at": None, "successor": None}
        self.orphaned = orphaned

    def fetchone(self):
        if "INSERT INTO life_sources" in self._last:
            return {"id": "life_src_x", "event_id": "legal_case"}
        if "SELECT e.archived_at" in self._last:
            return self.target
        if "to_regclass('public.life_blobs')" in self._last:
            return {"has_blobs": True}
        if "FROM life_blobs b" in self._last:
            return {"orphaned": 1} if self.orphaned else None
        return super().fetchone()

    def fetchall(self):
        if "pg_advisory_xact_lock" in self._last:
            return [{"pg_advisory_xact_lock": ""}] * self.owned
        return []


SHA = "a" * 64


class LegalBlobEmbeddingTest(unittest.TestCase):
    def test_link_source_with_sha256_deletes_blob_text_vectors_under_lock(self):
        conn = LockedStub()
        with mock.patch.dict(os.environ, {"HERMES_EMBED_LEGAL_SENSITIVE": ""}):
            make_db(conn).link_source(event_id="legal_case", kind="file", source_uri="blob:x", sha256=SHA)
        statements = sql_of(conn)
        lock = next(i for i, sql in enumerate(statements) if "pg_advisory_xact_lock" in sql)
        delete = next(i for i, sql in enumerate(statements) if "hermes_object_type = 'blob_text'" in sql)
        self.assertLess(lock, delete)
        self.assertIn("e.sensitivity = 'legal_sensitive'", statements[delete])

    def test_no_delete_without_legal_blobs_or_sha256_or_when_legal_is_embedded(self):
        for owned, sha, env in ((0, SHA, ""), (1, "", ""), (1, SHA, "true")):
            conn = LockedStub(owned)
            with mock.patch.dict(os.environ, {"HERMES_EMBED_LEGAL_SENSITIVE": env}):
                make_db(conn).link_source(event_id="legal_case", kind="file", source_uri="blob:x", sha256=sha)
            self.assertFalse(any("hermes_object_type = 'blob_text'" in sql for sql in sql_of(conn)), (owned, sha, env))

    def test_link_source_normalizes_and_validates_sha256(self):
        conn = LockedStub()
        with mock.patch.dict(os.environ, {"HERMES_EMBED_LEGAL_SENSITIVE": ""}):
            make_db(conn).link_source(event_id="legal_case", kind="file", source_uri="blob:x", sha256="  " + "A" * 64 + " ")
        insert = next(params for sql, params in conn.statements if "INSERT INTO life_sources" in sql)
        self.assertIn("a" * 64, insert)
        self.assertTrue(any("hermes_object_type = 'blob_text'" in sql for sql in sql_of(conn)))
        with self.assertRaises(ValueError):
            make_db(LockedStub()).link_source(event_id="e", kind="file", source_uri="blob:x", sha256="not-a-hash")


    def test_link_source_refuses_archived_only_blob_and_inactive_targets(self):
        cases = (
            (LockedStub(orphaned=True), LookupError, "No active blob"),
            (LockedStub(target={"archived_at": "2026-01-01", "successor": None}), LookupError, "No active event"),
            (LockedStub(target={"archived_at": None, "successor": "life_evt_v2"}), ValueError, "superseded"),
        )
        for conn, error, message in cases:
            with self.assertRaisesRegex(error, message):
                make_db(conn).link_source(event_id="e", kind="file", source_uri="blob:x", sha256=SHA)
            self.assertFalse(any("INSERT INTO life_sources" in sql for sql in sql_of(conn)))


if __name__ == "__main__":
    unittest.main()
