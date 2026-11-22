# /// script
# requires-python = ">=3.9"
# dependencies = []
# ///
"""Write the bend-kit CommonMark benchmark's 100-section document."""

import sys
from pathlib import Path


def section(i):
    return (
        f'## Section {i}\n\nSome *emphasis*, **strong**, `code <tag>`, and a [link](https://example.com/{i}?a=1&b=2 "title {i}").\n'
        'Text with &amp; entities &lt; and <span class="x">inline html</span>.\n\n'
        f"- item one\n- item two with `code`\n  - nested *item* {i}\n\n1. first\n2. second\n\n"
        f"> A quote with **bold** text\n> across lines.\n\n```python\ndef f(x):\n    return x < {i}\n```\n\n---\n\n"
    )


if __name__ == "__main__":
    doc = "".join(section(i) for i in range(100))
    Path(sys.argv[1]).write_bytes(doc.encode("ascii"))
