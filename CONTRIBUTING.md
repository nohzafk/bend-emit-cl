# Contributing

bend-emit-cl compiles pure Bend 2 cores into standalone, zero-dependency, statically typed Common Lisp for SBCL. The IR, the pass pipeline and the conformance harness are described in [`docs/`](docs/): [`ir-and-pipeline.md`](docs/ir-and-pipeline.md), [`conformance.md`](docs/conformance.md), [`testing.md`](docs/testing.md). The code style, and the time each check may take, are in [`AGENTS.md`](AGENTS.md).

## Prerequisites

- **Bun** 1.4 or later (`bun.lock` is lockfile version 2, which Bun 1.3 and older cannot read). `bun install` puts the formatter, TypeScript and the type definitions in place.
- **SBCL 2.6.x**, the compiler the emitted code targets: on `PATH`, or named by `$SBCL`. An older SBCL is not supported.
- **Bend**, for the conformance checks: the native build of [bendlang/bend](https://github.com/bendlang/bend) at the version `BEND_VERSION` names (`2.0.40`).
- **uv**, for the Python tests of `tools/hub/hub-sweep.py`, which `bun test/unit.ts` runs under pytest.

After cloning, run `sh tools/fetch-bend.sh`: it downloads the three files of Bend's source that the emitter reads into `vendor/bend/` (gitignored), at the commit `BEND_SOURCE` pins and each checked against its sha256. Every check needs them.

## Where a check finds bend

`$BEND` if set, else `$BEND_TOOLCHAINS/bend-<BEND_VERSION>/bin/bend`, else `bend` on `PATH`. That order lives in [`tools/bend-binary.ts`](tools/bend-binary.ts) and [`tools/bend-binary.sh`](tools/bend-binary.sh). Without a bend, `./test.sh` skips the conformance part.

## Before a pull request

```sh
bun tools/check-style.ts   # the TypeScript style: biome.json, then the two rules biome does not hold
bun test/unit.ts           # the unit tests
./test.sh                  # style, type check, unit tests, and the fixtures against Bend
```

While a pass is being changed, the check of each edit is `tools/check-pass.sh <pass> [<fixture> ...]`: that pass's unit tests and the fixtures that reach it, against Bend, in 15 seconds. [`AGENTS.md`](AGENTS.md), "A check that is slow is a broken check", says what each check may take and which ones a change needs.

## Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push to `main` and every pull request: Bun and the dev dependencies, Bend's source, SBCL 2.6.x from its official binary release (cached), the Bend release `BEND_VERSION` names, uv, then the style check, the type check and the unit tests. `./test.sh` (the fixtures against Bend) is not run there: run it before asking for a review.

## Commit messages

`git log --oneline` shows the convention: `<scope>: <what is now true>`, lowercase, no full stop. The scope names the area the commit touches (`image`, `inline`, `conformance`, `codegen`, `docs`, `test`, `bench/<name>`, `style`, `layout`, `vendor/bend`), and the subject states the behaviour the commit leaves behind, not the work it took: `test: the read-type test has a file of its own, not the one an earlier test left`. When the why or the mechanism does not fit in the subject, a body of wrapped lines carries it, with `-` bullets for a change of several parts, and no `Co-Authored-By` trailer.
