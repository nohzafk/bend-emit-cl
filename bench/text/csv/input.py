# /// script
# requires-python = ">=3.9"
# dependencies = []
# ///
"""Write the bend-kit CSV benchmark's 20000-row fixture."""

import csv
import sys
from pathlib import Path


def row(i):
    note = ["plain", "has, comma", 'say "hi"', "two\r\nlines", ""][i % 5]
    return [str(i), f"user {i}", note, str(i * 7 % 1000), f"t{i % 13}"]


if __name__ == "__main__":
    with Path(sys.argv[1]).open("w", encoding="ascii", newline="") as out:
        csv.writer(out, lineterminator="\r\n").writerows(row(i) for i in range(20000))
