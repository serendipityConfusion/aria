"""Synchronous, single-scope reference index for M2 only. No persistent storage."""
from dataclasses import dataclass


@dataclass(frozen=True)
class Scope:
    workspace: str
    assistant: str
    model: str
    revision: str
    dimension: int
    preprocessing: str


class MemoryIndex:
    def __init__(self):
        self.clear()

    def clear(self):
        self.scope = None
        self.vectors = {}

    def sync(self, scope, rows, encode):
        """Replace the complete snapshot, retaining only unchanged ID/version pairs."""
        if self.scope != scope:
            self.clear()
        current = {}
        try:
            for item_id, version, text in rows:
                if item_id in current:
                    raise ValueError("duplicate item")
                cached = self.vectors.get(item_id)
                vector = cached[1] if cached and cached[0] == version else encode(text)
                if len(vector) != scope.dimension:
                    raise ValueError("dimension mismatch")
                current[item_id] = (version, vector)
        except Exception:
            self.clear()
            raise
        self.scope = scope
        self.vectors = current
        return [vector for _, vector in current.values()]
