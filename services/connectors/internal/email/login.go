package email

import (
	"crypto/tls"
	"errors"
	"fmt"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

// loginError makes a refusal of the credentials permanent, so Run stops: a wrong password
// tried again and again may lock the account. A plain NO is one, as most servers answer a
// wrong password so, and so is a NO with a code that does not say it is temporary. A cut
// connection, a BAD or BYE answer, and a NO the server says is temporary (RFC 5530:
// UNAVAILABLE, LIMIT, INUSE, SERVERBUG) are tried again at the next poll, as SFTP and FTP do.
// A certificate that fails verification (implicit TLS shakes hands on the first command) stays
// permanent, as an SFTP host key does.
func loginError(host string, err error) error {
	err = fmt.Errorf("imap %s: login: %w", host, err)
	var certificate *tls.CertificateVerificationError
	if errors.As(err, &certificate) {
		return retry.Permanent(err)
	}
	var refused *imap.Error
	if !errors.As(err, &refused) || refused.Type != imap.StatusResponseTypeNo {
		return loginFailed{err}
	}
	switch refused.Code {
	case imap.ResponseCodeUnavailable, imap.ResponseCodeLimit, imap.ResponseCodeInUse, imap.ResponseCodeServerBug:
		return loginFailed{err}
	}
	return retry.Permanent(err)
}

// loginFailed is a login failure tried again. Some servers answer a wrong password by cutting
// the connection, or with BYE: so Run waits longer after each one in a row (loginBackoff).
type loginFailed struct{ error }

func (e loginFailed) Unwrap() error { return e.error }

// maxLoginBackoff bounds the wait between logins that keep failing.
const maxLoginBackoff = time.Hour

// loginBackoff is the wait before the next poll after n login failures in a row: the interval,
// doubled at each failure after the first, at most an hour (or the interval when longer). A
// server that is down is found again within the hour, and a wrong password a server answers
// with a cut connection is tried some 30 times a day, not every minute.
func loginBackoff(interval time.Duration, n int) time.Duration {
	wait := interval
	for i := 1; i < n && wait < maxLoginBackoff; i++ {
		wait *= 2
	}
	return max(min(wait, maxLoginBackoff), interval)
}
