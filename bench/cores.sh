# Sourced by the benchmark scripts: how many cores each lane's processes used.
#   cores_open FILE     start a record
#   timed LANE CMD...   run CMD; its wall and CPU seconds (user + system) go to the record
#   cores_report        a line per lane: CPU seconds over wall seconds of its busiest process
# A process that keeps to one core has no more CPU seconds than wall seconds. Bend's native programs
# run a parallel call (`a b = f(x) g(y)`) on several cores, bun and SBCL have helper threads, and
# the emitted Lisp runs every call in order on one, so a lane over one core is not timed like the
# others: the report says so.
cores_open() { CORES=$1; : > "$CORES"; }
timed() {
  local lane=$1 t rc=0; shift
  t=$(mktemp)
  /usr/bin/time -p -o "$t" "$@" || rc=$?
  awk -v l="$lane" '/^real/{r=$2} /^user/{u=$2} /^sys/{s=$2} END{printf "%s\t%s\t%s\n", l, r, u + s}' "$t" >> "$CORES"
  rm -f "$t"
  return $rc
}
cores_report() {
  awk -F'\t' '
    { if (!($1 in n)) order[++m] = $1
      n[$1]++; wall[$1] += $2; cpu[$1] += $3
      x = ($2 > 0) ? $3 / $2 : 0
      if (x > top[$1]) top[$1] = x
      if ($3 > $2 * 1.1 + 0.05) over[$1]++ }
    END {
      print "cores: CPU seconds / wall seconds of each lane'"'"'s processes"
      for (j = 1; j <= m; j++) { l = order[j]
        printf "  %-9s %3d processes, wall %8.2f s, CPU %8.2f s, at most %.2f: %s\n", l, n[l], wall[l], cpu[l], top[l],
          (over[l] ? "MORE THAN ONE CORE in " over[l] " of them" : "one core") } }' "$CORES"
}
