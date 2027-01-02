package conntest

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"

	"github.com/imapanda/libredi/services/connectors/internal/remote"
	"github.com/imapanda/libredi/services/connectors/internal/sftpgateway"
)

// Gateway is the SFTP gateway of the configuration, as the service reaches it (service.Gateway): once the
// gateway refused the connectors, the tests rest with the deliveries, so that no series of them gets the
// connectors banned.
type Gateway struct {
	API *sftpgateway.API
	// Users are the gateway's users, by the environment and the name of the endpoint each has
	// ("test/retail-sftp").
	Users map[string][]string
}

// gateway tests the account of an endpoint on the SFTP gateway (kind sftp-folder): the connectors may act
// there, its two folders are there, and, on request, a file goes into the one for the partner. It reads no
// file, and gives how many the partner has not taken yet.
func (t *Tester) gateway(r *run, req Request) error {
	var none struct{} // what there is to set is in the connectors' configuration
	if err := decode(req.Settings, &none); err != nil {
		return err
	}
	if req.Name == "" || req.Environment != "test" && req.Environment != "production" {
		return fmt.Errorf("%w: the name and the environment of the endpoint are needed", ErrBadRequest)
	}
	var user string
	var session remote.Session
	defer func() {
		if session != nil {
			_ = session.Close()
		}
	}()
	if !r.step("authentication", func(*Step) string {
		if t.Gateway == nil || t.Gateway.API.Account == "" {
			return "GATEWAY_NOT_SET"
		}
		switch users := t.Gateway.Users[req.Environment+"/"+req.Name]; len(users) {
		case 0:
			return "GATEWAY_USER_UNKNOWN"
		case 1:
			user = users[0]
		default:
			return "GATEWAY_USER_SHARED"
		}
		var err error
		if session, err = t.Gateway.API.Outbox(user)(r.ctx); err == nil {
			_, err = session.Stat(sftpgateway.OutDir) // no file: what counts is that the gateway takes the call
		}
		switch code := gatewayCode(r.ctx, err, ""); code {
		case "GATEWAY_FOLDER_MISSING", "GATEWAY_RIGHTS": // the next step says it
			return ""
		default:
			return code
		}
	}) || !r.step("list", func(s *Step) string {
		files := 0
		for _, dir := range []string{sftpgateway.InDir, sftpgateway.OutDir} {
			files = 0
			if err := t.Gateway.API.Walk(r.ctx, user, dir, func(e sftpgateway.Entry) bool {
				if e.Regular() && !sftpgateway.Temporary(e.Name) {
					files++
				}
				return true
			}); err != nil {
				return gatewayCode(r.ctx, err, "LIST_FAILED")
			}
		}
		s.FileCount = intPtr(files) // those of the last one, for the partner
		return ""
	}) || !req.Write {
		return nil
	}
	r.step("write", func(*Step) string {
		name := sftpgateway.OutDir + "/" + testName()
		w, err := session.Create(name)
		if err != nil {
			return gatewayCode(r.ctx, err, "WRITE_FAILED")
		}
		_, err = io.WriteString(w, "libredi connection test\n")
		err = errors.Join(err, w.Close())
		// Removed whatever became of the write, which may have ended after its answer was lost, and for
		// longer than the test may take, when the gateway has no room for the call.
		removed := make(chan error, 1)
		go func() { removed <- session.Remove(name) }()
		select {
		case gone := <-removed:
			if !errors.Is(gone, fs.ErrNotExist) { // the partner took it
				err = errors.Join(err, gone)
			}
		case <-r.ctx.Done():
			return "TIMEOUT"
		}
		return gatewayCode(r.ctx, err, "WRITE_FAILED")
	})
	return nil
}

// gatewayCode is the code of an error of the gateway's API, or fallback; "" without an error.
func gatewayCode(ctx context.Context, err error, fallback string) string {
	var coded interface{ Code() string }
	var silent sftpgateway.Silent
	switch {
	case err == nil:
		return ""
	case errors.As(err, &coded) && coded.Code() != "":
		switch coded.Code() {
		case "SFTPGO_OUT_FOLDER":
			return "GATEWAY_RIGHTS"
		case "SFTPGO_FULL":
			return "GATEWAY_FULL"
		case "SFTPGO_ADDRESS_BANNED":
			return "GATEWAY_BANNED"
		}
		return "GATEWAY_REFUSED" // the connectors' key or account
	case errors.As(err, &silent):
		return timeoutOr(ctx, "CONNECT_FAILED")
	}
	// Ours to set right: the message names what to run.
	switch code := fsCode(err, fallback); code {
	case "FOLDER_MISSING":
		return "GATEWAY_FOLDER_MISSING"
	case "PERMISSION_DENIED":
		return "GATEWAY_RIGHTS"
	default:
		return timeoutOr(ctx, code)
	}
}
