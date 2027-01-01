package remote

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/textproto"
	"os"
	"testing"
)

// A failed MLST is answered by a listing of the folder, unless the connection failed: a server
// whose MLST does not parse, or answers another 5xx than "not implemented", is still polled, as
// it was with the listing alone.
func TestAFailedMLSTFallsBackToAListing(t *testing.T) {
	for _, c := range []struct {
		name string
		err  error
		list bool
	}{
		{"500, not understood", &textproto.Error{Code: 500, Msg: "MLST not understood"}, true},
		{"501, bad argument", &textproto.Error{Code: 501, Msg: "syntax error in parameters"}, true},
		{"502, not implemented", &textproto.Error{Code: 502, Msg: "command not implemented"}, true},
		{"550, no such file or not described", &textproto.Error{Code: 550, Msg: "no such file"}, true},
		{"552, another 5xx", &textproto.Error{Code: 552, Msg: "exceeded storage allocation"}, true},
		{"a reply the client cannot parse", errors.New("ftp: invalid MLST response"), true},
		{"421, the server closing the connection", &textproto.Error{Code: 421, Msg: "service not available"}, false},
		{"450, a temporary refusal", &textproto.Error{Code: 450, Msg: "file busy"}, false},
		{"the network", &net.OpError{Op: "read", Net: "tcp", Err: errors.New("connection reset by peer")}, false},
		{"an idle timeout", fmt.Errorf("read: %w", os.ErrDeadlineExceeded), false},
		{"a closed connection", io.EOF, false},
		{"a reply cut short", io.ErrUnexpectedEOF, false},
		{"the poll's context", context.DeadlineExceeded, false},
	} {
		if got := mlstFallsBack(c.err); got != c.list {
			t.Errorf("%s: falls back %v, want %v", c.name, got, c.list)
		}
	}
}
