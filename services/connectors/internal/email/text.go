package email

import (
	"errors"
	"io"
	"strings"
	"unicode"
	"unicode/utf8"
)

// MaxInlineText bounds a file sent as the body of a mail: an alert or a short report,
// not an EDI interchange, which goes as an attachment.
const MaxInlineText = 256 << 10

// ErrNotText means a file cannot be the text body of a mail: larger than MaxInlineText,
// not UTF-8, or with control characters other than tab, line feed, carriage return and
// form feed.
var ErrNotText = errors.New("the file is not UTF-8 text of at most 256 KiB")

// InlineText reads a file that is to become the body of a mail, and checks it is text.
// A leading byte order mark is dropped.
func InlineText(r io.Reader) (string, error) {
	b, err := io.ReadAll(io.LimitReader(r, MaxInlineText+1))
	if err != nil {
		return "", err
	}
	if len(b) > MaxInlineText || !utf8.Valid(b) {
		return "", ErrNotText
	}
	text := strings.TrimPrefix(string(b), "\xef\xbb\xbf")
	for _, c := range text {
		switch {
		case c == '\t', c == '\n', c == '\r', c == '\f':
		case unicode.IsControl(c):
			return "", ErrNotText
		}
	}
	return text, nil
}

// SubjectFromFileName is the subject of a mail whose body is the file: its name without
// a .txt extension, which is how the worker names the text of an alert.
func SubjectFromFileName(name string) string {
	if len(name) > 4 && strings.EqualFold(name[len(name)-4:], ".txt") {
		name = name[:len(name)-4]
	}
	return strings.TrimSpace(name)
}
