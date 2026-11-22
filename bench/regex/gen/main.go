// Command gen writes random regex cases and Go's answers to them.
//
//	gen [-seed S] [-short N] [-medium N] [-long N] DIR
//
// It writes DIR/cases.tsv (pattern TAB text) and DIR/want.tsv (find on a
// String, find on Bytes, is_match on a String, is_match on Bytes), one line per
// case. A find answer is N for no match, E for a pattern Go rejects, or one
// "start:end," per group ("-," for a group that took no part); String spans
// count code points, Bytes spans count UTF-8 bytes.
//
// Three kinds of case share one pattern grammar and differ in their texts:
// short (0-8 chars), medium (0-399 chars, half of them mostly filler that
// cannot match) and long (3000-70000 chars, mostly filler, a fifth of them
// with a pattern whose DFA has 2^k states over a text of a and b). Each kind
// draws from its own generator, seeded from S, so changing one kind's count
// leaves the others' cases as they were.
package main

import (
	"flag"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// The letters that case folding treats specially are in every list: k, K and
// the Kelvin sign U+212A; s, S and long s U+017F; σ, ς and Σ; ß and ẞ, which
// simple folding does not relate to ss; dotted and dotless i; the titlecase
// digraph Ǆ ǅ ǆ.
var chars = []string{"a", "A", "b", "B", "k", "K", "s", "S", "x", "_", "1", " ", "-",
	"\u017F", "\u212A", "\u03C3", "\u03A3", "\u03C2", "\u00E9", "\u00C9", "\u00DF", "\u1E9E", "\u0130", "\u0131", "\u01C5", "\u01C4", "\u01C6"}
var escs = []string{"\\w", "\\W", "\\d", "\\D", "\\s", "\\S", "\\p{Lu}", "\\P{Lu}", "\\p{Ll}", "\\P{Ll}", "\\pL", "\\PL", "\\p{Lt}", "\\b", "\\B", "."}
var lits = []string{"a", "A", "b", "k", "K", "s", "S", "x", "_", "1", "\u017F", "\u212A", "\u03C3", "\u03A3", "\u00E9", "\u00DF", "\u1E9E", "\u0130", "\u0131", "\u01C5"}
var ranges = []string{"a-z", "A-Z", "k-s", "K-S", "a-c", "\u00C0-\u00FF", "\u0370-\u03FF", "\u2100-\u2200", "\u017F", "_"}
var anchors = []string{"^", "$", "\\A", "\\z"}
var filler = []string{" ", "-", "1", ".", "\u4E2D", "\u00E9", "!", "x"}
var longLens = []int{3000, 5000, 20000, 70000}

func pick(r *rand.Rand, xs []string) string { return xs[r.Intn(len(xs))] }

// gen draws one kind's patterns from r. Anchors come from a second generator,
// ra, so that adding them did not change the rest of the pattern stream.
type gen struct{ r, ra *rand.Rand }

func (g gen) class() string {
	r := g.r
	var b strings.Builder
	b.WriteString("[")
	if r.Intn(3) == 0 {
		b.WriteString("^")
	}
	n := 1 + r.Intn(3)
	for i := 0; i < n; i++ {
		switch r.Intn(3) {
		case 0:
			b.WriteString(pick(r, ranges))
		case 1:
			b.WriteString(pick(r, lits))
		default:
			e := pick(r, escs)
			if e == "\\b" || e == "\\B" || e == "." {
				e = "\\w"
			}
			b.WriteString(e)
		}
	}
	b.WriteString("]")
	return b.String()
}

func (g gen) atom(d int) string {
	r := g.r
	switch k := r.Intn(10); {
	case k < 4:
		return pick(r, lits)
	case k < 6:
		return g.class()
	case k < 8:
		return pick(r, escs)
	default:
		if d > 2 {
			return pick(r, lits)
		}
		open := "("
		if r.Intn(2) == 0 {
			open = "(?:"
		}
		return open + g.expr(d+1) + ")"
	}
}

func (g gen) piece(d int) string {
	a := g.atom(d)
	if a == "\\b" || a == "\\B" {
		return a
	}
	switch g.r.Intn(8) {
	case 0:
		a += "*"
	case 1:
		a += "+"
	case 2:
		a += "?"
	case 3:
		a += "{1,2}"
	}
	// An assertion is never repeated, as \b and \B are not.
	if g.ra.Intn(16) == 0 {
		return pick(g.ra, anchors)
	}
	return a
}

func (g gen) expr(d int) string {
	r := g.r
	var alts []string
	for i, n := 0, 1+r.Intn(2); i < n; i++ {
		var s strings.Builder
		for j, m := 0, 1+r.Intn(3); j < m; j++ {
			s.WriteString(g.piece(d))
		}
		alts = append(alts, s.String())
	}
	return strings.Join(alts, "|")
}

func (g gen) pattern() string {
	p := g.expr(0)
	if g.r.Intn(5) != 0 {
		p = "(?i)" + p
	}
	return p
}

func shortText(r *rand.Rand) string {
	var b strings.Builder
	for i, n := 0, r.Intn(9); i < n; i++ {
		b.WriteString(pick(r, chars))
	}
	return b.String()
}

// fillText writes n chars; when sparse, all but one in every `every` on
// average are filler.
func fillText(r *rand.Rand, n, every int, sparse bool) string {
	var b strings.Builder
	for i := 0; i < n; i++ {
		if sparse && r.Intn(every) != 0 {
			b.WriteString(pick(r, filler))
		} else {
			b.WriteString(pick(r, chars))
		}
	}
	return b.String()
}

func mediumText(r *rand.Rand) string {
	sparse := r.Intn(2) == 0
	return fillText(r, r.Intn(400), 20, sparse)
}

func longText(r *rand.Rand) string {
	sparse := r.Intn(2) == 0
	return fillText(r, longLens[r.Intn(len(longLens))], 200, sparse)
}

// blowup replaces a long case, a fifth of the time, with [ab]*a[ab]{k}, whose
// DFA needs 2^k states, over a text of a, b, space and 中 with a rare x.
func blowup(r *rand.Rand, p, t string) (string, string) {
	if r.Intn(5) != 0 {
		return p, t
	}
	k := []int{3, 6, 9, 11}[r.Intn(4)]
	p = "[ab]*a[ab]{" + strconv.Itoa(k) + "}" + []string{"x", "", "\\b", "c|zz"}[r.Intn(4)]
	var b strings.Builder
	for j, m := 0, longLens[r.Intn(len(longLens))]; j < m; j++ {
		b.WriteString([]string{"a", "b", "a", "b", "a", "b", " ", "中"}[r.Intn(8)])
		if r.Intn(5000) == 0 {
			b.WriteString("x")
		}
	}
	return p, b.String()
}

func show(ix []int, s string, bytes bool) string {
	if ix == nil {
		return "N"
	}
	var b strings.Builder
	for k := 0; k < len(ix); k += 2 {
		if ix[k] < 0 {
			b.WriteString("-,")
			continue
		}
		x, y := ix[k], ix[k+1]
		if !bytes {
			x, y = utf8.RuneCountInString(s[:x]), utf8.RuneCountInString(s[:y])
		}
		fmt.Fprintf(&b, "%d:%d,", x, y)
	}
	return b.String()
}

func tf(b bool) string {
	if b {
		return "T"
	}
	return "F"
}

func answer(p, t string) string {
	re, err := regexp.Compile(p)
	if err != nil {
		return "E\tE\tE\tE"
	}
	ix := re.FindStringSubmatchIndex(t)
	hit := tf(re.MatchString(t))
	return show(ix, t, false) + "\t" + show(ix, t, true) + "\t" + hit + "\t" + hit
}

func main() {
	seed := flag.Int64("seed", 1, "seed of the three generators")
	nShort := flag.Int("short", 20000, "cases with texts of 0-8 chars")
	nMedium := flag.Int("medium", 20000, "cases with texts of 0-399 chars")
	nLong := flag.Int("long", 3000, "cases with texts of 3000-70000 chars")
	flag.Parse()
	if flag.NArg() != 1 {
		fmt.Fprintln(os.Stderr, "usage: gen [-seed S] [-short N] [-medium N] [-long N] DIR")
		os.Exit(2)
	}
	dir := flag.Arg(0)
	cases, err := os.Create(filepath.Join(dir, "cases.tsv"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	want, err := os.Create(filepath.Join(dir, "want.tsv"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	kinds := []struct {
		n    int
		text func(*rand.Rand) string
		long bool
	}{{*nShort, shortText, false}, {*nMedium, mediumText, false}, {*nLong, longText, true}}
	for k, kind := range kinds {
		g := gen{rand.New(rand.NewSource(*seed + int64(k))), rand.New(rand.NewSource(*seed + int64(k) + 1000))}
		for i := 0; i < kind.n; i++ {
			p := g.pattern()
			t := kind.text(g.r)
			if kind.long {
				p, t = blowup(g.r, p, t)
			}
			fmt.Fprintf(cases, "%s\t%s\n", p, t)
			fmt.Fprintln(want, answer(p, t))
		}
	}
	if err := cases.Close(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := want.Close(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
