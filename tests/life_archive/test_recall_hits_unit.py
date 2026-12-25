import contextlib
import json
import unittest

from hermes_plugins.life_archive.db import LifeArchiveConfig, LifeArchiveDB


class ExplodingConnection:
    def __getattr__(self, name):
        raise AssertionError(f"connection must not be used (accessed {name})")


class RecordingConnection:
    def __init__(self, fail_insert: bool = False):
        self.statements = []
        self.commits = 0
        self.rollbacks = 0
        self.fail_insert = fail_insert

    @contextlib.contextmanager
    def transaction(self):
        yield self

    def execute(self, sql, params=None):
        if self.fail_insert and "INSERT" in sql:
            raise RuntimeError("insert rejected")
        self.statements.append((sql, params))
        return self

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1


def make_db(conn, has_recall_tool: bool) -> LifeArchiveDB:
    # Bypass __init__ (it requires psycopg); the methods under test only use these attributes.
    db = LifeArchiveDB.__new__(LifeArchiveDB)
    db.config = LifeArchiveConfig()
    db.conn = conn
    db.has_recall_tool = has_recall_tool
    return db


class RecallHitsUnitTest(unittest.TestCase):
    def test_eval_and_dashboard_sessions_never_touch_the_connection(self):
        for session_id in ("eval:life_evalrun_1", "eval:real:abc", "dashboard:browse"):
            db = make_db(ExplodingConnection(), has_recall_tool=True)
            db.record_recall_hits(query="q", rows=[{"id": "e1", "score": 1}], session_id=session_id, tool="life_recall")

    def test_writes_tool_rank_and_filters_when_columns_exist(self):
        conn = RecordingConnection()
        db = make_db(conn, has_recall_tool=True)
        db.record_recall_hits(
            query="hermes",
            rows=[{"id": "e1", "match_kind": "keyword", "score": 0.9}, {"id": "e2", "match_kind": "fuzzy", "score": 0.2}],
            session_id="s1",
            tool="life_recall",
            filters={"type": None, "sensitivity": "personal", "project": None},
        )
        self.assertEqual(len(conn.statements), 2)
        sql, params = conn.statements[0]
        self.assertIn("rank, tool, fusion, filters", sql)
        self.assertEqual(params[2], "e1")
        self.assertEqual(params[6], 1)
        self.assertEqual(params[7], "life_recall")
        self.assertEqual(params[8], "rrf")
        self.assertEqual(json.loads(params[9])["sensitivity"], "personal")
        self.assertEqual(conn.statements[1][1][6], 2)
        self.assertEqual(conn.commits, 1)

    def test_zero_results_write_one_none_row(self):
        conn = RecordingConnection()
        db = make_db(conn, has_recall_tool=True)
        db.record_recall_hits(query="nothing", rows=[], session_id="s1", tool="prefetch")
        self.assertEqual(len(conn.statements), 1)
        params = conn.statements[0][1]
        self.assertIsNone(params[2])
        self.assertEqual(params[3], "none")
        self.assertIsNone(params[6])
        self.assertEqual(params[7], "prefetch")

    def test_legacy_schema_keeps_old_insert(self):
        conn = RecordingConnection()
        db = make_db(conn, has_recall_tool=False)
        db.record_recall_hits(query="q", rows=[], session_id="s1", tool="life_recall")
        self.assertEqual(conn.statements, [])
        db.record_recall_hits(query="q", rows=[{"id": "e1", "score": 1}], session_id="s1", tool="life_recall")
        self.assertEqual(len(conn.statements), 1)
        self.assertNotIn("tool", conn.statements[0][0])

    def test_failed_insert_is_rolled_back_and_swallowed(self):
        conn = RecordingConnection(fail_insert=True)
        db = make_db(conn, has_recall_tool=True)
        with self.assertLogs("hermes_plugins.life_archive.db", level="WARNING") as logs:
            db.record_recall_hits(query="q", rows=[{"id": "e1", "score": 1}], session_id="s1", tool="life_recall")
        self.assertEqual(conn.rollbacks, 1)
        self.assertIn("RuntimeError", logs.output[0])
        self.assertNotIn("insert rejected", logs.output[0])


if __name__ == "__main__":
    unittest.main()
