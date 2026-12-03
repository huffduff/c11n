// Package inject inserts the overlay script into an HTML response body while
// streaming. It never buffers the whole body: it holds back only enough bytes
// to recognise a marker split across reads, and flushes everything else.
package inject

import (
	"bytes"
	"io"
)

// Script is the exact tag the Caddyfile replaced `</head>` with.
const Script = `<script src="/__c11n/overlay.js" defer></script>`

// tail is the number of bytes held back while looking for a marker:
// len("</head>")-1, which also covers a partial "<body" plus its follower.
const tail = len("</head>") - 1

var (
	headClose = []byte("</head>")
	bodyOpen  = []byte("<body")
)

// NewReader wraps src so that the first </head>, else the first <body tag
// start, else EOF gets Script inserted before it. The markers are matched
// case-insensitively.
func NewReader(src io.Reader) io.Reader {
	return &reader{src: src}
}

type reader struct {
	src      io.Reader
	buf      []byte // bytes read but not yet emitted or scanned
	out      []byte // transformed bytes waiting to be copied to the caller
	injected bool
	eof      bool
}

func (r *reader) Read(p []byte) (int, error) {
	for len(r.out) == 0 {
		if r.injected {
			if len(r.buf) > 0 {
				r.out, r.buf = r.buf, nil
				break
			}
			// Injected: pass every later byte straight through.
			return r.src.Read(p)
		}

		if r.eof {
			// Neither marker appeared: append at the end (an empty body gets
			// the script too).
			r.out = append(r.buf, Script...)
			r.buf = nil
			r.injected = true
			break
		}

		tmp := make([]byte, 32*1024)
		n, err := r.src.Read(tmp)
		if n > 0 {
			r.buf = append(r.buf, tmp[:n]...)
		}
		if err == io.EOF {
			r.eof = true
		} else if err != nil {
			return 0, err
		}

		if idx := findMarker(r.buf); idx >= 0 {
			next := make([]byte, 0, len(r.buf)+len(Script))
			next = append(next, r.buf[:idx]...)
			next = append(next, Script...)
			next = append(next, r.buf[idx:]...)
			r.out = next
			r.buf = nil
			r.injected = true
			break
		}

		if r.eof {
			continue // one more loop writes the tail plus the script
		}
		if len(r.buf) > tail {
			cut := len(r.buf) - tail
			r.out = append([]byte(nil), r.buf[:cut]...)
			r.buf = r.buf[cut:]
		}
	}

	n := copy(p, r.out)
	r.out = r.out[n:]
	return n, nil
}

// findMarker returns the offset of the first injection point, or -1 when the
// buffer does not (yet) contain one. A trailing partial marker is not a match:
// the caller keeps it in the tail.
func findMarker(b []byte) int {
	lower := bytes.ToLower(b)

	head := bytes.Index(lower, headClose)
	body := bodyTagStart(lower, b)

	switch {
	case head < 0:
		return body
	case body < 0:
		return head
	case body < head:
		return body
	default:
		return head
	}
}

// bodyTagStart finds "<body" followed by whitespace, '>' or '/'. A "<body"
// at the very end of the buffer has no follower yet and is not a match.
func bodyTagStart(lower, orig []byte) int {
	from := 0
	for {
		i := bytes.Index(lower[from:], bodyOpen)
		if i < 0 {
			return -1
		}
		i += from
		after := i + len(bodyOpen)
		if after < len(orig) {
			switch orig[after] {
			case ' ', '\t', '\n', '\r', '>', '/':
				return i
			}
		}
		from = i + len(bodyOpen)
		if from >= len(lower) {
			return -1
		}
	}
}
