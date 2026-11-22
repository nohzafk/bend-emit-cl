# /// script
# requires-python = ">=3.9"
# dependencies = []
# ///
"""Write the bend-kit JSON benchmark's 4000-record fixture."""

import json
import sys
from pathlib import Path


def record(i):
    return {
        "active": i % 3 == 0,
        "id": i,
        "meta": None,
        "name": f"user {i}",
        "nested": {"x": i * 7 % 1000, "y": [i % 10, i % 100, -i]},
        "note": 'line one\nline "two"\ttab \\ slash',
        "score": i + 0.5,
        "tags": [f"t{i % 5}", f"t{i % 7}"],
    }


if __name__ == "__main__":
    count = 4000
    records = [record(i) for i in range(count)]
    doc = json.dumps({"count": count, "items": records}, indent=2)
    Path(sys.argv[1]).write_bytes(doc.encode("ascii"))
    parts = (json.dumps(item, indent=2).encode("ascii") for item in records)
    Path(sys.argv[1] + ".parts").write_bytes(b"\x1e".join(parts))
