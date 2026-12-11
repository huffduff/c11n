package hooks

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// maxNameRunes caps a display name: it is what every comment, reply and avatar
// shows, so a ceiling keeps one account from impersonating with a 4 KB name.
// users.name has the same Max (internal/migrations).
const maxNameRunes = 80

// normalizeName trims a display name and folds runs of whitespace (a newline
// or tab in a name would break every line it is shown on).
func normalizeName(name string) string {
	return strings.Join(strings.Fields(name), " ")
}

// validName reports a problem with an already-normalized name, or "".
func validName(name string) string {
	switch {
	case name == "":
		return "name is required"
	case utf8.RuneCountInString(name) > maxNameRunes:
		return "name must be at most 80 characters"
	}
	return ""
}

// nameFromEmail is a readable default for someone who has not chosen a name:
// the local part, without a `+tag`, split on . _ - and title-cased.
// `jane.doe+review@x` becomes "Jane Doe". A local part with no letters at all
// (`1234@x`) is kept as it is rather than producing nothing.
func nameFromEmail(email string) string {
	local, _, _ := strings.Cut(email, "@")
	local, _, _ = strings.Cut(local, "+")
	words := strings.FieldsFunc(local, func(r rune) bool { return r == '.' || r == '_' || r == '-' })
	for i, w := range words {
		first, size := utf8.DecodeRuneInString(w)
		words[i] = string(unicode.ToUpper(first)) + w[size:]
	}
	name := normalizeName(strings.Join(words, " "))
	if name == "" {
		name = normalizeName(local)
	}
	if name == "" {
		name = "Reviewer"
	}
	return truncateRunes(name, maxNameRunes)
}

func truncateRunes(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return strings.TrimSpace(string([]rune(s)[:n]))
}
