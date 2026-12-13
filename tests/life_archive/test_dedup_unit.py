import contextlib
import os
import unittest
from unittest import mock

from hermes_plugins.life_archive.db import (
    SENSITIVITY_RANK,
    LifeArchiveConfig,
    LifeArchiveDB,
    dedup_window_hours,
)


class StubConnection:
    """Records statements; `match` is the row the content-hash lookup returns."""

    def __init__(self, match=None):
        self.statements = []
        self.match = match
        self.commits = 0
        self.rollbacks = 0
        self._last = ""

    @contextlib.contextmanager
    def transaction(self):
        yield self

    def execute(self, sql, params=None):
        self.statements.append((sql, params))
        self._last = sql
        return self

    def fetchone(self):
        if "e.content_hash = public.life_event_content_hash" in self._last:
            return self.match
        if "INSERT INTO life_events" in self._last:
            params = self.statements[-1][1]
            return {"id": params[0], "title": params[4], "sensitivity": params[3]}
        return None

    def fetchall(self):
        return []

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1


def make_db(conn, *, has_dedup=True):
    db = LifeArchiveDB.__new__(LifeArchiveDB)
    db.config = LifeArchiveConfig()
    db.conn = conn
    db.has_recall_tool = True
    db.has_embedding_chunks = True
    db.has_edges = True
    db.has_entities = True
    db.has_dedup = has_dedup
    return db


def sql_of(conn):
    return [statement for statement, _ in conn.statements]


class DedupWindowTest(unittest.TestCase):
    def test_window_from_env(self):
        with mock.patch.dict(os.environ, {"HERMES_DEDUP_WINDOW_HOURS": ""}):
            self.assertEqual(dedup_window_hours(), 24)
        with mock.patch.dict(os.environ, {"HERMES_DEDUP_WINDOW_HOURS": "0"}):
            self.assertEqual(dedup_window_hours(), 0)
        with mock.patch.dict(os.environ, {"HERMES_DEDUP_WINDOW_HOURS": "99999"}):
            self.assertEqual(dedup_window_hours(), 8760)
        with mock.patch.dict(os.environ, {"HERMES_DEDUP_WINDOW_HOURS": "x"}):
            self.assertEqual(dedup_window_hours(), 24)

    def test_rank_mirrors_node(self):
        self.assertEqual(SENSITIVITY_RANK, {"public": 0, "personal": 1, "confidential": 2, "legal_sensitive": 3})


@mock.patch.dict(os.environ, {"HERMES_DEDUP_WINDOW_HOURS": "24", "HERMES_EMBED_LEGAL_SENSITIVE": ""})
class CaptureDedupTest(unittest.TestCase):
    def test_hit_in_window_returns_the_existing_row_without_insert(self):
        conn = StubConnection(match={"id": "life_evt_existing", "title": "Paid rent", "sensitivity": "confidential"})
        db = make_db(conn)
        event = db.capture_event(event_type="event", title=" Paid rent ", sensitivity="personal", metadata={"project": " Home "})
        self.assertEqual(event["id"], "life_evt_existing")
        self.assertTrue(event["deduplicated"])
        self.assertEqual(event["edges"], [])
        statements = sql_of(conn)
        self.assertFalse(any("INSERT INTO" in sql for sql in statements))
        lock_sql, lock_params = conn.statements[0]
        self.assertIn("pg_advisory_xact_lock(hashtext(public.life_event_content_hash(%s, %s, %s, %s)))", lock_sql)
        # Empty body is '' in the plugin and NULL in Node; the SQL function coalesces both.
        self.assertEqual(lock_params, ("event", "Paid rent", None, ""))
        lookup_sql, lookup_params = conn.statements[1]
        self.assertIn("e.content_hash = public.life_event_content_hash(%s, %s, %s, %s)", lookup_sql)
        self.assertIn("e.archived_at IS NULL", lookup_sql)
        self.assertIn("e.created_at > now() - make_interval(hours => %s)", lookup_sql)
        self.assertIn("coalesce(lower(btrim(e.metadata->>'project')), '') = lower(btrim(%s))", lookup_sql)
        self.assertIn("s.relation = 'supersedes'", lookup_sql)
        self.assertNotIn("occurred_at AT TIME ZONE", lookup_sql)
        self.assertEqual(lookup_params, ("event", "Paid rent", None, "", 24, "Home"))  # folded by lower() in SQL

    def test_occurred_at_adds_the_utc_day_predicate(self):
        conn = StubConnection()
        db = make_db(conn)
        db.capture_event(event_type="event", title="Weekly review done", occurred_at="2026-12-02T10:00:00Z")
        lookup_sql, lookup_params = conn.statements[1]
        self.assertIn("(e.occurred_at AT TIME ZONE 'UTC')::date = (%s::timestamptz AT TIME ZONE 'UTC')::date", lookup_sql)
        self.assertEqual(len(lookup_params), 7)
        self.assertIn("INSERT INTO life_events", sql_of(conn)[2])

    def test_stricter_request_inserts_a_superseding_event_and_drops_old_vectors(self):
        conn = StubConnection(match={"id": "life_evt_personal", "title": "Paid rent", "sensitivity": "personal"})
        db = make_db(conn)
        event = db.capture_event(event_type="event", title="Paid rent", sensitivity="legal_sensitive")
        self.assertEqual(event["sensitivity_upgraded_from"], "life_evt_personal")
        self.assertNotIn("deduplicated", event)
        self.assertEqual(event["edges"], [{"to_id": "life_evt_personal", "relation": "supersedes"}])
        statements = sql_of(conn)
        self.assertTrue(any("INSERT INTO life_sources" in sql for sql in statements))
        delete = [params for sql, params in conn.statements if "DELETE FROM life_embeddings" in sql]
        self.assertEqual(delete, [("life_evt_personal",)])

    def test_embedding_backfill_skips_copies_superseded_by_a_legal_head(self):
        conn = StubConnection()
        make_db(conn).fetch_events_for_embedding(limit=10)
        sql = conn.statements[-1][0]
        self.assertIn("sensitivity <> 'legal_sensitive'", sql)
        self.assertIn("n.sensitivity = 'legal_sensitive'", sql)
        self.assertIn("s.to_id = life_events.id", sql)
        conn = StubConnection()
        make_db(conn).fetch_events_for_embedding(limit=10, include_legal=True)
        self.assertNotIn("legal_sensitive", conn.statements[-1][0])
        conn = StubConnection()
        db = make_db(conn)
        db.has_edges = False
        db.fetch_events_for_embedding(limit=10)
        self.assertNotIn("life_edges", conn.statements[-1][0])

    def test_skipped_when_superseding_with_allow_without_migration_or_window(self):
        match = {"id": "life_evt_existing", "title": "x", "sensitivity": "legal_sensitive"}
        for kwargs, has_dedup, window in (
            ({"supersedes": "life_evt_old"}, True, "24"),
            ({"on_duplicate": "allow"}, True, "24"),
            ({}, False, "24"),
            ({}, True, "0"),
        ):
            with self.subTest(kwargs=kwargs, has_dedup=has_dedup, window=window):
                conn = StubConnection(match=match)
                db = make_db(conn, has_dedup=has_dedup)
                with mock.patch.dict(os.environ, {"HERMES_DEDUP_WINDOW_HOURS": window}):
                    event = db.capture_event(event_type="event", title="x", **kwargs)
                self.assertNotIn("deduplicated", event)
                statements = sql_of(conn)
                self.assertFalse(any("life_event_content_hash" in sql for sql in statements))
                self.assertTrue(any("INSERT INTO life_events" in sql for sql in statements))


class CheckpointAllowTest(unittest.TestCase):
    def test_plugin_checkpoints_are_never_deduplicated(self):
        import inspect

        from hermes_plugins.life_archive import LifeArchiveMemoryProvider

        source = inspect.getsource(LifeArchiveMemoryProvider._write_checkpoint)
        self.assertIn('on_duplicate="allow"', source)


class CaptureRedactionTest(unittest.TestCase):
    def test_capture_event_redacts_credentials(self):
        conn = StubConnection()
        result = make_db(conn, has_dedup=False).capture_event(
            event_type="note", title="Key sk-proj-abcdefghijklmnopqrstuvwxyz0123", body="redis://:pw12345678@cache:6379"
        )
        insert = next(params for sql, params in conn.statements if "INSERT INTO life_events" in sql)
        self.assertEqual(insert[4], "Key [REDACTED:openai_key]")
        self.assertEqual(insert[6], "redis://:[REDACTED:db_password]@cache:6379")
        self.assertTrue(result["redacted"])


if __name__ == "__main__":
    unittest.main()
