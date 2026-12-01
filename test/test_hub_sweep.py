"""Exercise the Hub CLI against a local index, with emit and SBCL calls recorded."""

import importlib.util
import json
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest


SCRIPT = Path(__file__).resolve().parents[1] / "tools/hub/hub-sweep.py"
spec = importlib.util.spec_from_file_location("hub_sweep", SCRIPT)
sweep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sweep)


@pytest.fixture
def hub(tmp_path, monkeypatch):
    (tmp_path / "meta").mkdir()
    index = []
    for name in ("small", "small-extra"):
        files = ["a/core.bend", "b/core.bend", "a/test.bend"]
        h = "hash-" + name
        d = dict(
            name=name,
            hash=h,
            version="1.0.0.0",
            ts=0,
            files=files,
            entry=None,
            native=False,
            native_via=[],
            deps=[],
        )
        (tmp_path / "meta" / (h + ".json")).write_text(json.dumps(d))
        for file in files:
            p = tmp_path / "lib" / h / file
            p.parent.mkdir(parents=True, exist_ok=True)
            p.touch()
        index.append({"hash": h})
    (tmp_path / "index.json").write_text(json.dumps(index))
    emitted = []

    def compile(cmd, **kwargs):
        if cmd[0] == "bun":
            emitted.append(Path(cmd[2]).relative_to(tmp_path / "lib").as_posix())
        return SimpleNamespace(
            returncode=0, stdout="SWEEP warn=0 style=0 first=", stderr=""
        )

    monkeypatch.setattr(sweep.subprocess, "run", compile)
    monkeypatch.setattr(
        sweep, "get", lambda url: pytest.fail(f"unexpected fetch: {url}")
    )

    def cli(*args):
        monkeypatch.setattr(
            sys, "argv", [str(SCRIPT), str(tmp_path), "--jobs", "1", *args]
        )
        return sweep.main()

    return cli, emitted


def test_replay_is_exact_and_fresh(hub, tmp_path, monkeypatch, capsys):
    cli, emitted = hub
    assert cli("--only", "small") == 0
    assert len(emitted) == 4  # substring sweep still includes small-extra
    original = (tmp_path / "out/results.jsonl").read_bytes()
    compared = []

    def compare(work, emitter, env, cases, timeout, budget, jobs, eligible):
        assert Path(work).parent == tmp_path
        compared.extend((r["name"], r["file"]) for r in eligible)

    monkeypatch.setattr(sweep, "run_values", compare)
    args = [
        "--run",
        "--unit",
        "small",
        "a/core.bend",
        "--unit",
        "small-extra",
        "b/core.bend",
        "--unit",
        "small",
        "a/core.bend",
    ]
    emitted.clear()
    for _ in range(2):
        assert cli(*args) == 0
    assert emitted == ["hash-small/a/core.bend", "hash-small-extra/b/core.bend"] * 2
    assert compared == [("small", "a/core.bend"), ("small-extra", "b/core.bend")] * 2
    assert (tmp_path / "out/results.jsonl").read_bytes() == original
    assert len(list(tmp_path.glob("replay-*/out/results.jsonl"))) == 2
    output = capsys.readouterr().out
    assert (
        output.index("exact replay: 2 unit")
        < output.index("  small a/core.bend (hash-small)")
        < output.index("2 units to run")
    )
    emitted.clear()
    assert cli() == 0
    assert not emitted  # ordinary sweep still resumes


@pytest.mark.parametrize(
    "other",
    [("small", "missing.bend"), ("sm", "a/core.bend"), ("small", "a/test.bend")],
)
def test_bad_unit_rejects_entire_selection(hub, tmp_path, other, capsys):
    cli, emitted = hub
    with pytest.raises(SystemExit) as error:
        cli("--unit", "small", "a/core.bend", "--unit", *other)
    assert error.value.code == 2
    assert " ".join(other) in capsys.readouterr().err
    assert not emitted and not list(tmp_path.glob("replay-*"))


def test_substring_and_exact_are_exclusive(hub):
    cli, emitted = hub
    with pytest.raises(SystemExit) as error:
        cli("--unit", "small", "a/core.bend", "--only", "small")
    assert error.value.code == 2 and not emitted
