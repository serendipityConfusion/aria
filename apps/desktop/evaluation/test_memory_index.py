import unittest
from dataclasses import replace
from memory_index import MemoryIndex, Scope


class IndexTest(unittest.TestCase):
    def setUp(self):
        self.scope = Scope("local", "work", "bge", "v1", 1, "document-v1")
        self.rows = [("a", "1", "one"), ("b", "1", "two")]
        self.index = MemoryIndex()
        self.encoded = []

    def encode(self, text):
        self.encoded.append(text)
        return [len(self.encoded)]

    def test_reuse_across_routes_and_invalidate_changed_or_removed_items(self):
        # Chat model, provider and handoff are intentionally absent from Scope.
        sync = lambda rows: self.index.sync(self.scope, rows, self.encode)
        self.assertEqual(sync(self.rows), [[1], [2]])
        self.assertEqual(sync(self.rows[::-1]), [[2], [1]])
        self.assertEqual(sync([("b", "2", "updated")]), [[3]])
        self.assertEqual(sync([self.rows[0]]), [[4]])
        self.assertEqual(self.encoded, ["one", "two", "updated", "one"])

    def test_scope_changes_evict_previous_vectors(self):
        for field in ("workspace", "assistant", "model", "revision", "preprocessing", "dimension"):
            with self.subTest(field=field):
                self.index.sync(self.scope, self.rows, self.encode)
                other = replace(self.scope, **{field: 2 if field == "dimension" else "other"})
                result = self.index.sync(other, self.rows, lambda _: [0] * other.dimension)
                self.assertEqual(result, [[0] * other.dimension] * 2)
                before = len(self.encoded)
                self.index.sync(self.scope, self.rows, self.encode)
                self.assertEqual(len(self.encoded), before + 2)

    def test_invalid_snapshot_cannot_restore_old_vectors(self):
        for bad in (self.rows * 2, [("c", "1", "bad")]):
            self.index.sync(self.scope, self.rows, self.encode)
            with self.assertRaises(ValueError):
                self.index.sync(self.scope, bad, lambda _: [])
            self.assertEqual(self.index.vectors, {})
