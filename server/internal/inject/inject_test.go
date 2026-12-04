package inject

import (
	"errors"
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
		{
			// A marker in a comment must not inject inside the comment: the
			// overlay would be commented out and never load.
			name: "comment markers ignored",
			in:   "<!-- <body> </head> --><html><head></head><body>x</body></html>",
			want: "<!-- <body> </head> --><html><head>" + Script + "</head><body>x</body></html>",
		},
		{
			name: "unterminated comment swallows markers",
			in:   "<html><!-- </head>",
			want: "<html><!-- </head>-->" + Script,
		},
		{
			// </head> inside a JS string is not an end tag; injecting there
			// splits the script and breaks the page.
			name: "script raw text ignored",
			in:   `<html><head><script>var s="</head>"; var b="<body>"</script></head><body>x</body></html>`,
			want: `<html><head><script>var s="</head>"; var b="<body>"</script>` + Script + `</head><body>x</body></html>`,
		},
		{
			name: "script uppercase raw text ignored",
			in:   `<SCRIPT>x</head></SCRIPT><BODY>y</BODY>`,
			want: `<SCRIPT>x</head></SCRIPT>` + Script + `<BODY>y</BODY>`,
		},
		{
			name: "style raw text ignored",
			in:   `<style>a::after{content:"</head>"}</style><body>`,
			want: `<style>a::after{content:"</head>"}</style>` + Script + `<body>`,
		},
		{
			name: "textarea raw text ignored",
			in:   `<textarea></head></textarea><body>`,
			want: `<textarea></head></textarea>` + Script + `<body>`,
		},
		{
			name: "title raw text ignored",
			in:   `<title></head></title></head>`,
			want: `<title></head></title>` + Script + `</head>`,
		},
		{
			name: "quoted attribute ignored",
			in:   `<html><head><meta content="</head>"></head><body>x</body></html>`,
			want: `<html><head><meta content="</head>">` + Script + `</head><body>x</body></html>`,
		},
		{
			name: "single quoted attribute ignored",
			in:   `<div title='<body>'>x</div><body>`,
			want: `<div title='<body>'>x</div>` + Script + `<body>`,
		},
		{
			name: "doctype is not a body tag",
			in:   "<!doctype html><html><head></head>",
			want: "<!doctype html><html><head>" + Script + "</head>",
		},
		{
			name: "doctype then body fallback",
			in:   "<!DOCTYPE html><body class=x>",
			want: "<!DOCTYPE html>" + Script + "<body class=x>",
		},
		{
			name: "cdata-ish noise ignored",
			in:   "<![CDATA[</head>]]><head></head>",
			want: "<![CDATA[</head>]]><head>" + Script + "</head>",
		},
		{
			name: "uppercase body lookalike",
			in:   "<BODYFOO></head>",
			want: "<BODYFOO>" + Script + "</head>",
		},
		{
			name: "raw text end tag needs terminator",
			in:   "<script>x</scriptx></head></script><body>",
			want: "<script>x</scriptx></head></script>" + Script + "<body>",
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

// TestEOFClosesOpenConstruct: a body truncated mid-token must not swallow the
// injected tag. The state machine emits the minimal closer ('-->', a quote +
// '>', '>', or the raw-text end tag) before the script so the parser sees a
// real tag at the end.
func TestEOFClosesOpenConstruct(t *testing.T) {
	cases := []struct {
		name, in, want string
	}{
		{"unclosed head end tag", "<html><head></head", "<html><head></head>" + Script},
		{"unclosed comment", "<!-- x", "<!-- x-->" + Script},
		{"unclosed double quoted attribute", `<meta content="x`, `<meta content="x">` + Script},
		{"unclosed single quoted attribute", `<div title='x`, `<div title='x'>` + Script},
		{"unclosed tag", "<div class=x", "<div class=x>" + Script},
		{"unclosed bogus comment", "<?php echo 1", "<?php echo 1>" + Script},
		{"unclosed doctype", "<!doctype html", "<!doctype html>" + Script},
		{"unclosed script", "<script>var x=1", "<script>var x=1</script>" + Script},
		{"unclosed style", "<style>a{}", "<style>a{}</style>" + Script},
		{"unclosed textarea", "<textarea>x", "<textarea>x</textarea>" + Script},
		{"unclosed title", "<title>x", "<title>x</title>" + Script},
		{"unclosed raw text end tag", "<script>x</scr", "<script>x</scr</script>" + Script},
		{"unclosed raw text start tag", `<script src="x`, `<script src="x"></script>` + Script},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := run(t, strings.NewReader(tc.in)); got != tc.want {
				t.Errorf("got %q\nwant %q", got, tc.want)
			}
		})
	}
}

// TestReadErrorKeepsScannedBytes: a source that fails after a partial body must
// still deliver the bytes already transformed, with the error on a later call.
func TestReadErrorKeepsScannedBytes(t *testing.T) {
	boom := errors.New("boom")
	src := &errReader{data: []byte("<html><head></head><body>x"), err: boom}
	body, err := io.ReadAll(NewReader(src))
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want boom", err)
	}
	want := "<html><head>" + Script + "</head><body>x"
	if string(body) != want {
		t.Fatalf("body = %q\nwant %q", body, want)
	}
}

func TestReadErrorWithoutData(t *testing.T) {
	boom := errors.New("boom")
	if _, err := io.ReadAll(NewReader(&errReader{err: boom})); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want boom", err)
	}
}

// errReader yields data, then fails with err (not io.EOF).
type errReader struct {
	data []byte
	err  error
}

func (e *errReader) Read(p []byte) (int, error) {
	if len(e.data) > 0 {
		n := copy(p, e.data)
		e.data = e.data[n:]
		if len(e.data) == 0 {
			// Deliver the last chunk with the error, as readers commonly do.
			return n, e.err
		}
		return n, nil
	}
	return 0, e.err
}

// TestEverySplitPosition feeds each document in two writes at every possible
// byte boundary: a marker split across reads must still be found, and the
// output must be identical to the single-read result.
func TestEverySplitPosition(t *testing.T) {
	docs := []string{
		"<html><head></head",
		"<!-- x",
		`<meta content="x`,
		"<div class=x",
		"<script>var x=1",
		"<script>x</scr",
		"<html><head><title>x</title></head><body>hi</body></html>",
		"<HTML><HEAD></HEAD><BODY>x</BODY></HTML>",
		"<html><head><body>x</body></head></html>",
		"<body class=x>",
		"<!-- </head> --><html><head></head>",
		`<html><head><script>var s="</head>"</script></head><body>`,
		`<style>"</head>"</style><body>`,
		"<textarea></head></textarea></head>",
		`<meta content="<body>"><head></head>`,
		"<!doctype html><body>",
		"<![CDATA[</head>]]><head></head>",
		"<script>x</scriptx></head></script><body>",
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
