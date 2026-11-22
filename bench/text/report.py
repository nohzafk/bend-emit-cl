# /// script
# requires-python = ">=3.9"
# dependencies = []
# ///
"""Compare every answer and report the calls of each lane."""

import sys
from pathlib import Path

CL_FIELDS = 3  # heap bytes, GC microseconds, arena bytes


def samples(path, ops, extra, reps):
    rows = {op: [] for op in ops}
    for line in path.read_text().splitlines():
        op, us, answer, *rest = line.split("\t")
        if len(rest) != extra or not answer:
            raise ValueError(f"{path}: invalid sample {line!r}")
        rows[op].append((int(us), answer, *map(int, rest)))
    for op, runs in rows.items():
        if runs and len(runs) != reps:
            raise ValueError(f"{path}: {op} returned {len(runs)} of {reps} samples")
    return rows


def report(out, reps, arena, manifests):
    def ms(us):
        return "-" if us is None else f"{us / 1000:.3f}"

    def mean(runs, field):
        return sum(run[field] for run in runs) / len(runs) if runs else None

    bad = 0
    print(
        f"{reps} calls per op, ms; x = fastest CL call in times of the fastest native one; "
        "mean = of the CL calls; MB = CL heap of the fastest call; GC = mean per CL call"
        + ("; arena MB = mean per CL call; CL emitted with --arena" if arena else "")
    )
    head = f"{'package':<10} {'op':<14} {'native':>9} {'cl':>9} {'x':>6} {'mean':>9} {'MB':>8} {'GC':>7}"
    print(head + (f" {'arena MB':>9}" if arena else "") + "  answer")
    for manifest in manifests:
        ops = manifest.read_text().splitlines()
        name = manifest.parent.name
        res = out / name / "res"
        native = samples(res / "native.tsv", ops, 0, reps)
        cl = samples(res / "cl.tsv", ops, CL_FIELDS, reps)
        for op in ops:
            n = min(native[op], key=lambda sample: sample[0], default=None)
            c = min(cl[op], key=lambda sample: sample[0], default=None)
            ratio = f"{c[0] / n[0]:.1f}" if c and n and n[0] else "-"
            mb = f"{c[2] / 1e6:.1f}" if c else "-"
            gc = ms(mean(cl[op], 3))
            answers = {sample[1] for sample in native[op] + cl[op]}
            answer = next(iter(answers), "-")
            if len(answers) > 1:
                bad += 1
                n_answers = ",".join(sorted({sample[1] for sample in native[op]}))
                c_answers = ",".join(sorted({sample[1] for sample in cl[op]}))
                answer = f"DIFFERS: native={n_answers}, cl={c_answers}"
            row = (
                f"{name:<10} {op:<14} {ms(n and n[0]):>9} {ms(c and c[0]):>9} {ratio:>6} "
                f"{ms(mean(cl[op], 0)):>9} {mb:>8} {gc:>7}"
            )
            if arena:
                held = mean(cl[op], 4)
                row += f" {'-' if held is None else f'{held / 1e6:.1f}':>9}"
            print(f"{row}  {answer}")
    print(f"{bad} ops with a lane whose answer differs")
    return int(bad > 0)


if __name__ == "__main__":
    try:
        sys.exit(
            report(
                Path(sys.argv[1]),
                int(sys.argv[2]),
                sys.argv[3] == "arena",
                map(Path, sys.argv[4:]),
            )
        )
    except (KeyError, OSError, ValueError) as error:
        print(error, file=sys.stderr)
        sys.exit(2)
