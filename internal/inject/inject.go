// Package inject inserts the overlay script into an HTML response body while
// streaming. It never buffers the whole body: a small bounded byte-level state
// machine tracks enough HTML to recognise a real injection point, and holds
// back only the bytes that could still turn out to be one.
//
// The marker scan used to be a plain substring search. That injected inside an
// HTML comment (the overlay, commented out, never loads), inside a <script>
// body (`var s = "</head>"` split the page's JS), and inside a quoted
// attribute. The state machine here understands just enough of the tokenizer
// to avoid those: data, tag + quoted attribute values, comments, and the
// raw-text elements (script, style, textarea, title).
package inject

import (
	"bytes"
	"io"
)

// Script is the exact tag the Caddyfile replaced `</head>` with.
const Script = `<script src="/__c11n/overlay.js" defer></script>`

// DevScript loads the overlay from the vite dev server (`serve --overlay-dev`),
// proxied under /__c11n/. Module scripts are deferred, so the overlay still
// runs in document order like Script's `defer`, which global-input relies on.
const DevScript = `<script type="module" src="/__c11n/@vite/client"></script>` +
	`<script type="module" src="/__c11n/src/main.ts"></script>`

// maxName bounds the tag-name bytes held while deciding whether a start tag is
// <body> or a raw-text element ("textarea" is the longest). Past it the tag
// cannot be a marker, so the held bytes are flushed.
const maxName = len("textarea")

var (
	headEnd = []byte("head")
	rawTags = [][]byte{[]byte("script"), []byte("style"), []byte("textarea"), []byte("title")}
)

// NewReader wraps src so that the first real </head> end tag, else the first
// real <body start tag, else EOF gets Script inserted before it. Markers inside
// comments, raw-text elements and quoted attribute values are ignored. Matches
// are case-insensitive.
func NewReader(src io.Reader) io.Reader {
	return NewReaderScript(src, Script)
}

// NewReaderScript is NewReader inserting script instead of Script.
func NewReaderScript(src io.Reader, script string) io.Reader {
	return &reader{src: src, script: script}
}

type state int

const (
	stData      state = iota
	stLt              // saw '<'
	stBang            // saw '<!' (doctype / comment / CDATA-ish)
	stDash1           // saw '<!-'
	stComment         // inside <!-- ... -->
	stBogus           // <!doctype ...> or <?...>: skip to '>'
	stStartName       // '<' + start-tag name
	stEndName         // '</' + end-tag name
	stTag             // inside a tag (attributes; quote tracked)
	stRaw             // inside a raw-text element
)

type reader struct {
	src    io.Reader
	script string

	out  []byte // transformed bytes waiting to be copied to the caller
	hold []byte // bytes that may still become a marker / end a construct
	// name is the current tag name, lowercased.
	name []byte
	// buf is the reusable read scratch; Read allocates it once per reader
	// instead of 32 KiB per call.
	buf []byte
	// pending is a non-EOF source error held back until the bytes already
	// scanned have been delivered.
	pending error

	st       state
	quote    byte   // active attribute quote inside stTag, 0 when none
	rawName  string // element name while in stRaw
	rawMatch int    // progress matching "</" + rawName inside stRaw
	// afterRaw is set once a raw-text start tag's name is known; the rest of
	// that tag is consumed in stTag first, then stRaw begins.
	afterRaw string

	injected bool
	eof      bool
}

func (r *reader) Read(p []byte) (int, error) {
	if r.buf == nil {
		r.buf = make([]byte, 32*1024)
	}
	for len(r.out) == 0 {
		if r.pending != nil {
			err := r.pending
			r.pending = nil
			return 0, err
		}
		if r.injected {
			// Past the injection point: pass every later byte straight
			// through, unchanged.
			return r.src.Read(p)
		}
		if r.eof {
			// No marker appeared: close whatever construct the body was
			// truncated inside, so the script is parsed as a tag, then
			// append it (an empty body gets the script too).
			r.closeAtEOF()
			r.flushHold()
			r.out = append(r.out, r.script...)
			r.injected = true
			break
		}

		n, err := r.src.Read(r.buf)
		if n > 0 {
			r.scan(r.buf[:n])
		}
		switch {
		case err == io.EOF:
			r.eof = true
		case err != nil:
			// Hold the error back: the bytes just scanned must reach the
			// caller first, or a truncated body would be dropped.
			if len(r.out) == 0 {
				return 0, err
			}
			r.pending = err
		}
	}

	n := copy(p, r.out)
	r.out = r.out[n:]
	return n, nil
}

func (r *reader) scan(data []byte) {
	for i := 0; i < len(data); i++ {
		if r.injected {
			r.out = append(r.out, data[i:]...)
			return
		}
		r.feed(data[i])
	}
}

func (r *reader) flushHold() {
	r.out = append(r.out, r.hold...)
	r.hold = nil
}

// closeAtEOF emits the minimal closer for whatever construct the body was
// truncated inside, so the injected <script> tag is parsed as a tag instead of
// being appended to an unterminated comment, attribute value, tag or raw-text
// element (which would leave the overlay unloaded).
func (r *reader) closeAtEOF() {
	switch r.st {
	case stData:
		return
	case stComment:
		// The hold is the tail of the comment body; close the comment.
		r.flushHold()
		r.out = append(r.out, '-', '-', '>')
	case stRaw:
		end := "</" + r.rawName
		r.flushHold()
		if r.rawMatch == len(end) {
			// "</name" is already pending: it only lacks its terminator.
			r.out = append(r.out, '>')
			return
		}
		r.out = append(r.out, end...)
		r.out = append(r.out, '>')
	case stTag:
		r.flushHold()
		if r.quote != 0 {
			// Close the open attribute value first.
			r.out = append(r.out, r.quote)
		}
		r.out = append(r.out, '>')
		if r.afterRaw != "" {
			// A raw-text start tag was cut short: close the element too, or
			// the script would still be inside its text.
			r.out = append(r.out, "</"...)
			r.out = append(r.out, r.afterRaw...)
			r.out = append(r.out, '>')
			r.afterRaw = ""
		}
	case stBogus:
		// <!doctype ...>, <?...>: only '>' is missing.
		r.out = append(r.out, '>')
	default:
		// stLt, stBang, stDash1, stStartName, stEndName: a tag name in
		// progress; '>' completes it.
		r.flushHold()
		r.out = append(r.out, '>')
	}
}

func (r *reader) inject() {
	r.out = append(r.out, r.script...)
	r.out = append(r.out, r.hold...)
	r.hold = nil
	r.injected = true
}

func (r *reader) feed(b byte) {
	switch r.st {
	case stData:
		if b == '<' {
			r.st = stLt
			r.hold = append(r.hold[:0], '<')
			return
		}
		r.out = append(r.out, b)

	case stLt:
		switch {
		case b == '/':
			r.st = stEndName
			r.name = r.name[:0]
			r.hold = append(r.hold, '/')
		case b == '!':
			r.st = stBang
			r.hold = append(r.hold, '!')
		case b == '?':
			// <?...> is a bogus comment: nothing inside is markup.
			r.flushHold()
			r.st = stBogus
			r.feed(b)
		case isLetter(b):
			r.st = stStartName
			r.name = append(r.name[:0], lower(b))
			r.hold = append(r.hold, b)
		default:
			r.flushHold()
			r.st = stData
			r.feed(b)
		}

	case stBang:
		switch {
		case b == '-':
			r.st = stDash1
			r.hold = append(r.hold, '-')
		case b == '>':
			r.hold = append(r.hold, b)
			r.flushHold()
			r.st = stData
		default:
			r.flushHold()
			r.st = stBogus
			r.feed(b)
		}

	case stDash1:
		if b == '-' {
			r.st = stComment
			r.hold = append(r.hold, '-')
			return
		}
		r.flushHold()
		r.st = stBogus
		r.feed(b)

	case stBogus:
		// <!doctype ...>, <![CDATA[ ... and friends: skip to the first '>'.
		r.out = append(r.out, b)
		if b == '>' {
			r.st = stData
		}

	case stComment:
		r.hold = append(r.hold, b)
		if len(r.hold) >= 3 && bytes.HasSuffix(r.hold, []byte("-->")) {
			r.out = append(r.out, r.hold...)
			r.hold = nil
			r.st = stData
			return
		}
		if len(r.hold) > 2 {
			r.out = append(r.out, r.hold[:len(r.hold)-2]...)
			r.hold = r.hold[len(r.hold)-2:]
		}

	case stStartName:
		if isTagNameEnd(b) {
			name := string(r.name)
			switch {
			case name == "body":
				r.hold = append(r.hold, b)
				r.inject()
			case isRawTag(name):
				r.flushHold()
				r.afterRaw = name
				r.st = stTag
				r.quote = 0
				r.feed(b)
			default:
				r.flushHold()
				r.st = stTag
				r.quote = 0
				r.feed(b)
			}
			return
		}
		r.name = append(r.name, lower(b))
		r.hold = append(r.hold, b)
		if len(r.name) > maxName {
			r.flushHold()
			r.st = stTag
			r.quote = 0
		}

	case stEndName:
		if isTagNameEnd(b) {
			if string(r.name) == string(headEnd) {
				r.hold = append(r.hold, b)
				r.inject()
				return
			}
			r.flushHold()
			r.st = stTag
			r.quote = 0
			r.feed(b)
			return
		}
		r.name = append(r.name, lower(b))
		r.hold = append(r.hold, b)
		if len(r.name) > len(headEnd) {
			r.flushHold()
			r.st = stTag
			r.quote = 0
		}

	case stTag:
		if r.quote != 0 {
			r.out = append(r.out, b)
			if b == r.quote {
				r.quote = 0
			}
			return
		}
		switch b {
		case '"', '\'':
			r.quote = b
			r.out = append(r.out, b)
		case '>':
			r.out = append(r.out, b)
			if r.afterRaw != "" {
				r.st = stRaw
				r.rawName = r.afterRaw
				r.rawMatch = 0
				r.afterRaw = ""
				return
			}
			r.st = stData
		default:
			r.out = append(r.out, b)
		}

	case stRaw:
		r.feedRaw(b)
	}
}

// feedRaw consumes one byte of a raw-text element's content, looking only for
// its own case-insensitive end tag "</name" followed by whitespace, '/' or '>'.
func (r *reader) feedRaw(b byte) {
	end := "</" + r.rawName
	if r.rawMatch == 0 {
		if b == '<' {
			r.rawMatch = 1
			r.hold = append(r.hold[:0], '<')
			return
		}
		r.out = append(r.out, b)
		return
	}
	if r.rawMatch < len(end) {
		if lower(b) == end[r.rawMatch] {
			r.hold = append(r.hold, b)
			r.rawMatch++
			return
		}
		r.out = append(r.out, r.hold...)
		r.hold = nil
		r.rawMatch = 0
		if b == '<' {
			r.rawMatch = 1
			r.hold = append(r.hold, '<')
			return
		}
		r.out = append(r.out, b)
		return
	}
	// Full "</name" matched: only a terminator makes it an end tag.
	if isTagNameEnd(b) {
		r.out = append(r.out, r.hold...)
		r.hold = nil
		r.rawMatch = 0
		r.st = stTag
		r.quote = 0
		r.feed(b)
		return
	}
	r.out = append(r.out, r.hold...)
	r.hold = nil
	r.rawMatch = 0
	if b == '<' {
		r.rawMatch = 1
		r.hold = append(r.hold[:0], '<')
		return
	}
	r.out = append(r.out, b)
}

// isTagNameEnd reports whether b terminates a tag name: whitespace, '/', '>' or
// another byte that cannot be part of the names we compare against.
func isTagNameEnd(b byte) bool {
	switch b {
	case ' ', '\t', '\n', '\r', '\f', '/', '>':
		return true
	}
	return false
}

func isLetter(b byte) bool {
	return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z'
}

func lower(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

func isRawTag(name string) bool {
	for _, tag := range rawTags {
		if name == string(tag) {
			return true
		}
	}
	return false
}
