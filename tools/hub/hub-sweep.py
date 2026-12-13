#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Emit the pure packages of BendHub and compile what comes out in SBCL.

    tools/hub/hub-sweep.py <work-dir> [--emitter DIR] [--jobs N] [--only TEXT | --unit PACKAGE FILE] [--refresh]
        [--run] [--cases N] [--run-timeout SECONDS]

A package is pure when neither it nor a package it imports carries native code; of each
name the latest version is taken. A package with an entry file is emitted from it. One
without is emitted file by file, leaving out the files whose path says laws, proof, test,
bench, example or demo. Each file is one unit: the emitter writes its Lisp, SBCL compiles
and loads it, and the unit is given one class:

    SBCL_CLEAN            compiled and loaded, no warning
    SBCL_STYLE_WARN       compiled and loaded, style warnings only
    SBCL_WARN             compiled and loaded, with warnings
    SBCL_ERROR            compile-file failed, or SBCL died
    SBCL_TIMEOUT          SBCL ran past 900 s
    EMIT_CL_REFUSED       the emitter does not take the core, and says why
    EMIT_CL_FAIL          the emitter failed some other way
    EMIT_CL_TIMEOUT       the emitter ran past 300 s on a file bend checks
    UPSTREAM_BEND_FAIL    bend itself rejects the file
    UPSTREAM_BEND_TIMEOUT bend's own check ran past 120 s

By default the sweep checks compilation, not values. With --run it also compares the
values of SBCL_CLEAN and SBCL_STYLE_WARN units against Bend, with --cases inputs
per comparable public function (default 5):

    RUN_EQUAL             all compared values agree
    RUN_NOTHING           no public function could be compared
    RUN_SPEC              a specification file (under a spec/ directory), not run
    RUN_DIFF              a difference or a failed lane
    RUN_TIMEOUT           the run passed --run-timeout (default 900 s)

<work-dir> keeps what was fetched (index.json, meta/, lib/ in the layout of BEND_LIB) and
the results (out/results.jsonl, one line a unit; out/<package>/<file>/ the Lisp). A unit
that has a line is not run again: delete out/ to start over. --refresh fetches the hub's
index again; the packages themselves are fetched once, as a hash names their content.
--run keeps its own run/results.jsonl (one line a unit) and run/<package>/<hash>/<file>.log
(the file's path percent-encoded, so a/b.bend is a%2Fb.bend.log). It runs from fresh copies beside the logs,
then removes the copies. Delete run/ to compare units again without re-emitting them.
Repeat --unit PACKAGE FILE for an exact replay against this index. Fresh results go under
<work-dir>/replay-*/. The exit status reflects the compile sweep in either mode.

BEND   the bend binary (default: $BEND if set; else $BEND_TOOLCHAINS/bend-<v>/bin/bend,
       <v> from the --emitter checkout's BEND_VERSION, when that file is executable;
       else bend on PATH)
SBCL   the sbcl binary (default: sbcl on PATH)
"""

import argparse
import collections
import concurrent.futures
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

HUB = "https://hub.bend-lang.com"
HERE = os.path.dirname(os.path.abspath(__file__))
SKIP = re.compile(r"laws|proof|test|bench|example|demo", re.IGNORECASE)
ORDER = [
    "SBCL_ERROR",
    "SBCL_WARN",
    "EMIT_CL_FAIL",
    "EMIT_CL_TIMEOUT",
    "SBCL_TIMEOUT",
    "EMIT_CL_REFUSED",
    "UPSTREAM_BEND_TIMEOUT",
    "UPSTREAM_BEND_FAIL",
    "SBCL_STYLE_WARN",
    "SBCL_CLEAN",
]

RUN_ORDER = ["RUN_EQUAL", "RUN_NOTHING", "RUN_SPEC", "RUN_DIFF", "RUN_TIMEOUT"]
RUN_FAILURES = {"RUN_DIFF", "RUN_TIMEOUT"}
RUN_COUNTS = (
    "functions",
    "compared",
    "skipped",
    "cases",
    "equal",
    "differ",
    "not_run",
    "limit",
    "not_a_character",
)
RUN_SUMMARY = re.compile(
    r"summary .+: (\d+) functions, (\d+) compared, (\d+) skipped(?: \(.*\))?; "
    r"(\d+) cases, (\d+) equal, (\d+) differ, (\d+) not run, (\d+) limit, (\d+) not a character"
)

# compile-file each argument, load it, and say how many warnings the compiling gave
LISP = r"""
(let ((w 0) (s 0) (first nil))
  (flet ((note (c) (unless first (setf first (remove #\Newline (princ-to-string c))))))
    (handler-bind ((style-warning (lambda (c) (incf s) (note c) (muffle-warning c)))
                   (warning (lambda (c) (incf w) (note c) (muffle-warning c))))
      (dolist (f (cdr sb-ext:*posix-argv*))
        (multiple-value-bind (fasl warned failed) (compile-file f)
          (declare (ignore warned))
          (when (or failed (null fasl)) (format t "~&SWEEP failed ~a~%" f) (sb-ext:exit :code 3 :abort t))
          (handler-bind ((warning #'muffle-warning)) (load fasl))))))
  (format t "~&SWEEP warn=~d style=~d first=~a~%" w s (if first (subseq first 0 (min 200 (length first))) "")))
"""


def read(path: str) -> str:
    with open(path) as f:
        return f.read()


def find_bend(root: str) -> str | None:
    """The bend binary: $BEND if set; else $BEND_TOOLCHAINS/bend-<root's BEND_VERSION>/bin/bend,
    when that file is executable; else bend on PATH."""
    if os.environ.get("BEND"):
        return os.environ["BEND"]
    toolchains = os.environ.get("BEND_TOOLCHAINS")
    if toolchains:
        version = read(os.path.join(root, "BEND_VERSION")).strip()
        pinned = os.path.join(toolchains, f"bend-{version}", "bin", "bend")
        if os.access(pinned, os.X_OK):
            return pinned
    return shutil.which("bend")


def get(url: str) -> bytes:
    err = ""
    for _ in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "curl/8"})
            return urllib.request.urlopen(req, timeout=60).read()
        except Exception as e:  # noqa: BLE001 - any failure is retried, then reported
            err = str(e)
            time.sleep(1)
    raise RuntimeError(f"{url}: {err}")


def fetch_all(pairs: list[tuple[str, str]], what: str) -> None:
    """Each (url, path) not on disk yet is fetched to its path."""
    todo = [(u, p) for u, p in pairs if not os.path.exists(p)]
    if not todo:
        return
    print(f"fetching {len(todo)} {what}", flush=True)

    def one(up: tuple[str, str]) -> None:
        url, path = up
        body = get(url)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path + ".part", "wb") as f:
            f.write(body)
        os.replace(path + ".part", path)

    with concurrent.futures.ThreadPoolExecutor(16) as ex:
        list(ex.map(one, todo))


def catalog(work: str, refresh: bool) -> tuple[dict, list[str]]:
    """The hub's packages by hash, and the hashes of the pure ones."""
    index = os.path.join(work, "index.json")
    if refresh or not os.path.exists(index):
        os.makedirs(work, exist_ok=True)
        with open(index, "wb") as f:
            f.write(get(HUB + "/index.json"))
    hashes = [e["hash"] for e in json.loads(read(index))]
    meta_at = lambda h: os.path.join(work, "meta", h + ".json")
    fetch_all(
        [(f"{HUB}/package/{h}.json", meta_at(h)) for h in hashes],
        "package descriptions",
    )
    meta = {h: json.loads(read(meta_at(h))) for h in hashes}

    version = lambda d: tuple(int(x) for x in d["version"].split("."))
    latest: dict[str, dict] = {}
    for d in meta.values():
        if d.get("name") and (
            d["name"] not in latest
            or (version(d), d["ts"])
            > (version(latest[d["name"]]), latest[d["name"]]["ts"])
        ):
            latest[d["name"]] = d
    pure = [
        d["hash"] for d in latest.values() if not d["native"] and not d["native_via"]
    ]

    print(f"{len(latest)} names, {len(pure)} pure at their latest version", flush=True)
    return meta, pure


def unit_files(package: dict) -> list[str]:
    if package["entry"]:
        return [package["entry"]]
    return sorted(
        f for f in package["files"] if f.endswith(".bend") and not SKIP.search(f)
    )


def fetch_packages(work: str, meta: dict, roots: list[str]) -> None:
    need: set[str] = set()
    todo = list(roots)
    while todo:
        h = todo.pop()
        if h not in need and h in meta:
            need.add(h)
            todo.extend(meta[h].get("deps", []))
    lib = os.path.join(work, "lib")
    fetch_all(
        [
            (f"{HUB}/{h}/{urllib.parse.quote(p)}", os.path.join(lib, h, p))
            for h in sorted(need)
            for p in meta[h]["files"]
        ],
        "package files",
    )
    # an import by name reads the hash from here
    os.makedirs(os.path.join(lib, "names"), exist_ok=True)
    for d in meta.values():
        if d.get("name"):
            with open(
                os.path.join(lib, "names", f"{d['name']}@{d['version']}"), "w"
            ) as f:
                f.write(d["hash"] + "\n")
    print(f"{len(need)} packages with what they import", flush=True)


def run_values(
    work: str,
    emitter: str,
    env: dict[str, str],
    cases: int,
    timeout: int,
    budget: int,
    jobs: int,
    eligible: list[dict],
) -> None:
    out = os.path.join(work, "run")
    os.makedirs(out, exist_ok=True)
    log = os.path.join(out, "results.jsonl")
    rows = (
        [json.loads(x) for x in read(log).splitlines()] if os.path.exists(log) else []
    )
    seen = {(r["hash"], r["file"]) for r in rows}
    todo = [r for r in eligible if (r["hash"], r["file"]) not in seen]
    print(f"\n{len(todo)} units to compare, {len(rows)} done before", flush=True)

    def one(unit: dict) -> dict:
        row = {k: unit[k] for k in ("name", "file", "version", "hash")}
        # A file under spec/ is written for the proof checker: it computes with unary Nat
        # (n div 2 by taking 2 away, on 64-bit values), and no lane ends on it.
        if "spec" in row["file"].split("/")[:-1]:
            row.update(dict.fromkeys(RUN_COUNTS, 0))
            row.update(cls="RUN_SPEC", why="specification file, not run", run_s=0.0)
            return row
        try:
            return compare(row)
        except Exception as exc:
            row.update(dict.fromkeys(RUN_COUNTS, 0))
            row.update(cls="RUN_DIFF", why=str(exc), run_s=row.get("run_s", 0.0))
            return row

    def compare(row: dict) -> dict:
        # Percent-encoding distinguishes path separators from literal underscores and %.
        filename = urllib.parse.quote(row["file"], safe="")
        copy = os.path.join(out, row["name"], row["hash"], filename)
        os.makedirs(os.path.dirname(copy), exist_ok=True)
        cmd = [
            "bun",
            os.path.join(emitter, "test", "conformance.ts"),
            os.path.join(copy, row["file"]),
            "--no-record",
            "--fn-timeout",
            "10",
            "--budget",
            str(budget),
            "--cases",
            str(cases),
        ]
        output = copy + ".log"
        os.mkdir(copy)
        try:
            shutil.copytree(
                os.path.join(env["BEND_LIB"], row["hash"]), copy, dirs_exist_ok=True
            )
            with open(output, "wb") as f:
                t = time.monotonic()
                with subprocess.Popen(
                    cmd,
                    env=env,
                    stdout=f,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                ) as p:
                    try:
                        code = p.wait(timeout=timeout)
                    except subprocess.TimeoutExpired:
                        try:
                            os.killpg(p.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        p.wait()
                        code = None
                row["run_s"] = round(time.monotonic() - t, 1)
        finally:
            shutil.rmtree(copy)

        with open(output, encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
        summary = next(
            (line for line in reversed(lines) if line.startswith("summary ")), ""
        )
        m = RUN_SUMMARY.fullmatch(summary)
        row.update(
            zip(RUN_COUNTS, map(int, m.groups()) if m else (0,) * len(RUN_COUNTS))
        )
        if code is None:
            cls = "RUN_TIMEOUT"
        elif code == 0:
            cls = "RUN_EQUAL"
        elif any(line.startswith("NOTHING COMPARED") for line in lines):
            cls = "RUN_NOTHING"
        else:
            cls = "RUN_DIFF"
        why = ""
        if cls in RUN_FAILURES:
            prefixes = ("DIFF", "LIMIT WHERE", "LISP ERROR")
            reason = next((line for line in lines if line.startswith(prefixes)), None)
            why = reason or next((line for line in reversed(lines) if line.strip()), "")
            if not why and cls == "RUN_TIMEOUT":
                why = "timeout"
        row.update(cls=cls, why=why[:300])
        return row

    with concurrent.futures.ThreadPoolExecutor(jobs) as ex, open(log, "a") as f:
        for future in concurrent.futures.as_completed(
            ex.submit(one, unit) for unit in todo
        ):
            row = future.result()
            rows.append(row)
            f.write(json.dumps(row) + "\n")
            f.flush()
            if row["cls"] in RUN_FAILURES:
                print(row["cls"], row["name"], row["file"], row["why"], flush=True)

    by_class = collections.Counter(r["cls"] for r in rows)
    print(f"\n{len(rows)} units compared by value")
    print(f"{'class':<24}{'units':>7}")
    for cls in RUN_ORDER:
        print(f"{cls:<24}{by_class[cls]:>7}")
    print(
        ", ".join(
            f"{sum(r[k] for r in rows)} {k.replace('_', ' ')}" for k in RUN_COUNTS
        )
    )
    for row in sorted(rows, key=lambda r: (r["name"], r["file"])):
        if row["cls"] in RUN_FAILURES:
            print(row["cls"], row["name"], row["file"], row["why"])


def main() -> int:
    ap = argparse.ArgumentParser(
        description="Emit BendHub's pure packages and compile them in SBCL."
    )
    ap.add_argument("work")
    ap.add_argument("--emitter", default=os.path.dirname(os.path.dirname(HERE)))
    ap.add_argument("--jobs", type=int, default=8)
    selection = ap.add_mutually_exclusive_group()
    selection.add_argument(
        "--only", default="", help="only the packages whose name has this text"
    )
    selection.add_argument(
        "--unit",
        nargs=2,
        action="append",
        metavar=("PACKAGE", "FILE"),
        help="replay an exact package name and unit path; repeat for multiple units",
    )
    ap.add_argument("--refresh", action="store_true")
    ap.add_argument(
        "--run", action="store_true", help="also compare values against Bend"
    )
    ap.add_argument(
        "--cases",
        type=int,
        default=5,
        help="inputs per comparable function (default: 5)",
    )
    ap.add_argument(
        "--run-timeout",
        type=int,
        default=900,
        help="seconds per comparison unit (default: 900)",
    )
    ap.add_argument(
        "--run-budget",
        type=int,
        default=300,
        help="seconds the tool may spend asking for a unit's answers (default: 300)",
    )
    a = ap.parse_args()
    work = os.path.abspath(a.work)
    emit = os.path.join(os.path.abspath(a.emitter), "src", "emit-cl.ts")
    if not os.path.exists(emit):
        print(f"no {emit}: --emitter is not a bend-emit-cl checkout", file=sys.stderr)
        return 2
    bend = find_bend(a.emitter) or "bend"
    sbcl = os.environ.get("SBCL", "sbcl")

    meta, pure = catalog(work, a.refresh)
    units = [
        (h, f) for h in pure if a.only in meta[h]["name"] for f in unit_files(meta[h])
    ]
    report = work
    roots = pure
    if a.unit:
        by_name_file = {(meta[h]["name"], f): (h, f) for h, f in units}
        requested = dict.fromkeys((name, file) for name, file in a.unit)
        missing = [
            f"{name} {file}"
            for name, file in requested
            if (name, file) not in by_name_file
        ]
        if missing:
            ap.error("not a sweep unit in this index: " + ", ".join(missing))
        units = [by_name_file[key] for key in requested]
        roots = list(dict.fromkeys(h for h, _ in units))
        print(f"exact replay: {len(units)} unit(s)", flush=True)
        for h, file in units:
            print(f"  {meta[h]['name']} {file} ({h})", flush=True)
        report = tempfile.mkdtemp(prefix="replay-", dir=work)
        print(f"replay results: {report}", flush=True)
    fetch_packages(work, meta, roots)
    lib = os.path.join(work, "lib")
    out = os.path.join(report, "out")
    os.makedirs(out, exist_ok=True)
    script = os.path.join(out, "sweep.lisp")
    with open(script, "w") as f:
        f.write(LISP)
    env = dict(os.environ, BEND_LIB=lib, BEND_NO_TELEMETRY="1")

    def run(
        cmd: list[str], secs: int, cwd: str | None = None
    ) -> tuple[int | None, str, str, float]:
        t = time.time()
        try:
            r = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=secs,
                env=env,
                cwd=cwd,
                check=False,
            )
            return r.returncode, r.stdout, r.stderr, time.time() - t
        except subprocess.TimeoutExpired:
            return None, "", "timeout", time.time() - t

    def last(text: str) -> str:
        """What the output says went wrong: bend's 'expected' line when it has one, else its last line."""
        lines = [x.strip() for x in text.strip().splitlines() if x.strip()]
        told = [x for x in lines if "expected" in x]
        return (told[0] if told else lines[-1] if lines else "")[:240]

    def one(u: tuple[str, str]) -> dict:
        h, file = u
        d = meta[h]
        entry = os.path.join(lib, h, file)
        to = os.path.join(out, d["name"], file[:-5].replace("/", "__"))
        os.makedirs(to, exist_ok=True)
        row: dict = {
            "name": d["name"],
            "file": file,
            "version": d["version"],
            "hash": h,
            "entry": bool(d["entry"]),
        }
        code, so, se, t = run(["bun", emit, entry, to], 300)
        row["emit_s"] = round(t, 1)
        if code != 0:
            refusal = re.search(r"^bend-emit-cl: (.*)", se or "", re.MULTILINE)
            if refusal:
                # "not well formed" is the emitter's own validator: a defect of the emitter, not a refusal
                formed = "not well formed" in refusal.group(1)
                row.update(
                    cls="EMIT_CL_FAIL" if formed else "EMIT_CL_REFUSED",
                    why=refusal.group(1)[:240],
                )
                return row
            c2, so2, se2, t2 = run([bend, entry, "--check-only"], 120)
            row["bend_s"] = round(t2, 1)
            if c2 is None:
                row.update(cls="UPSTREAM_BEND_TIMEOUT", why="timeout")
            elif c2 != 0:
                row.update(
                    cls="UPSTREAM_BEND_FAIL", why=last(se or so) or last(se2 or so2)
                )
            elif code is None:
                row.update(cls="EMIT_CL_TIMEOUT", why="timeout")
            else:
                row.update(cls="EMIT_CL_FAIL", why=last(se or so))
            return row
        files = sorted(f for f in os.listdir(to) if f.endswith(".lisp"))
        row["lisp_bytes"] = sum(os.path.getsize(os.path.join(to, f)) for f in files)
        row["defuns"] = sum(
            len(
                re.findall(
                    r"\n\((?:defun|(?:[^:\s()]+::?)?defbend)\s",
                    read(os.path.join(to, f)),
                )
            )
            for f in files
        )
        cmd = [
            sbcl,
            "--dynamic-space-size",
            "8GB",
            "--noinform",
            "--non-interactive",
            "--no-userinit",
            "--load",
            script,
        ]
        code, so, se, t = run(cmd + [os.path.join(to, f) for f in files], 900, cwd=to)
        row["sbcl_s"] = round(t, 1)
        m = re.search(r"SWEEP warn=(\d+) style=(\d+) first=(.*)", so or "")
        if code is None:
            row.update(cls="SBCL_TIMEOUT", why="timeout")
        elif code != 0 or not m:
            row.update(cls="SBCL_ERROR", why=last((so or "") + "\n" + (se or "")))
        elif int(m.group(1)):
            row.update(
                cls="SBCL_WARN",
                why=f"{m.group(1)} warnings, {m.group(2)} style: {m.group(3)}",
            )
        elif int(m.group(2)):
            row.update(cls="SBCL_STYLE_WARN", why=f"{m.group(2)} style: {m.group(3)}")
        else:
            row.update(cls="SBCL_CLEAN", why="")
        return row

    log = os.path.join(out, "results.jsonl")
    rows = (
        [json.loads(x) for x in read(log).splitlines()] if os.path.exists(log) else []
    )
    seen = {(r["hash"], r["file"]) for r in rows}
    todo = [u for u in units if u not in seen]
    print(f"{len(todo)} units to run, {len(rows)} done before", flush=True)
    with concurrent.futures.ThreadPoolExecutor(a.jobs) as ex, open(log, "a") as f:
        for row in ex.map(one, todo):
            rows.append(row)
            f.write(json.dumps(row) + "\n")
            f.flush()
            if row["cls"] != "SBCL_CLEAN":
                print(
                    row["cls"], row["name"], row["file"], row["why"][:160], flush=True
                )

    by_unit = collections.Counter(r["cls"] for r in rows)
    by_name: dict[str, set[str]] = collections.defaultdict(set)
    for r in rows:
        by_name[r["name"]].add(r["cls"])
    worst = {n: min(v, key=ORDER.index) for n, v in by_name.items()}
    by_pkg = collections.Counter(worst.values())
    print(
        f"\n{len(rows)} units of {len(by_name)} packages; a package counts as its worst unit"
    )
    print(f"{'class':<24}{'packages':>9}{'units':>7}")
    for c in reversed(ORDER):
        if by_unit[c] or by_pkg[c]:
            print(f"{c:<24}{by_pkg[c]:>9}{by_unit[c]:>7}")
    for c in ORDER[:-1]:
        names = sorted(n for n, x in worst.items() if x == c)
        if names:
            print(f"{c}: {' '.join(names)}")
    print(
        f"{sum(r.get('lisp_bytes', 0) for r in rows) / 1e6:.1f} MB of Lisp, {sum(r.get('defuns', 0) for r in rows)} defuns"
    )
    if a.run:
        selected = set(units)
        eligible = [
            r
            for r in rows
            if (r["hash"], r["file"]) in selected
            and r["cls"] in {"SBCL_CLEAN", "SBCL_STYLE_WARN"}
        ]
        run_values(
            report,
            os.path.abspath(a.emitter),
            env,
            a.cases,
            a.run_timeout,
            a.run_budget,
            a.jobs,
            eligible,
        )
    bad = {"SBCL_ERROR", "SBCL_WARN", "SBCL_TIMEOUT", "EMIT_CL_FAIL", "EMIT_CL_TIMEOUT"}
    return 1 if bad & set(by_unit) else 0


if __name__ == "__main__":
    sys.exit(main())
