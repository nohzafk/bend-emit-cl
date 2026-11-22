# /// script
# requires-python = ">=3.9"
# dependencies = []
# ///
"""Write the 20000-row CSV fixture and its 50-row documents."""

import csv
import io
import sys
from pathlib import Path


def row(i):
    note = ["plain", "has, comma", 'say "hi"', "two\r\nlines", ""][i % 5]
    return [str(i), f"user {i}", note, str(i * 7 % 1000), f"t{i % 13}"]


def part(start):
    out = io.StringIO(newline="")
    csv.writer(out, lineterminator="\r\n").writerows(
        row(i) for i in range(start, start + 50)
    )
    return out.getvalue().encode("ascii")


if __name__ == "__main__":
    path = Path(sys.argv[1])
    parts = [part(start) for start in range(0, 20000, 50)]
    path.write_bytes(b"".join(parts))
    Path(f"{path}.parts").write_bytes(b"\x1e".join(parts))
