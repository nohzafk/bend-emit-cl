// Command benchtext writes the texts the bench mode times, from a seed.
//
//	benchtext [-seed S] DIR
//
// DIR/text.txt  1 000 000 code points of JSON-like log lines: keys, quoted
//
//	strings, numbers, ids, uppercase and digit runs, non-ASCII
//	words. The rows' literals occur in near misses (fold_unit,
//	foo7bars, "tool_use_id":"toolu_01..., ABC12345abc, e-mail
//	addresses that do not end in .zz) and never complete, except
//	one \p{Lu}{4}\d{4} hit about two thirds of the way in.
//	No q or z occurs, so zqxjv, zq9q and qqq7 never start.
//
// DIR/sparse.txt  1 MiB of x
// DIR/a100k.txt   100 000 a
// DIR/a26.txt     26 a then !
package main

import (
	"flag"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const size = 1000000

// No q, no z: the no-match rows cannot start inside an id.
const lower = "abcdefghijklmnoprstuvwxy"
const upper = "ABCDEFGHIJKLMNOPRSTUVWXY"
const digits = "0123456789"

var words = []string{
	"the", "a", "file", "read", "write", "test", "build", "run", "error", "value", "match",
	"string", "bytes", "pattern", "case", "fold", "fold_unit", "fold_units", "regex", "skip",
	"literal", "filter", "foo", "foobar", "foo12bat", "foo7bars", "food", "bar", "lane",
	"native", "emit", "lisp", "check", "pass", "fail", "commit", "branch", "toolu", "tool_use",
	"café", "naïve", "Straße", "über", "señal", "Ελληνικά", "ΑΒΓ", "журнал", "ЖУРНАЛ",
	"日本語", "中文", "HTTP", "HTTP200", "UTF8", "JSON", "ABC1234", "ABCD123", "ID12345abc",
	"XYW98765ab", "dev@example.com", "a.b@host.org", "ÉTÉ", "ÅSE", "2025-11-17T00:48:12Z",
}

func pick(r *rand.Rand, xs []string) string { return xs[r.Intn(len(xs))] }

func id(r *rand.Rand, alpha string, n int) string {
	b := make([]byte, n)
	for i := range b {
		b[i] = alpha[r.Intn(len(alpha))]
	}
	return string(b)
}

func sentence(r *rand.Rand) string {
	n := 3 + r.Intn(25)
	ws := make([]string, n)
	for i := range ws {
		ws[i] = pick(r, words)
	}
	return strings.Join(ws, " ")
}

func line(r *rand.Rand) string {
	switch r.Intn(4) {
	case 0:
		return fmt.Sprintf(`{"type":"assistant","id":"msg_%s","model":"m-%d","text":"%s","tokens":%d,"cost":%d.%04d}`,
			id(r, lower+digits, 20), r.Intn(9), sentence(r), r.Intn(100000), r.Intn(10), r.Intn(10000))
	case 1:
		return fmt.Sprintf(`{"type":"tool_use","id":"toolu_01%s","name":"%s","input":{"path":"/src/%s/%s.go","line":%d}}`,
			id(r, lower+upper, 22), pick(r, words), pick(r, words), pick(r, words), r.Intn(5000))
	case 2:
		// toolu_01 then a letter, or toolu_ and three digits then a letter
		// other than x: "tool_use_id":"toolu_[0-9]{3}x finds its literal and fails.
		tid := "01" + id(r, lower+upper, 22)
		if r.Intn(3) == 0 {
			tid = id(r, digits, 3) + id(r, "abcdefghijkmnoprstuvwy", 21)
		}
		return fmt.Sprintf(`{"type":"tool_result","tool_use_id":"toolu_%s","content":"%s","is_error":%v}`,
			tid, sentence(r), r.Intn(5) == 0)
	default:
		return fmt.Sprintf(`{"type":"user","uuid":"%s-%s","cwd":"/home/%s","text":"%s"}`,
			id(r, lower+digits, 8), id(r, lower+digits, 12), pick(r, words), sentence(r))
	}
}

func main() {
	seed := flag.Int64("seed", 1, "seed of the text")
	flag.Parse()
	if flag.NArg() != 1 {
		fmt.Fprintln(os.Stderr, "usage: benchtext [-seed S] DIR")
		os.Exit(2)
	}
	dir := flag.Arg(0)
	r := rand.New(rand.NewSource(*seed))
	var b strings.Builder
	n, planted := 0, false
	for n < size {
		l := line(r)
		if !planted && n > size*2/3 {
			l = strings.Replace(l, `"text":"`, `"text":"ÆØÅÉ2025 `, 1)
			planted = strings.Contains(l, "ÆØÅÉ2025")
		}
		l += "\n"
		b.WriteString(l)
		n += utf8.RuneCountInString(l)
	}
	text := []rune(b.String())[:size]
	files := map[string]string{
		"text.txt":   string(text),
		"sparse.txt": strings.Repeat("x", 1<<20),
		"a100k.txt":  strings.Repeat("a", 100000),
		"a26.txt":    strings.Repeat("a", 26) + "!",
	}
	for name, s := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(s), 0o644); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
}
