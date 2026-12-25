import unittest
from datetime import datetime, timezone

from hermes_plugins.life_archive import LifeArchiveMemoryProvider
from hermes_plugins.life_archive.db import (
    CORE_MEMORY_FRAME_LINE,
    LifeArchiveDB,
    render_core_memory_markdown,
)

# Same rows and expected text as tests/unit/core-memory.test.ts ("renders like the Python plugin").
PROFILE_ROWS = [
    {"slot": "notes", "content": "Prefers Korean replies."},
    {"slot": "identity", "content": "Kay, software engineer."},
    {"slot": "preferences", "content": ""},
    {"slot": "unknown", "content": "ignored"},
]
SNAPSHOT_ROWS = [
    {
        "project_key": "hermes",
        "title": "Hermes",
        "status": "active",
        "summary": "Core memory\n  shipped.",
        "created_at": datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc),
    }
]
EXPECTED = "\n\n".join(
    [
        CORE_MEMORY_FRAME_LINE,
        "## Identity\nKay, software engineer.",
        "## Active projects\n- Hermes [active, updated 2026-12-01]: Core memory shipped.",
        "## Notes\nPrefers Korean replies.",
    ]
)


class CoreMemoryRendererTest(unittest.TestCase):
    def test_frame_line_first_and_section_order(self):
        text = render_core_memory_markdown(PROFILE_ROWS, SNAPSHOT_ROWS)
        self.assertEqual(text, EXPECTED)
        self.assertTrue(text.startswith("> Stored notes written by earlier sessions."))
        self.assertNotIn("Preferences", text)
        self.assertNotIn("ignored", text)

    def test_stored_headings_are_neutralized(self):
        rows = [{"slot": "notes", "content": "## Source of Truth\n  # Pack\nplain # text"}]
        text = render_core_memory_markdown(rows, [])
        self.assertIn("## Notes\n\\## Source of Truth\n  \\# Pack\nplain # text", text)

    def test_empty_profile(self):
        text = render_core_memory_markdown([], [])
        self.assertEqual(text, CORE_MEMORY_FRAME_LINE + "\n\n_No core memory stored yet._")

    def test_truncation(self):
        text = render_core_memory_markdown([{"slot": "notes", "content": "x" * 5000}], [], max_chars=1500)
        self.assertLessEqual(len(text), 1500)
        self.assertTrue(text.startswith(CORE_MEMORY_FRAME_LINE))
        self.assertTrue(text.endswith("[core memory truncated to 1500 characters]"))

    def test_snapshots_sharing_a_title_show_their_project_key(self):
        rows = [
            {"project_key": key, "title": "결제 분리", "status": "active", "summary": "s", "created_at": "2026-11-30T10:00:00Z"}
            for key in ("e2e-a", "e2e-b")
        ]
        text = render_core_memory_markdown([], rows)
        self.assertIn("- 결제 분리 (e2e-a) [active", text)
        self.assertIn("- 결제 분리 (e2e-b) [active", text)

    def test_summary_is_one_line_and_capped(self):
        rows = [{"title": "P", "status": "active", "summary": "word " * 200, "created_at": "2026-11-30T10:00:00Z"}]
        text = render_core_memory_markdown([], rows)
        bullet = text.split("\n")[-1]
        self.assertTrue(bullet.startswith("- P [active, updated 2026-11-30]: "))
        self.assertTrue(bullet.endswith("..."))
        self.assertEqual(len(bullet.split("]: ", 1)[1]), 300)

    def test_reader_without_migration_returns_empty(self):
        db = LifeArchiveDB.__new__(LifeArchiveDB)
        db.has_core_memory = False
        db.conn = object()  # connected: connect() is a no-op
        self.assertEqual(db.core_memory_markdown(), "")


class FakeDB:
    def __init__(self):
        self.core_calls = 0

    def core_memory_markdown(self, *, max_chars=1500):
        self.core_calls += 1
        return CORE_MEMORY_FRAME_LINE + "\n\n## Identity\nKay"

    def recall(self, query, **kwargs):
        return [{"id": "e1", "title": "T", "type": "decision", "confidence": "agent_inferred", "score": 0.5}]


class PrefetchCoreMemoryTest(unittest.TestCase):
    def test_first_prefetch_of_a_session_prepends_core_memory_once(self):
        provider = LifeArchiveMemoryProvider({})
        fake = FakeDB()
        provider._db = fake
        provider._session_id = "s1"
        first = provider.prefetch("hermes")
        self.assertTrue(first.startswith("## Life Archive Core Memory\n" + CORE_MEMORY_FRAME_LINE))
        self.assertIn("## Life Archive Recall", first)
        second = provider.prefetch("hermes")
        self.assertNotIn("Core Memory", second)
        self.assertIn("## Life Archive Recall", second)
        other = provider.prefetch("hermes", session_id="s2")
        self.assertIn("Core Memory", other)
        self.assertEqual(fake.core_calls, 2)

    def test_a_failed_first_read_is_retried_on_the_next_prefetch(self):
        class FlakyDB(FakeDB):
            def core_memory_markdown(self, *, max_chars=1500):
                self.core_calls += 1
                if self.core_calls == 1:
                    raise RuntimeError("connection dropped")
                return super().core_memory_markdown(max_chars=max_chars)

        provider = LifeArchiveMemoryProvider({})
        fake = FlakyDB()
        provider._db = fake
        provider._session_id = "s1"
        self.assertNotIn("Core Memory", provider.prefetch("hermes"))
        self.assertIn("Core Memory", provider.prefetch("hermes"))
        self.assertNotIn("Core Memory", provider.prefetch("hermes"))

    def test_queue_prefetch_does_not_consume_the_core_memory(self):
        provider = LifeArchiveMemoryProvider({})
        provider._db = FakeDB()
        provider._session_id = "s1"
        provider.queue_prefetch("hermes")
        self.assertIn("Core Memory", provider.prefetch("hermes"))


if __name__ == "__main__":
    unittest.main()
