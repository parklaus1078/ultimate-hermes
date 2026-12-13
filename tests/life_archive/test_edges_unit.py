import contextlib
import unittest

from hermes_plugins.life_archive.db import (
    EDGE_RELATIONS,
    LifeArchiveConfig,
    LifeArchiveDB,
    heads_only_clause,
    normalize_relations,
)


class UniqueViolation(Exception):
    sqlstate = "23505"

    class diag:  # noqa: N801 - mimics psycopg's Diagnostic attribute
        constraint_name = "life_edges_one_successor_idx"


class ForeignKeyViolation(Exception):
    sqlstate = "23503"


class StubConnection:
    """Records statements and how the transaction block was left (psycopg-like transaction())."""

    def __init__(self, fail_on: str = "", error: Exception | None = None, rows: dict | None = None):
        self.statements = []
        self.commits = 0
        self.rollbacks = 0
        self.transaction_exits = []
        self.fail_on = fail_on
        self.error = error
        self.rows = rows or {}
        self._last = None

    @contextlib.contextmanager
    def transaction(self):
        try:
            yield self
        except BaseException as exc:
            self.transaction_exits.append(("rolled back", type(exc).__name__))
            raise
        self.transaction_exits.append(("committed", None))

    def execute(self, sql, params=None):
        if self.fail_on and self.fail_on in sql:
            raise self.error
        self.statements.append((sql, params))
        self._last = sql
        return self

    def fetchone(self):
        for fragment, row in self.rows.items():
            if fragment in (self._last or ""):
                return row
        if "INSERT INTO life_events" in (self._last or ""):
            return {"id": self.statements[-1][1][0], "title": self.statements[-1][1][4]}
        return None

    def fetchall(self):
        return []

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1


def make_db(conn, *, has_edges: bool = True) -> LifeArchiveDB:
    db = LifeArchiveDB.__new__(LifeArchiveDB)
    db.config = LifeArchiveConfig()
    db.conn = conn
    db.has_recall_tool = True
    db.has_embedding_chunks = True
    db.has_edges = has_edges
    return db


class HeadsOnlyClauseTest(unittest.TestCase):
    def test_clause_depends_on_the_edges_table(self):
        self.assertIsNone(heads_only_clause(False))
        clause = heads_only_clause(True)
        self.assertEqual(
            clause,
            "NOT EXISTS (SELECT 1 FROM life_edges s WHERE s.relation = 'supersedes' AND s.to_id = e.id AND s.archived_at IS NULL)",
        )
        self.assertIn("x.id", heads_only_clause(True, "x"))

    def test_relations_mirror_node(self):
        self.assertEqual(len(EDGE_RELATIONS), 10)
        self.assertEqual(EDGE_RELATIONS[0], "supersedes")

    def test_recall_filters_heads_unless_include_history(self):
        conn = StubConnection()
        db = make_db(conn)
        db.recall("hermes", session_id="eval:x")
        self.assertIn("s.relation = 'supersedes'", conn.statements[0][0])
        conn.statements.clear()
        db.recall("hermes", session_id="eval:x", include_history=True)
        self.assertNotIn("s.relation = 'supersedes'", conn.statements[0][0])
        conn.statements.clear()
        db.recall("", limit=3)
        self.assertIn("s.relation = 'supersedes'", conn.statements[0][0])
        conn.statements.clear()
        make_db(conn, has_edges=False).recall("hermes", session_id="eval:x")
        self.assertNotIn("life_edges", conn.statements[0][0])


class NormalizeRelationsTest(unittest.TestCase):
    def test_folds_supersedes_and_validates(self):
        edges, target = normalize_relations([{"id": "t1", "relation": "touches"}, {"id": "t1", "relation": "touches"}, {"id": "a"}], "old")
        self.assertEqual(target, "old")
        self.assertEqual([(e["id"], e["relation"]) for e in edges], [("t1", "touches"), ("a", "relates_to"), ("old", "supersedes")])
        _, target = normalize_relations([{"id": "old", "relation": "supersedes"}], None)
        self.assertEqual(target, "old")
        with self.assertRaises(ValueError):
            normalize_relations([{"id": "a", "relation": "likes"}], None)
        with self.assertRaises(ValueError):
            normalize_relations([{"id": "b", "relation": "supersedes"}], "a")
        with self.assertRaises(ValueError):
            normalize_relations([{"id": f"e{i}"} for i in range(21)], None)


class CaptureTransactionTest(unittest.TestCase):
    def test_capture_inserts_event_edges_and_source_copy_in_one_transaction(self):
        conn = StubConnection()
        db = make_db(conn)
        event = db.capture_event(
            event_type="decision",
            title="v2",
            supersedes="old",
            relations=[{"id": "t1", "relation": "touches"}],
        )
        self.assertIn("SELECT archived_at, sensitivity FROM life_events", conn.statements[0][0])
        self.assertEqual(conn.statements[0][1], ("old",))
        statements = conn.statements[1:]
        sql = [statement for statement, _ in statements]
        self.assertIn("INSERT INTO life_events", sql[0])
        self.assertIn("INSERT INTO life_edges", sql[1])
        self.assertIn("ON CONFLICT (from_id, to_id, relation) WHERE archived_at IS NULL DO NOTHING", sql[1])
        self.assertEqual(statements[1][1][2:4], ("t1", "touches"))
        self.assertEqual(statements[2][1][2:4], ("old", "supersedes"))
        self.assertIn("INSERT INTO life_sources", sql[3])
        self.assertIn("jsonb_build_object('copiedFrom', id)", sql[3])
        self.assertIn("o.archived_at IS NULL", sql[3])
        self.assertEqual(statements[3][1], (event["id"], "old", "old"))
        self.assertEqual(conn.transaction_exits, [("committed", None)])
        self.assertEqual(conn.commits, 1)
        self.assertEqual(event["edges"], [{"to_id": "t1", "relation": "touches"}, {"to_id": "old", "relation": "supersedes"}])

    def test_supersede_of_an_archived_event_is_refused(self):
        conn = StubConnection(rows={"SELECT archived_at, sensitivity FROM life_events": {"archived_at": "2026-01-01"}})
        db = make_db(conn)
        with self.assertRaises(ValueError) as caught:
            db.capture_event(event_type="decision", title="v2", supersedes="old")
        self.assertEqual(str(caught.exception), "conflict: event old is archived; restore it first")
        self.assertIsNone(caught.exception.__cause__)
        self.assertFalse(any("INSERT INTO" in sql for sql, _ in conn.statements))

    def test_supersede_keeps_the_stricter_predecessor_sensitivity(self):
        conn = StubConnection(rows={"SELECT archived_at, sensitivity FROM life_events": {"archived_at": None, "sensitivity": "confidential"}})
        db = make_db(conn)
        db.capture_event(event_type="decision", title="v2", supersedes="old")
        insert = next(params for sql, params in conn.statements if "INSERT INTO life_events" in sql)
        self.assertEqual(insert[3], "confidential")
        conn = StubConnection(rows={"SELECT archived_at, sensitivity FROM life_events": {"archived_at": None, "sensitivity": "public"}})
        make_db(conn).capture_event(event_type="decision", title="v2", supersedes="old", sensitivity="legal_sensitive")
        insert = next(params for sql, params in conn.statements if "INSERT INTO life_events" in sql)
        self.assertEqual(insert[3], "legal_sensitive")

    def test_supersede_copies_entity_links_when_0012_is_applied(self):
        conn = StubConnection()
        db = make_db(conn)
        db.has_entities = True
        event = db.capture_event(event_type="decision", title="v2", supersedes="old")
        statements = conn.statements[1:]
        sql = [statement for statement, _ in statements]
        self.assertIn("INSERT INTO life_sources", sql[2])
        self.assertIn("INSERT INTO life_event_entities (event_id, entity_id, relation)", sql[3])
        self.assertIn("SELECT %s, ee.entity_id, ee.relation", sql[3])
        self.assertIn("WHERE ee.event_id = %s", sql[3])
        # A 'project' link is only inherited while the head keeps (or names no) project.
        self.assertIn("ee.relation <> 'project'", sql[3])
        self.assertIn("lower(btrim(n.metadata->>'project'))", sql[3])
        self.assertIn("o.archived_at IS NULL", sql[3])
        self.assertIn("ON CONFLICT DO NOTHING", sql[3])
        self.assertEqual(statements[3][1], (event["id"], event["id"], "old"))
        self.assertEqual(conn.transaction_exits, [("committed", None)])

    def test_no_entity_link_copy_without_0012_or_without_supersedes(self):
        conn = StubConnection()
        db = make_db(conn)
        db.capture_event(event_type="decision", title="v2", supersedes="old")
        self.assertFalse(any("life_event_entities" in statement for statement, _ in conn.statements))
        conn = StubConnection()
        db = make_db(conn)
        db.has_entities = True
        db.capture_event(event_type="decision", title="plain")
        self.assertFalse(any("life_event_entities" in statement for statement, _ in conn.statements))

    def test_second_supersede_rolls_back_and_raises_conflict(self):
        conn = StubConnection(
            fail_on="INSERT INTO life_edges",
            error=UniqueViolation("duplicate key"),
            rows={"SELECT from_id FROM life_edges": {"from_id": "v2"}, "WITH RECURSIVE fwd": {"id": "v3"}},
        )
        db = make_db(conn)
        with self.assertRaises(ValueError) as caught:
            db.capture_event(event_type="decision", title="competing", supersedes="v1")
        self.assertEqual(
            str(caught.exception),
            "conflict: event v1 was already superseded by v2; supersede the current head v3 instead",
        )
        self.assertEqual(conn.transaction_exits, [("rolled back", "UniqueViolation")])
        self.assertGreaterEqual(conn.rollbacks, 1)
        self.assertEqual(conn.commits, 0)
        self.assertFalse(any("INSERT INTO life_sources" in sql for sql, _ in conn.statements))

    def test_unknown_target_maps_to_value_error(self):
        conn = StubConnection(fail_on="INSERT INTO life_edges", error=ForeignKeyViolation("fk"))
        db = make_db(conn)
        with self.assertRaises(ValueError) as caught:
            db.capture_event(event_type="event", title="x", relations=[{"id": "missing"}])
        self.assertEqual(str(caught.exception), "unknown event id in relates_to/supersedes")
        self.assertEqual(conn.transaction_exits, [("rolled back", "ForeignKeyViolation")])
        self.assertEqual(conn.commits, 0)

    def test_edges_need_the_migration(self):
        db = make_db(StubConnection(), has_edges=False)
        with self.assertRaises(ValueError):
            db.capture_event(event_type="event", title="x", supersedes="old")
        plain = db.capture_event(event_type="event", title="x")
        self.assertEqual(plain["edges"], [])

    def test_link_source_failure_leaves_connection_usable(self):
        conn = StubConnection(fail_on="INSERT INTO life_sources", error=RuntimeError("rejected"))
        db = make_db(conn)
        with self.assertRaises(RuntimeError):
            db.link_source(event_id="e1", kind="url", source_uri="https://example.com")
        self.assertEqual(conn.transaction_exits, [("rolled back", "RuntimeError")])
        self.assertEqual(conn.rollbacks, 1)
        self.assertEqual(conn.commits, 0)


if __name__ == "__main__":
    unittest.main()
