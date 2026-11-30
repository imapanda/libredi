package remote

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"path"
	"strconv"
	"time"

	"github.com/jlaffaye/ftp"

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
	Host     string        `json:"host"`
	Port     int           `json:"port,omitempty"` // 21 when zero (990 for implicit TLS)
	User     string        `json:"user"`
	Password secret.Ref    `json:"password"`
	TLS      string        `json:"tls,omitempty"`    // explicit (default), implicit or none
	CAFile   string        `json:"caFile,omitempty"` // PEM bundle for a private CA; system roots otherwise
	Timeout  time.Duration `json:"timeout,omitempty"`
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
	timeout := c.Timeout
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
	options := []ftp.DialOption{ftp.DialWithTimeout(timeout)}
	if c.TLS != FTPPlaintext {
		tlsConfig := &tls.Config{ServerName: c.Host, MinVersion: tls.VersionTLS12}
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
		if c.TLS == FTPImplicitTLS {
			options = append(options, ftp.DialWithTLS(tlsConfig))
		} else {
			options = append(options, ftp.DialWithExplicitTLS(tlsConfig))
		}
	}
	addr := net.JoinHostPort(c.Host, strconv.Itoa(port))
	return func(ctx context.Context) (Session, error) {
		conn, err := ftp.Dial(addr, append(options, ftp.DialWithContext(ctx))...)
		if err != nil {
			return nil, err
		}
		if err := conn.Login(c.User, string(password)); err != nil {
			_ = conn.Quit()
			return nil, err
		}
		return &ftpSession{c: conn}, nil
	}, nil
}

type ftpSession struct{ c *ftp.ServerConn }

func (s *ftpSession) List(dir string) ([]Entry, error) {
	list, err := s.c.List(dir)
	if err != nil {
		return nil, err
	}
	entries := make([]Entry, 0, len(list))
	for _, e := range list {
		if e.Name == "." || e.Name == ".." {
			continue
		}
		entries = append(entries, Entry{
			Name: path.Base(e.Name), Size: int64(e.Size), ModTime: e.Time, Dir: e.Type != ftp.EntryTypeFile,
		})
	}
	return entries, nil
}

// Stat lists the parent directory: unlike MLST or SIZE, LIST works on every server.
func (s *ftpSession) Stat(p string) (Entry, error) {
	entries, err := s.List(path.Dir(p))
	if err != nil {
		return Entry{}, err
	}
	for _, e := range entries {
		if e.Name == path.Base(p) {
			return e, nil
		}
	}
	return Entry{}, fmt.Errorf("%s: %w", p, fs.ErrNotExist)
}

func (s *ftpSession) Open(p string) (io.ReadCloser, error) { return s.c.Retr(p) }

// Create streams through a pipe into STOR; Close waits for the server's answer.
func (s *ftpSession) Create(p string) (io.WriteCloser, error) {
	r, w := io.Pipe()
	done := make(chan error, 1)
	go func() {
		err := s.c.Stor(p, r)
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

func (s *ftpSession) Rename(from, to string) error { return s.c.Rename(from, to) }
func (s *ftpSession) Remove(p string) error        { return s.c.Delete(p) }
func (s *ftpSession) Close() error                 { return s.c.Quit() }
