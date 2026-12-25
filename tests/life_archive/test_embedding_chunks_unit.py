import contextlib
import json
import unittest
from pathlib import Path

from hermes_plugins.life_archive.db import RECALL_FUSION, LifeArchiveConfig, LifeArchiveDB
from hermes_plugins.life_archive.embeddings import (
    canonical_embedding_text,
    chunk_event_text,
    utf16_length,
    utf16_slice,
)

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "embedding_chunks.json"


def expand(value):
    if value is None or isinstance(value, str):
        return value
    return value["repeat"] * value["count"]


class RecordingConnection:
    def __init__(self, fail_on: str = ""):
        self.statements = []
        self.commits = 0
        self.rollbacks = 0
        self.fail_on = fail_on

    @contextlib.contextmanager
    def transaction(self):
        yield self

    def execute(self, sql, params=None):
        if self.fail_on and self.fail_on in sql:
            raise RuntimeError("statement rejected")
        self.statements.append((sql, params))
        return self

    def fetchall(self):
        return []

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1


class InsufficientPrivilege(Exception):
    sqlstate = "42501"


class PrivilegeConnection(RecordingConnection):
    def execute(self, sql, params=None):
        raise InsufficientPrivilege("permission denied for schema public")


def make_db(conn, *, has_embedding_chunks: bool) -> LifeArchiveDB:
    db = LifeArchiveDB.__new__(LifeArchiveDB)
    db.config = LifeArchiveConfig()
    db.conn = conn
    db.has_recall_tool = True
    db.has_embedding_chunks = has_embedding_chunks
    return db


class ChunkFixtureTest(unittest.TestCase):
    def test_matches_the_shared_fixture(self):
        fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(fixture["cases"]), 3)
        for case in fixture["cases"]:
            event = {key: expand(value) for key, value in case["event"].items()}
            content_hash, chunks = chunk_event_text(event)
            with self.subTest(case=case["name"]):
                self.assertEqual(content_hash, case["contentHash"])
                self.assertEqual(len(chunks), case["chunkCount"])
                self.assertEqual(
                    [{"length": utf16_length(chunk), "head": utf16_slice(chunk, 0, 40)} for chunk in chunks],
                    case["chunks"],
                )

    def test_canonical_text(self):
        event = {"title": "T", "type": "decision", "summary": None, "body": "B"}
        self.assertEqual(canonical_embedding_text(event), "Title: T\nType: decision\nSummary: \nBody: B")
        content_hash, chunks = chunk_event_text(event)
        self.assertEqual(chunks, [canonical_embedding_text(event)])
        self.assertEqual(len(content_hash), 64)


class ReplaceEmbeddingsTest(unittest.TestCase):
    def test_chunk_schema_uses_five_column_key_and_cleans_up(self):
        conn = RecordingConnection()
        db = make_db(conn, has_embedding_chunks=True)
        written = db.replace_event_embeddings(
            event_id="e1", embedding_model="m", content_hash="h", vectors=[[1.0, 0.0], [0.0, 1.0]], sensitivity="confidential"
        )
        self.assertEqual(written, 2)
        inserts = [item for item in conn.statements if "INSERT INTO life_embeddings" in item[0]]
        self.assertEqual(len(inserts), 2)
        self.assertIn("ON CONFLICT (hermes_object_type, hermes_object_id, embedding_model, content_hash, chunk_index)", inserts[0][0])
        self.assertEqual([params[6:] for _, params in inserts], [(0, 2), (1, 2)])
        cleanup = next(item for item in conn.statements if "DELETE FROM life_embeddings" in item[0])
        self.assertIn("chunk_index >= %s", cleanup[0])
        self.assertEqual(cleanup[1], ("e1", "m", "h", 2))
        self.assertTrue(any("DELETE FROM life_embedding_jobs" in sql for sql, _ in conn.statements))
        self.assertEqual(conn.commits, 1)

    def test_legacy_schema_keeps_four_column_key(self):
        conn = RecordingConnection()
        db = make_db(conn, has_embedding_chunks=False)
        db.upsert_event_embedding(event_id="e1", embedding_model="m", embedding=[1.0], content_hash="h")
        sql = conn.statements[0][0]
        self.assertIn("ON CONFLICT (hermes_object_type, hermes_object_id, embedding_model, content_hash)\n", sql)
        self.assertNotIn("chunk_index", sql)
        self.assertFalse(any("life_embedding_jobs" in item[0] for item in conn.statements))

    def test_failure_rolls_back_and_raises(self):
        conn = RecordingConnection(fail_on="DELETE FROM life_embeddings")
        db = make_db(conn, has_embedding_chunks=True)
        with self.assertRaises(RuntimeError):
            db.replace_event_embeddings(event_id="e1", embedding_model="m", content_hash="h", vectors=[[1.0]])
        self.assertEqual(conn.rollbacks, 1)
        self.assertEqual(conn.commits, 0)


class RecallFusionTest(unittest.TestCase):
    def test_rrf_merge(self):
        db = make_db(RecordingConnection(), has_embedding_chunks=True)
        primary = [
            {"id": "a", "match_kind": "keyword", "score": 0.9},
            {"id": "b", "match_kind": "fuzzy", "score": 0.8},
        ]
        semantic = [{"id": "c", "match_kind": "semantic", "score": 0.99}, {"id": "b", "match_kind": "semantic", "score": 0.5}]
        merged = db._merge_recall_rows(primary, semantic, limit=10)
        self.assertEqual(RECALL_FUSION, "rrf")
        self.assertEqual([row["id"] for row in merged], ["b", "a", "c"])
        self.assertEqual(merged[0]["match_kind"], "fuzzy+semantic")
        self.assertEqual(merged[0]["score"], round(1 / 62 + 1 / 62, 4))
        self.assertEqual(merged[1]["score"], round(1 / 61, 4))
        self.assertEqual(db._merge_recall_rows(primary, [], limit=1)[0]["id"], "a")

    def test_semantic_search_returns_best_chunk_per_event(self):
        conn = RecordingConnection()
        db = make_db(conn, has_embedding_chunks=True)
        db.semantic_search(embedding=[1.0, 0.0], embedding_model="m", project="hermes", limit=10)
        self.assertIn("set_config('hnsw.ef_search'", conn.statements[0][0])
        self.assertEqual(conn.statements[0][1], ("200",))
        sql, params = conn.statements[1]
        self.assertIn("GROUP BY id", sql)
        self.assertIn("1 - best.distance >= %s", sql)
        self.assertEqual(params[1], "m")
        self.assertEqual(params[3], 200)
        self.assertEqual(params[-1], 10)


class ApplySchemaTest(unittest.TestCase):
    def test_insufficient_privilege_is_rolled_back_and_ignored(self):
        conn = PrivilegeConnection()
        db = make_db(conn, has_embedding_chunks=True)
        db.connect = lambda: None
        with self.assertLogs("hermes_plugins.life_archive.db", level="INFO"):
            db.apply_schema(FIXTURE)
        self.assertEqual(conn.rollbacks, 1)

    def test_other_errors_still_raise(self):
        conn = RecordingConnection(fail_on="{")
        db = make_db(conn, has_embedding_chunks=True)
        db.connect = lambda: None
        with self.assertRaises(RuntimeError):
            db.apply_schema(FIXTURE)


if __name__ == "__main__":
    unittest.main()
