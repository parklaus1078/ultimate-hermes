import json
import unittest
from pathlib import Path

from hermes_plugins.life_archive import LifeArchiveMemoryProvider
from hermes_plugins.life_archive.db import _clean_type
from hermes_plugins.life_archive.extractors import build_checkpoint, render_checkpoint_body
from hermes_plugins.life_archive.redact import contains_secret, redact_secrets

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "redaction_cases.json"


class RedactionFixtureTest(unittest.TestCase):
    def test_shared_fixture_cases(self):
        cases = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]
        self.assertGreater(len(cases), 10)
        for case in cases:
            with self.subTest(case["name"]):
                text, redacted = redact_secrets(case["input"])
                self.assertEqual(text, case["expected"])
                self.assertEqual(redacted, case["redacted"])
                self.assertEqual(contains_secret(case["input"]), case["redacted"])


class BuildCheckpointTest(unittest.TestCase):
    def test_goal_state_next_steps_and_redaction(self):
        messages = [
            {"role": "system", "content": "ignored"},
            {"role": "user", "content": "Fix the deploy; my key is sk-proj-AbCdEfGhIjKlMnOpQrStUvWx123456"},
            {"role": "assistant", "content": "Looking."},
            {"role": "user", "content": [{"type": "text", "text": "second question"}]},
            {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "Deployed with postgresql://hermes_runtime:pa55word@db.example.invalid/postgres\n- Next: rotate the key\n다음 단계: 로그 확인\nTODO write docs\nnothing here"}
                ],
            },
        ]
        checkpoint = build_checkpoint(messages, project="ultimate-hermes")
        self.assertIsNotNone(checkpoint)
        self.assertTrue(checkpoint["redacted"])
        self.assertIn("[REDACTED:openai_key]", checkpoint["goal"])
        self.assertNotIn("sk-proj", checkpoint["goal"] + checkpoint["body"] + checkpoint["title"])
        self.assertNotIn("pa55word", checkpoint["state"] + checkpoint["body"])
        self.assertEqual(checkpoint["next_steps"], ["- Next: rotate the key", "다음 단계: 로그 확인", "TODO write docs"])
        from hermes_plugins.life_archive.extractors import _extract_next_steps
        self.assertEqual(
            _extract_next_steps("Done.\n다음 단계:\n- 통합 테스트 실행\n- 운영 배포\n\n- not a step\n**Next steps:**\n1. write docs\nafter"),
            ["통합 테스트 실행", "운영 배포", "write docs"],
        )
        self.assertTrue(checkpoint["title"].startswith("Checkpoint: ultimate-hermes - Fix the deploy"))
        self.assertTrue(checkpoint["summary"].endswith(" Next: - Next: rotate the key"))
        self.assertIn("## Next steps", checkpoint["body"])

    def test_redacts_before_cutting_to_length(self):
        key_body = "\n".join(["b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAABlwAAAAdzc2gtcn"] * 70)
        pem = f"-----BEGIN OPENSSH PRIVATE KEY-----\n{key_body}\n-----END OPENSSH PRIVATE KEY-----"
        state = "s" * 100 + "\n" + pem + "\nNext: rotate the key"
        self.assertGreater(len(state), 3000)
        messages = [
            {"role": "user", "content": "g" * 495 + " sk-ant-api03-FAKEFAKEFAKEFAKE_abc-123"},
            {"role": "assistant", "content": state},
        ]
        checkpoint = build_checkpoint(messages, project="p")
        self.assertTrue(checkpoint["redacted"])
        self.assertNotIn("sk-ant", checkpoint["goal"] + checkpoint["body"])
        self.assertNotIn("b3BlbnNzaC1", checkpoint["state"] + checkpoint["body"])
        self.assertIn("[REDACTED:pem]", checkpoint["state"])
        self.assertEqual(checkpoint["next_steps"], ["Next: rotate the key"])

    def test_empty_messages_yield_none_and_body_cap(self):
        self.assertIsNone(build_checkpoint([]))
        self.assertIsNone(build_checkpoint([{"role": "tool", "content": "x"}]))
        body = render_checkpoint_body(goal="g", state="s" * 30000)
        self.assertEqual(len(body), 20000)
        self.assertTrue(body.endswith("[truncated]"))
        self.assertNotIn("## Decisions", render_checkpoint_body(goal="g", state="s"))

    def test_checkpoint_type_is_valid(self):
        self.assertEqual(_clean_type("checkpoint"), "checkpoint")
        self.assertEqual(_clean_type("Checkpoint"), "checkpoint")


class LatestCheckpointSqlTest(unittest.TestCase):
    def test_latest_checkpoint_sql(self):
        from test_edges_unit import StubConnection, make_db

        conn = StubConnection(rows={"e.type = 'checkpoint'": {"id": "life_evt_cp"}})
        db = make_db(conn)
        self.assertEqual(db.latest_checkpoint(project=" Hermes ", session_id="s1"), {"id": "life_evt_cp"})
        sql, params = conn.statements[-1]
        self.assertIn("lower(btrim(e.metadata->>'project')) = lower(%s)", sql)
        self.assertIn("e.session_id = %s", sql)
        self.assertIn("s.relation = 'supersedes'", sql)
        self.assertEqual(params, ["Hermes", "s1"])
        self.assertIsNone(db.latest_checkpoint())
        db.latest_checkpoint(session_id="s2")
        self.assertIn("coalesce(btrim(e.metadata->>'project'), '') = ''", conn.statements[-1][0])


class StubDB:
    def __init__(self, has_edges=True, previous=None):
        self.has_edges = has_edges
        self.previous = previous
        self.captures = []
        self.lookups = []

    def _edges_enabled(self):
        return self.has_edges

    def latest_checkpoint(self, *, project="", session_id=""):
        self.lookups.append((project, session_id))
        return self.previous

    def capture_event(self, **kwargs):
        self.captures.append(kwargs)
        return {"id": f"life_evt_{len(self.captures)}"}


class PluginCheckpointHooksTest(unittest.TestCase):
    def provider(self, db):
        provider = LifeArchiveMemoryProvider(config={})
        provider._db = db
        provider._session_id = "sess-1"
        provider._project = "ultimate-hermes"
        return provider

    def test_on_pre_compress_writes_confidential_checkpoint_and_returns_empty(self):
        db = StubDB(previous={"id": "life_evt_prev"})
        result = self.provider(db).on_pre_compress(
            [{"role": "user", "content": "plan the release"}, {"role": "assistant", "content": "next: tag v0.5"}]
        )
        self.assertEqual(result, "")
        self.assertEqual(len(db.captures), 1)
        capture = db.captures[0]
        self.assertEqual(capture["event_type"], "checkpoint")
        self.assertEqual(capture["sensitivity"], "confidential")
        self.assertEqual(capture["source_kind"], "checkpoint")
        self.assertEqual(capture["supersedes"], "life_evt_prev")
        self.assertEqual(capture["metadata"]["trigger"], "pre_compress")
        self.assertEqual(capture["metadata"]["project"], "ultimate-hermes")
        self.assertEqual(capture["metadata"]["checkpoint"]["nextSteps"], ["next: tag v0.5"])
        self.assertEqual(db.lookups, [("ultimate-hermes", "sess-1")])

    def test_on_session_end_touches_extracted_events(self):
        db = StubDB()
        self.provider(db).on_session_end(
            [
                {"role": "user", "content": "We decided to use RRF fusion for recall"},
                {"role": "assistant", "content": "Done."},
            ]
        )
        self.assertEqual([c["event_type"] for c in db.captures], ["decision", "checkpoint"])
        checkpoint = db.captures[-1]
        self.assertEqual(checkpoint["relations"], [{"id": "life_evt_1", "relation": "touches"}])
        self.assertIsNone(checkpoint["supersedes"])
        self.assertEqual(checkpoint["metadata"]["trigger"], "session_end")

    def test_a_supersede_conflict_is_retried_once_against_the_new_head(self):
        class RacingDB(StubDB):
            def __init__(self):
                super().__init__(previous={"id": "life_evt_old"})

            def capture_event(self, **kwargs):
                self.captures.append(kwargs)
                if len(self.captures) == 1:
                    self.previous = {"id": "life_evt_new_head"}
                    raise ValueError("conflict: event life_evt_old was already superseded by life_evt_new_head")
                return {"id": "life_evt_written"}

        db = RacingDB()
        self.provider(db).on_pre_compress([{"role": "user", "content": "plan the release"}])
        self.assertEqual([c["supersedes"] for c in db.captures], ["life_evt_old", "life_evt_new_head"])
        self.assertEqual(len(db.lookups), 2)

    def test_without_edges_no_relations(self):
        db = StubDB(has_edges=False)
        self.provider(db).on_pre_compress([{"role": "user", "content": "hello there"}])
        self.assertIsNone(db.captures[0]["relations"])
        self.assertIsNone(db.captures[0]["supersedes"])
        self.assertEqual(db.lookups, [])


if __name__ == "__main__":
    unittest.main()
