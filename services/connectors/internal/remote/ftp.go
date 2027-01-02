package remote

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net"
	"net/textproto"
	"os"
	"path"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jlaffaye/ftp"

	"github.com/imapanda/libredi/services/connectors/internal/config"
	"github.com/imapanda/libredi/services/connectors/internal/obs"
	"github.com/imapanda/libredi/services/connectors/internal/replies"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// FTP security modes.
const (
	FTPExplicitTLS = "explicit" // AUTH TLS on the control port (FTPS, RFC 4217); the default
	FTPImplicitTLS = "implicit" // TLS from the first byte, usually on port 990
	FTPPlaintext   = "none"     // no encryption: credentials and files travel in clear
)

// FTPConfig describes an FTP endpoint. TLS is on unless TLS is set to "none".
type FTPConfig struct {
	Host     string          `json:"host"`
	Port     int             `json:"port,omitempty"` // 21 when zero (990 for implicit TLS)
	User     string          `json:"user"`
	Password secret.Ref      `json:"password"`
	TLS      string          `json:"tls,omitempty"`    // explicit (default), implicit or none
	CAFile   string          `json:"caFile,omitempty"` // PEM bundle for a private CA; system roots otherwise
	Timeout  config.Duration `json:"timeout,omitempty"`
}

// Validate checks the configuration without reading any secret.
func (c FTPConfig) Validate() error {
	var errs []error
	if c.Host == "" {
		errs = append(errs, errors.New("host is required"))
	}
	if c.Port < 0 || c.Port > 65535 {
		errs = append(errs, fmt.Errorf("port %d is out of range", c.Port))
	}
	if c.User == "" {
		errs = append(errs, errors.New("user is required"))
	}
	errs = append(errs, c.Password.Validate())
	switch c.TLS {
	case "", FTPExplicitTLS, FTPImplicitTLS:
	case FTPPlaintext:
		if c.CAFile != "" {
			errs = append(errs, errors.New("caFile needs TLS"))
		}
	default:
		errs = append(errs, fmt.Errorf("tls must be explicit, implicit or none, got %q", c.TLS))
	}
	if err := errors.Join(errs...); err != nil {
		return fmt.Errorf("ftp %s: %w", c.Host, err)
	}
	return nil
}

// Dialer validates the configuration, reads its secrets once and returns a Dialer.
func (c FTPConfig) Dialer(getenv func(string) string) (Dialer, error) {
	if err := c.Validate(); err != nil {
		return nil, err
	}
	password, err := c.Password.Resolve(getenv)
	if err != nil {
		return nil, err
	}
	timeout := time.Duration(c.Timeout)
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	port := c.Port
	if port == 0 {
		port = 21
		if c.TLS == FTPImplicitTLS {
			port = 990
		}
	}
	var tlsConfig *tls.Config
	if c.TLS != FTPPlaintext {
		// The session cache lets data connections resume the control connection's TLS
		// session, which servers such as vsftpd (require_ssl_reuse) demand.
		tlsConfig = &tls.Config{ServerName: c.Host, MinVersion: tls.VersionTLS12, ClientSessionCache: tls.NewLRUClientSessionCache(8)}
		if c.CAFile != "" {
			pem, err := os.ReadFile(c.CAFile)
			if err != nil {
				return nil, fmt.Errorf("ftp %s: %w", c.Host, err)
			}
			tlsConfig.RootCAs = x509.NewCertPool()
			if !tlsConfig.RootCAs.AppendCertsFromPEM(pem) {
				return nil, fmt.Errorf("ftp %s: no certificate in %s", c.Host, c.CAFile)
			}
		}
	}
	addr := net.JoinHostPort(c.Host, strconv.Itoa(port))
	return func(ctx context.Context) (session Session, err error) {
		s := &ftpSession{}
		// The library knows no context: a server that sends a byte now and then is never idle, and
		// would hold the login for ever. It has twice the idle timeout in all (a greeting held back by
		// a lookup of the client's name, then the exchanges), and less when ctx ends before.
		stop := context.AfterFunc(ctx, func() { _ = s.Close() })
		defer func() {
			if !stop() { // ctx ended: the session is closed, or about to be, also after the login
				session, err = nil, errors.Join(ctx.Err(), err)
			}
			if session == nil {
				_ = s.Close() // refused, out of time, or stopped by a bug: nobody else has it
			}
		}()
		loginBy := time.Now().Add(2 * timeout)
		// Every connection, control and data, goes through dialIdle: reads and writes have
		// an idle timeout, and Close can shut them all at once. With a dial function, the
		// library leaves TLS to it, except for the AUTH TLS upgrade of the control
		// connection, which it does itself.
		options := []ftp.DialOption{ftp.DialWithDialFunc(func(_, address string) (net.Conn, error) {
			// The data connections go to the address of the control connection, which the egress
			// policy accepted, whatever the server answers.
			dial := func() (*idleConn, error) { return dialIdle(ctx, address, timeout) }
			if control := s.control(); control != nil {
				dial = func() (*idleConn, error) { return dialPeer(ctx, control, address, timeout) }
			}
			conn, err := dial()
			if err != nil {
				return nil, err
			}
			// The library holds a reply whole, and every entry of a listing; the content of a file
			// it hands over as it comes, without a limit here.
			first := s.track(conn)
			switch {
			case first:
				conn.Allow(replies.Reply)
				conn.until.Store(loginBy.UnixNano())
			case s.listing.Load():
				conn.Allow(replies.ListingHard)
			}
			var read net.Conn = conn
			if tlsConfig != nil && (!first || c.TLS == FTPImplicitTLS) {
				read = tls.Client(conn, tlsConfig)
			}
			if !first && s.listing.Load() {
				s.lines = replies.Cut(read, replies.Entries, replies.Listing)
				read = s.lines
			}
			return read, nil
		})}
		if c.TLS != FTPPlaintext && c.TLS != FTPImplicitTLS {
			options = append(options, ftp.DialWithExplicitTLS(tlsConfig))
		} else if c.TLS == FTPImplicitTLS {
			options = append(options, ftp.DialWithTLS(tlsConfig))
		}
		conn, err := ftp.Dial(addr, options...)
		if err != nil {
			return nil, err
		}
		s.c = conn
		if err := conn.Login(c.User, string(password)); err != nil {
			_ = s.Close()
			return nil, err
		}
		s.control().until.Store(0) // logged in: only its silences are limited from now on
		return s, nil
	}, nil
}

// ftpSession closes its network connections directly instead of sending QUIT, which would
// race with a RETR or STOR in progress on the same control connection.
type ftpSession struct {
	c       *ftp.ServerConn
	mu      sync.Mutex
	conns   []*idleConn
	done    bool
	listing atomic.Bool    // the data connection opened now is a listing's
	lines   *replies.Lines // the last listing's
	// stamps are the files watched, on a server without MLST.
	stamps map[string]stamp
}

// stamp is a file as SIZE and MDTM give it, and as the listing gave it.
type stamp struct {
	listed  Entry
	size    int64
	modTime time.Time
}

// Watch notes what a file is before it is read, so that Stat tells whether it changed since by
// asking for this file alone. Without it, on a server without MLST (vsftpd, IIS), each Stat would
// list the whole folder, twice for each file taken (#725). A server without SIZE or MDTM either is
// asked for its listing, as before.
func (s *ftpSession) Watch(p string, listed Entry) error {
	if s.c.IsTimePreciseInList() || !s.c.IsGetTimeSupported() {
		return nil
	}
	size, modTime, err := s.stamp(p)
	if err != nil {
		if mlstFallsBack(err) {
			return nil // Stat lists the folder
		}
		return err
	}
	if s.stamps == nil {
		s.stamps = map[string]stamp{}
	}
	clear(s.stamps) // one file is taken at a time
	s.stamps[p] = stamp{listed, size, modTime}
	if size != listed.Size {
		return fmt.Errorf("%s changed since it was listed: left for the next poll", p)
	}
	return nil
}

func (s *ftpSession) stamp(p string) (int64, time.Time, error) {
	size, err := s.command().FileSize(p)
	if err != nil {
		return 0, time.Time{}, err
	}
	modTime, err := s.command().GetTime(p)
	return size, modTime, err
}

// control is the control connection, nil before it is open.
func (s *ftpSession) control() *idleConn {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.conns) == 0 {
		return nil
	}
	return s.conns[0]
}

// track records a new connection and reports whether it is the first (the control one).
func (s *ftpSession) track(conn *idleConn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.done {
		_ = conn.Close()
	}
	s.conns = append(s.conns, conn)
	return len(s.conns) == 1
}

func (s *ftpSession) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.done = true
	for _, conn := range s.conns {
		_ = conn.Close()
	}
	return nil
}

// notExist maps FTP reply 550 (file unavailable) to fs.ErrNotExist.
func notExist(err error) error {
	var ftpErr *textproto.Error
	if errors.As(err, &ftpErr) && ftpErr.Code == ftp.StatusFileUnavailable {
		return fmt.Errorf("%w: %w", fs.ErrNotExist, err)
	}
	return err
}

// command says that a command starts: the server may send another reply.
func (s *ftpSession) command() *ftp.ServerConn {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.conns[0].Allow(replies.Reply)
	return s.c
}

func (s *ftpSession) List(dir string) ([]Entry, error) {
	s.listing.Store(true)
	s.lines = nil
	list, err := s.command().List(dir)
	s.listing.Store(false)
	cut := s.lines != nil && s.lines.Cut()
	if cut { // the server answered that its data connection was closed: it goes on all the same
		err = s.command().NoOp()
	}
	if err != nil {
		return nil, notExist(err)
	}
	entries := make([]Entry, 0, len(list))
	for _, e := range list {
		if e.Name == "." || e.Name == ".." {
			continue
		}
		entries = append(entries, Entry{
			Name: path.Base(e.Name), Size: size(e.Size), ModTime: e.Time, Dir: e.Type != ftp.EntryTypeFile,
		})
	}
	if cut {
		return entries, errListing
	}
	return entries, nil
}

// Stat asks for the one file with MLST when the server has it (it then lists with MLSD, in the
// same format, so the two agree to the second): a poll that checks each file of a folder of
// 10,000 does not list the folder for each. A file watched (Watch) is asked for with SIZE and
// MDTM. Otherwise it lists the parent directory: LIST works on every server.
func (s *ftpSession) Stat(p string) (Entry, error) {
	if before, ok := s.stamps[p]; ok {
		size, modTime, err := s.stamp(p)
		switch {
		case err == nil && size == before.size && modTime.Equal(before.modTime):
			return before.listed, nil // unchanged: as it was listed
		case err == nil:
			return Entry{Name: path.Base(p), Size: size, ModTime: modTime}, nil
		case !mlstFallsBack(err):
			return Entry{}, err // the connection
		}
		// A 550: the file is gone, or cannot be described any more. The listing says.
	}
	if s.c.IsTimePreciseInList() {
		e, err := s.command().GetEntry(p)
		switch {
		case err == nil && !e.Time.IsZero():
			return Entry{Name: path.Base(p), Size: size(e.Size), ModTime: e.Time, Dir: e.Type != ftp.EntryTypeFile}, nil
		case err != nil && !mlstFallsBack(err):
			return Entry{}, err // the connection
		}
		// A 5xx: the server does not take MLST after all, or (550) has no such file or will not
		// describe it. A reply that does not parse, or one without the file's time, which the
		// listing gives and the poll compares. The listing says.
	}
	entries, err := s.List(path.Dir(p))
	for _, e := range entries {
		if e.Name == path.Base(p) {
			return e, nil
		}
	}
	if err != nil {
		return Entry{}, err
	}
	return Entry{}, fmt.Errorf("%s: %w", p, fs.ErrNotExist)
}

// mlstFallsBack reports whether a failed MLST is answered by a listing of the folder instead:
// anything but the connection failing (a 4xx, the network, an answer too long), which a listing
// would meet too.
func mlstFallsBack(err error) bool {
	var ftpErr *textproto.Error
	if errors.As(err, &ftpErr) {
		return ftpErr.Code >= 500 && ftpErr.Code <= 599
	}
	var netErr net.Error
	return !errors.As(err, &netErr) && !errors.Is(err, replies.ErrTooLong) && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) &&
		!errors.Is(err, net.ErrClosed) && !errors.Is(err, os.ErrDeadlineExceeded) &&
		!errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded)
}

func (s *ftpSession) Open(p string) (io.ReadCloser, error) {
	r, err := s.command().Retr(p)
	if err != nil {
		return nil, notExist(err)
	}
	return r, nil
}

// Create streams through a pipe into STOR; Close waits for the server's answer. FTP has
// no exclusive create: the caller's unique temporary name avoids collisions.
func (s *ftpSession) Create(p string) (io.WriteCloser, error) {
	r, w := io.Pipe()
	done := make(chan error, 1)
	go func() {
		err := func() (err error) {
			defer obs.Recovered(&err)
			return s.command().Stor(p, r)
		}()
		_ = r.CloseWithError(err) // unblocks the writer if the server failed early
		done <- err
	}()
	return &ftpWriter{w: w, done: done}, nil
}

type ftpWriter struct {
	w    *io.PipeWriter
	done chan error
}

func (f *ftpWriter) Write(b []byte) (int, error) { return f.w.Write(b) }

func (f *ftpWriter) Close() error {
	_ = f.w.Close()
	return <-f.done
}

func (s *ftpSession) Rename(from, to string) error { return notExist(s.command().Rename(from, to)) }
func (s *ftpSession) Remove(p string) error        { return notExist(s.command().Delete(p)) }

// size is the size a server gave, kept within int64: a larger one is the largest, over every
// limit, rather than a negative one under them.
func size(n uint64) int64 {
	if n > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(n)
}
