// Package signin embeds the static sign-in page into the c11n binary. The
// binary serves it, publicly, at /__c11n/auth/.
package signin

import "embed"

// FS holds exactly the files the page needs, at its root. List new public
// files here explicitly: anything else in this directory (README.md, this
// file) is deliberately not served.
//
//go:embed index.html signin.css
var FS embed.FS
