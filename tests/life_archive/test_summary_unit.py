import json
import unittest
from datetime import datetime, timezone

from hermes_plugins.life_archive import LifeArchiveMemoryProvider
from hermes_plugins.life_archive.db import (
    DETAIL_HINT,
    SUMMARY_METADATA_MAX_CHARS,
    LifeArchiveConfig,
    LifeArchiveDB,
    _row_to_public,
    body_excerpt,
    cap_summary_metadata,
    summary_columns,
)
from hermes_plugins.life_archive.tools import TOOL_SCHEMAS

AT = datetime(2026, 12, 1, tzinfo=timezone.utc)


def summary_row(**overrides):
    row = {
        "id": "life_evt_1",
        "occurred_at": AT,
        "type": "decision",
        "sensitivity": "personal",
        "title": "Budget split",
        "summary": None,
        "confidence": "agent_inferred",
        "created_by_profile": "test",
        "session_id": None,
        "platform": "cli",
        "source_kind": "manual_note",
        "metadata": {"project": "Hermes"},
        "created_at": AT,
        "updated_at": AT,
        "archived_at": None,
        "body_excerpt": "The body starts here.",
        "body_chars": 21,
    }
    row.update(overrides)
    return row


class StubConnection:
    """Answers get_event's statements from a small table of rows."""

    def __init__(self, events, sources=None):
        self.events = events
        self.sources = sources or []
        self.statements = []
        self.rollbacks = 0
        self._last = ("", None)

    def execute(self, sql, params=None):
        self.statements.append((sql, params))
        self._last = (sql, params)
        return self

    def fetchone(self):
        sql, params = self._last
        if "FROM life_events e WHERE e.id = %s" in sql:
            return self.events.get(params[0])
        if "WITH RECURSIVE fwd" in sql:
            return {"id": "life_evt_head"}
        return None

    def fetchall(self):
        sql, _ = self._last
        if "FROM life_sources" in sql:
            return self.sources
        return []

    def commit(self):
        pass

    def rollback(self):
        self.rollbacks += 1


def make_db(conn):
    db = LifeArchiveDB.__new__(LifeArchiveDB)
    db.config = LifeArchiveConfig()
    db.conn = conn
    db.has_recall_tool = True
    db.has_embedding_chunks = True
    db.has_edges = True
    db.has_core_memory = True
    return db


def full_row(**overrides):
    row = dict(summary_row())
    row.pop("body_excerpt")
    row.pop("body_chars")
    row.update({"body": "Full body text.", "superseded_by": None})
    row.update(overrides)
    return row


class SummaryMapperTest(unittest.TestCase):
    def test_summary_columns_are_explicit_without_body(self):
        sql = summary_columns("e")
        self.assertNotIn("e.*", sql)
        self.assertNotIn("search_vector", sql)
        self.assertIn("left(e.body, 280) AS body_excerpt", sql)
        self.assertIn("char_length(coalesce(e.body, '')) AS body_chars", sql)
        stripped = sql.replace("left(e.body, 280)", "").replace("coalesce(e.body, '')", "")
        self.assertNotIn("e.body", stripped)
        self.assertIn("e.updated_at", sql)

    def test_mapper_falls_back_to_the_body_excerpt(self):
        out = _row_to_public(summary_row())
        self.assertEqual(out["summary"], "The body starts here.")
        self.assertTrue(out["summary_is_excerpt"])
        self.assertEqual(out["body_chars"], 21)
        self.assertEqual(out["project"], "Hermes")
        self.assertNotIn("body", out)
        self.assertNotIn("body_excerpt", out)
        self.assertEqual(out["updated_at"], AT.isoformat())

        stored = _row_to_public(summary_row(summary="Stored"))
        self.assertEqual(stored["summary"], "Stored")
        self.assertFalse(stored["summary_is_excerpt"])

        empty = _row_to_public(summary_row(body_excerpt=None, body_chars=0))
        self.assertIsNone(empty["summary"])
        self.assertFalse(empty["summary_is_excerpt"])

        self.assertEqual(body_excerpt("x" * 280, 5000), "x" * 280 + "...")
        self.assertEqual(body_excerpt("short", 5), "short")

    def test_metadata_is_capped_like_node(self):
        big = {
            "project": "Hermes",
            "source_system": "linear",
            "external_id": "ENG-1",
            "auth": {"sub": "x"},
            "checkpoint": {"state": "x" * SUMMARY_METADATA_MAX_CHARS},
        }
        capped, truncated = cap_summary_metadata(big)
        self.assertTrue(truncated)
        self.assertEqual(sorted(capped), ["auth", "external_id", "project", "source_system"])
        out = _row_to_public(summary_row(metadata=big))
        self.assertTrue(out["metadata_truncated"])
        self.assertNotIn("metadata_truncated", _row_to_public(summary_row()))

    def test_full_rows_are_unchanged(self):
        out = _row_to_public({"id": "x", "body": "kept", "created_at": AT})
        self.assertEqual(out, {"id": "x", "body": "kept", "created_at": AT.isoformat()})


class GetEventTest(unittest.TestCase):
    def test_get_event_returns_body_sources_and_head(self):
        conn = StubConnection(
            {"life_evt_1": full_row(superseded_by="life_evt_2")},
            sources=[{"id": "s1", "kind": "url", "source_uri": "https://example.com", "captured_at": AT, "metadata": {}}],
        )
        result = make_db(conn).get_event("life_evt_1")
        self.assertFalse(result["archived"])
        self.assertEqual(result["superseded_by"], "life_evt_2")
        self.assertEqual(result["head_id"], "life_evt_head")
        self.assertEqual(result["event"]["body"], "Full body text.")
        self.assertTrue(result["event"]["summary_is_excerpt"])
        self.assertEqual(result["event"]["body_chars"], 15)
        self.assertEqual(result["sources"][0]["source_uri"], "https://example.com")
        first_sql = conn.statements[0][0]
        self.assertNotIn("e.*", first_sql)
        self.assertNotIn("search_vector", first_sql)
        self.assertGreaterEqual(conn.rollbacks, 1)

        without = make_db(StubConnection({"life_evt_1": full_row()})).get_event("life_evt_1", include_sources=False)
        self.assertNotIn("sources", without)

    def test_archived_event_returns_metadata_only(self):
        conn = StubConnection({"gone": full_row(id="gone", archived_at=AT)}, sources=[{"id": "s1"}])
        result = make_db(conn).get_event("gone")
        self.assertTrue(result["archived"])
        self.assertEqual(sorted(result["event"]), ["archived_at", "id", "occurred_at", "title", "type"])
        self.assertNotIn("sources", result)
        self.assertNotIn("Full body text.", json.dumps(result, default=str))

    def test_unknown_id_raises_lookup_error(self):
        with self.assertRaises(LookupError):
            make_db(StubConnection({})).get_event("missing")
        with self.assertRaises(ValueError):
            make_db(StubConnection({})).get_event("")

    def test_tool_is_exposed_and_dispatched(self):
        names = {schema["name"] for schema in TOOL_SCHEMAS}
        self.assertIn("life_get_event", names)
        provider = LifeArchiveMemoryProvider({"auto_capture_turns": False})
        provider._db = make_db(StubConnection({"life_evt_1": full_row()}))
        payload = json.loads(provider.handle_tool_call("life_get_event", {"id": "life_evt_1"}))
        self.assertTrue(payload["success"])
        self.assertEqual(payload["event"]["body"], "Full body text.")
        missing = json.loads(provider.handle_tool_call("life_get_event", {"id": "nope"}))
        self.assertFalse(missing["success"])
        self.assertIn("No event with id", missing["error"])
        self.assertIn("life_get_event", DETAIL_HINT)



class KeywordRecallSqlTest(unittest.TestCase):
    def test_or_tsquery_word_similarity_and_escaped_substring(self):
        conn = StubConnection({})
        db = make_db(conn)
        db.record_recall_hits = lambda **kwargs: None
        db.recall("프로젝트를 50%_", limit=5)
        sql, params = conn.statements[0]
        self.assertIn("replace(plainto_tsquery('simple', %s)::text, ' & ', ' | ')", sql)
        self.assertIn("word_similarity(%s, e.title) >= 0.5", sql)
        self.assertIn("e.title ILIKE ANY(%s::text[])", sql)
        self.assertIn(["%프로젝트를 50\\%\\_%", "%프로젝트%"], params)
        self.assertEqual(params[-1], 5)

    def test_one_character_query_has_no_substring_pattern_and_particles_add_stems(self):
        conn = StubConnection({})
        db = make_db(conn)
        db.record_recall_hits = lambda **kwargs: None
        db.recall("a", limit=5)
        _, params = conn.statements[0]
        self.assertIn([], params)
        self.assertNotIn("%a%", params)
        from hermes_plugins.life_archive.db import particle_stems
        self.assertEqual(particle_stems("김지훈에게 인증서는, 게이트웨이의 판교로"), ["김지훈", "인증서", "게이트웨이", "판교"])
        self.assertEqual(particle_stems("마이그레이션 database 이를"), [])


class ProjectStatusTest(unittest.TestCase):
    def test_exact_project_rows_and_blockers_in_the_body_excerpt(self):
        class ProjectConn(StubConnection):
            def fetchall(self):
                sql, _ = self._last
                if "lower(btrim(e.metadata->>'project')) = lower(btrim(%s::text))" in sql:
                    return [summary_row(summary="Stored summary", body_excerpt="We are blocked on review.")]
                return []

        conn = ProjectConn({})
        db = make_db(conn)
        db.has_entities = True
        status = db.project_status(project="  Hermes ")
        sql, params = conn.statements[0]
        # Folded by Postgres on both sides (Python lower() can disagree for non-ASCII names).
        self.assertIn("en.type = 'project' AND en.name_key = lower(btrim(%s::text))", sql)
        self.assertIn("FROM life_entity_merges m", sql)
        self.assertIn("s.relation = 'supersedes'", sql)
        self.assertNotIn("ILIKE", sql.upper())
        self.assertEqual(params, ["Hermes", "Hermes", "Hermes", 20])
        self.assertEqual([event["id"] for event in status["recent_events"]], ["life_evt_1"])
        self.assertNotIn("body_excerpt", status["recent_events"][0])
        # The stored summary does not hide a blocker word that only the body excerpt carries.
        self.assertEqual([event["id"] for event in status["possible_blockers"]], ["life_evt_1"])


if __name__ == "__main__":
    unittest.main()
