package inject

import (
	"io"
	"strings"
	"testing"
)

// chunkReader yields one chunk per Read, so a test controls exactly where a
// marker may be split.
type chunkReader struct {
	chunks [][]byte
}

func (c *chunkReader) Read(p []byte) (int, error) {
	if len(c.chunks) == 0 {
		return 0, io.EOF
	}
	n := copy(p, c.chunks[0])
	if n < len(c.chunks[0]) {
		c.chunks[0] = c.chunks[0][n:]
		return n, nil
	}
	c.chunks = c.chunks[1:]
	return n, nil
}

func run(t *testing.T, src io.Reader) string {
	t.Helper()
	got, err := io.ReadAll(NewReader(src))
	if err != nil {
		t.Fatal(err)
	}
	return string(got)
}

func chunked(parts ...string) io.Reader {
	c := &chunkReader{}
	for _, p := range parts {
		c.chunks = append(c.chunks, []byte(p))
	}
	return c
}

func TestMarkerPositions(t *testing.T) {
	cases := []struct {
		name, in, want string
	}{
		{
			name: "before head close",
			in:   "<html><head><title>x</title></head><body>hi</body></html>",
			want: "<html><head><title>x</title>" + Script + "</head><body>hi</body></html>",
		},
		{
			name: "uppercase head close",
			in:   "<HTML><HEAD></HEAD><BODY>x</BODY></HTML>",
			want: "<HTML><HEAD>" + Script + "</HEAD><BODY>x</BODY></HTML>",
		},
		{
			name: "mixed case head close",
			in:   "<head></HeAd>",
			want: "<head>" + Script + "</HeAd>",
		},
		{
			name: "body before head close",
			in:   "<html><head><body>x</body></head></html>",
			want: "<html><head>" + Script + "<body>x</body></head></html>",
		},
		{
			name: "body with newline",
			in:   "<body\nclass=x>",
			want: Script + "<body\nclass=x>",
		},
		{
			name: "body with slash",
			in:   "<body/>",
			want: Script + "<body/>",
		},
		{
			name: "head close wins when first",
			in:   "</head><body>",
			want: Script + "</head><body>",
		},
		{
			name: "no markers appends",
			in:   "just text",
			want: "just text" + Script,
		},
		{
			name: "no head end but body",
			in:   "<html><body>x</body></html>",
			want: "<html>" + Script + "<body>x</body></html>",
		},
		{
			name: "empty body",
			in:   "",
			want: Script,
		},
		{
			name: "lookalike not a body tag",
			in:   "<bodyguard></head>",
			want: "<bodyguard>" + Script + "</head>",
		},
		{
			name: "only one injection",
			in:   "</head></head>",
			want: Script + "</head></head>",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := run(t, strings.NewReader(tc.in)); got != tc.want {
				t.Errorf("got %q\nwant %q", got, tc.want)
			}
		})
	}
}

// TestEverySplitPosition feeds each document in two writes at every possible
// byte boundary: a marker split across reads must still be found, and the
// output must be identical to the single-read result.
func TestEverySplitPosition(t *testing.T) {
	docs := []string{
		"<html><head><title>x</title></head><body>hi</body></html>",
		"<HTML><HEAD></HEAD><BODY>x</BODY></HTML>",
		"<html><head><body>x</body></head></html>",
		"<body class=x>",
		"no markers at all",
		"",
		"</head>",
	}
	for _, doc := range docs {
		want := run(t, strings.NewReader(doc))
		for i := 0; i <= len(doc); i++ {
			got := run(t, chunked(doc[:i], doc[i:]))
			if got != want {
				t.Fatalf("doc %q split at %d: got %q, want %q", doc, i, got, want)
			}
		}
	}
}

// TestThreeWaySplits puts both read boundaries around the marker for the body
// fallback, where "<body" (5 bytes) plus its follower must survive two cuts.
func TestThreeWaySplits(t *testing.T) {
	doc := "<html><body class=x>hi</body></html>"
	want := run(t, strings.NewReader(doc))
	for i := 0; i <= len(doc); i++ {
		for j := i; j <= len(doc); j++ {
			got := run(t, chunked(doc[:i], doc[i:j], doc[j:]))
			if got != want {
				t.Fatalf("split %d,%d: got %q, want %q", i, j, got, want)
			}
		}
	}
}

func TestOneByteChunks(t *testing.T) {
	doc := "<html><head></head><body>hello</body></html>"
	parts := make([]string, 0, len(doc))
	for i := range doc {
		parts = append(parts, doc[i:i+1])
	}
	if got, want := run(t, chunked(parts...)), strings.Replace(doc, "</head>", Script+"</head>", 1); got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}

func TestLargeBodyPassesThrough(t *testing.T) {
	body := strings.Repeat("a", 100_000)
	doc := "<html><head></head><body>" + body + "</body></html>"
	got := run(t, &chunkReader{chunks: [][]byte{[]byte(doc)}})
	if !strings.Contains(got, Script+"</head>") || !strings.HasSuffix(got, body+"</body></html>") {
		t.Fatal("large document was not injected intact")
	}
}

func TestShortReadsDoNotLoop(t *testing.T) {
	// A reader that returns one byte per call and nil errors exercises the
	// scanning path without ever hitting EOF in the same call.
	src := &chunkReader{}
	for _, b := range []byte("<head></head>") {
		src.chunks = append(src.chunks, []byte{b})
	}
	if got := run(t, src); got != "<head>"+Script+"</head>" {
		t.Fatalf("got %q", got)
	}
}
