// Package overlay embeds the built overlay bundle (dist/, produced by
// `npm run build -w packages/overlay`) into the c11n binary. The binary serves
// it at /__c11n/.
//
// dist/ is a build artifact and is not in git: build the overlay before
// compiling the binary, or the compile fails with "pattern all:dist: no
// matching files found".
package overlay

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var dist embed.FS

// FS is the bundle, rooted at dist/ (so overlay.js is at "overlay.js").
var FS fs.FS = mustSub(dist, "dist")

func mustSub(fsys fs.FS, dir string) fs.FS {
	sub, err := fs.Sub(fsys, dir)
	if err != nil {
		panic(err)
	}
	return sub
}
