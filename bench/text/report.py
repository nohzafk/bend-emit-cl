# /// script
# requires-python = ">=3.9"
# dependencies = []
# ///
"""Compare every answer and report the fastest sample in each lane."""

import sys
from pathlib import Path


def samples(path, ops, with_heap, reps):
    rows = {op: [] for op in ops}
    for line in path.read_text().splitlines():
        op, us, answer, *heap = line.split("\t")
        if len(heap) != with_heap or not answer:
            raise ValueError(f"{path}: invalid sample {line!r}")
        rows[op].append((int(us), answer, int(heap[0]) if heap else None))
    for op, runs in rows.items():
        if runs and len(runs) != reps:
            raise ValueError(f"{path}: {op} returned {len(runs)} of {reps} samples")
    return rows


def report(out, reps, manifests):
    def ms(run):
        return f"{run[0] / 1000:.3f}" if run else "-"

    bad = 0
    print(
        f"fastest of {reps} calls, ms; x = times native; MB = CL heap for the fastest call"
    )
    print(
        f"{'package':<10} {'op':<14} {'native':>9} {'cl':>9} {'x':>7} {'MB':>8}  answer"
    )
    for manifest in manifests:
        ops = manifest.read_text().splitlines()
        name = manifest.parent.name
        res = out / name / "res"
        native = samples(res / "native.tsv", ops, False, reps)
        cl = samples(res / "cl.tsv", ops, True, reps)
        for op in ops:
            n = min(native[op], key=lambda sample: sample[0], default=None)
            c = min(cl[op], key=lambda sample: sample[0], default=None)
            ratio = f"{c[0] / n[0]:.1f}" if c and n and n[0] else "-"
            mb = f"{c[2] / 1e6:.1f}" if c else "-"
            answers = {sample[1] for sample in native[op] + cl[op]}
            answer = next(iter(answers), "-")
            if len(answers) > 1:
                bad += 1
                n_answers = ",".join(sorted({sample[1] for sample in native[op]}))
                c_answers = ",".join(sorted({sample[1] for sample in cl[op]}))
                answer = f"DIFFERS: native={n_answers}, cl={c_answers}"
            print(
                f"{name:<10} {op:<14} {ms(n):>9} {ms(c):>9} {ratio:>7} {mb:>8}  {answer}"
            )
    print(f"{bad} ops with a lane whose answer differs")
    return int(bad > 0)


if __name__ == "__main__":
    try:
        sys.exit(report(Path(sys.argv[1]), int(sys.argv[2]), map(Path, sys.argv[3:])))
    except (KeyError, OSError, ValueError) as error:
        print(error, file=sys.stderr)
        sys.exit(2)
