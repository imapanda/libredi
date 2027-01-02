package as2

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"encoding/xml"
	"errors"
	"io/fs"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Addresses are where the gateway and the partners reach what they need.
type Addresses struct {
	// Public is where partners send their messages, https://<host>/as2. Their asynchronous receipts
	// go to <Public>/receipts.
	Public string
	// Relay is where the gateway reaches this service, such as http://connectors:8090.
	Relay string
}

// Validate checks the addresses.
func (a Addresses) Validate() error {
	var errs []error
	if u, err := url.Parse(a.Public); err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") || u.RawQuery != "" || u.Fragment != "" {
		errs = append(errs, errors.New("the public AS2 URL must be an absolute http or https URL, such as https://edi.example.org/as2"))
	}
	if u, err := url.Parse(a.Relay); err != nil || u.Host == "" || u.Scheme != "http" {
		errs = append(errs, errors.New("the relay URL must be an absolute http URL, such as http://connectors:8090"))
	}
	return errors.Join(errs...)
}

// Problem codes: why an endpoint cannot exchange.
const (
	ProblemSettings           = "SETTINGS"
	ProblemNoPartner          = "NO_PARTNER"
	ProblemNoCertificate      = "NO_CERTIFICATE"
	ProblemPartnerCertificate = "NO_PARTNER_CERTIFICATE"
	ProblemKey                = "PRIVATE_KEY"
)

// Problem is an endpoint the gateway is not given.
type Problem struct {
	Endpoint Endpoint
	Code     string
	Text     string
}

// Rendered is a version of the gateway's configuration: its files by name, and a name made of what
// they hold, the same on every replica.
type Rendered struct {
	Version  string
	Files    map[string][]byte
	Ready    map[string]bool // the ids of the endpoints in it
	Problems []Problem
}

type xmlPartnerships struct {
	XMLName      xml.Name         `xml:"partnerships"`
	Partnerships []xmlPartnership `xml:"partnership"`
}

type xmlPartnership struct {
	XMLName    xml.Name       `xml:"partnership"`
	Name       string         `xml:"name,attr"`
	Sender     xmlStation     `xml:"sender"`
	Receiver   xmlStation     `xml:"receiver"`
	Poller     *xmlPoller     `xml:"pollerConfig"`
	Attributes []xmlAttribute `xml:"attribute"`
}

type xmlStation struct {
	Endpoint string `xml:"endpoint,attr,omitempty"`
	ID       string `xml:"as2_id,attr"`
	Alias    string `xml:"x509_alias,attr"`
	Fallback string `xml:"x509_alias_fallback,attr,omitempty"`
	Email    string `xml:"email,attr"`
}

type xmlPoller struct {
	Enabled bool `xml:"enabled,attr"`
}

type xmlAttribute struct {
	Name  string `xml:"name,attr"`
	Value string `xml:"value,attr"`
}

// Render writes the configuration in the format of the gateway (infra/as2-gateway/README.md): for
// each endpoint a partnership to send and one to receive, and the certificates they name.
func Render(c Configuration, a Addresses, now time.Time) (Rendered, error) {
	r := Rendered{Files: map[string][]byte{}, Ready: map[string]bool{}}
	type owner struct{ environment, identifier string }
	held := map[owner][]Certificate{}
	for _, k := range c.Certificates {
		o := owner{k.Environment, k.Identifier}
		held[o] = append(held[o], k)
	}
	host := "localhost"
	if u, err := url.Parse(a.Public); err == nil && u.Hostname() != "" {
		host = u.Hostname()
	}
	var all xmlPartnerships
	endpoints := slices.SortedFunc(slices.Values(c.Endpoints), func(x, y Endpoint) int {
		return cmp.Or(cmp.Compare(len(x.ID), len(y.ID)), cmp.Compare(x.ID, y.ID)) // as numbers
	})
	for _, e := range endpoints {
		if !e.Active {
			continue
		}
		problem := func(code, text string) { r.Problems = append(r.Problems, Problem{e, code, text}) }
		if err := cmp.Or(e.settingsErr, e.Settings.Validate()); err != nil {
			problem(ProblemSettings, err.Error())
			continue
		}
		if e.Partner == "" {
			problem(ProblemNoPartner, "an as2 endpoint belongs to a partner")
			continue
		}
		if !jobName.MatchString(e.Name) {
			problem(ProblemSettings, "the name must be lower case letters, digits, '.', '_' or '-', 63 at most")
			continue
		}
		s := e.Settings
		ours, otherOurs, err := choose(held[owner{e.Environment, s.AS2From}], true, now)
		if err != nil {
			problem(cmp.Or(codeOf(err), ProblemNoCertificate), "our identifier "+s.AS2From+": "+err.Error())
			continue
		}
		theirs, otherTheirs, err := choose(held[owner{e.Environment, s.AS2To}], false, now)
		if err != nil {
			problem(ProblemPartnerCertificate, "the partner's identifier "+s.AS2To+": "+err.Error())
			continue
		}
		for _, k := range []*Certificate{ours, otherOurs, theirs, otherTheirs} {
			if err := r.add(k); err != nil {
				return r, err
			}
		}
		us := xmlStation{ID: s.AS2From, Alias: ours.Alias(), Fallback: alias(otherOurs), Email: "as2@" + host}
		them := xmlStation{ID: s.AS2To, Alias: theirs.Alias(), Fallback: alias(otherTheirs), Email: "as2@" + host}
		mic := signature[s.Signature]
		receipt := "signed-receipt-protocol=required, pkcs7-signature; signed-receipt-micalg=required, " + mic

		// The gateway finds the partnership of a file to send by the endpoint on both sides, and the one
		// of a message it receives by the identifiers.
		from, to := us, them
		from.Endpoint, to.Endpoint = e.ID, e.ID
		out := xmlPartnership{Name: e.ID + "-out", Sender: from, Receiver: to, Poller: &xmlPoller{true}, Attributes: []xmlAttribute{
			{"protocol", "as2"},
			{"as2_url", a.Relay + "/send/" + e.ID},
			{"subject", "EDI"},
			{"content_type", cmp.Or(s.ContentType, "application/EDIFACT")},
			{"content_transfer_encoding", "binary"},
			{"encrypt", encryption[s.Encryption]},
			{"sign", mic},
			{"as2_mdn_to", "as2@" + host},
			{"as2_mdn_options", receipt},
		}}
		if s.Compress {
			out.Attributes = append(out.Attributes, xmlAttribute{"compression_type", "ZLIB"})
		}
		if s.Receipt == ReceiptAsync {
			out.Attributes = append(out.Attributes, xmlAttribute{"as2_receipt_option", strings.TrimSuffix(a.Public, "/") + "/receipts"})
		}
		into := us
		into.Endpoint = e.ID
		in := xmlPartnership{Name: e.ID + "-in", Sender: them, Receiver: into, Attributes: []xmlAttribute{
			{"protocol", "as2"},
			{"as2_mdn_options", receipt},
			{"mdn_relay", a.Relay + "/receipt/" + e.ID},
		}}
		if !s.AcceptUnencrypted {
			in.Attributes = append(in.Attributes, xmlAttribute{"require_encryption", "true"})
		}
		all.Partnerships = append(all.Partnerships, out, in)
		r.Ready[e.ID] = true
	}
	text, err := xml.MarshalIndent(all, "", "  ")
	if err != nil {
		return r, err
	}
	r.Files["partnerships.xml"] = append(append([]byte(xml.Header), text...), '\n')
	h := sha256.New()
	for _, name := range slices.Sorted(maps.Keys(r.Files)) {
		sum := sha256.Sum256(r.Files[name])
		h.Write([]byte(name + "\x00"))
		h.Write(sum[:])
	}
	r.Version = hex.EncodeToString(h.Sum(nil))[:32]
	return r, nil
}

type codedError struct {
	code string
	err  error
}

func (c codedError) Error() string { return c.err.Error() }

func codeOf(err error) string {
	var c codedError
	if errors.As(err, &c) {
		return c.code
	}
	return ""
}

// choose picks the certificate of an identifier to use and the other one that is understood: the
// current one and the next or the previous one. One that expired gives its place to the other.
func choose(held []Certificate, ours bool, now time.Time) (first, other *Certificate, err error) {
	var problem error
	for i := range held {
		k := &held[i]
		switch {
		case k.Ours != ours:
			problem = errors.New("its certificate is a partner's, without a private key")
			if k.Ours {
				problem = errors.New("its certificate is one of ours, with a private key")
			}
		case k.Err != nil:
			problem = k.Err
			if k.X509 != nil { // the certificate reads, its private key does not
				problem = codedError{ProblemKey, k.Err}
			}
		case k.State == StateCurrent:
			first = k
		default:
			other = k
		}
	}
	if other != nil && expired(other.X509, now) != "" {
		other = nil // understood no longer, or not yet
	}
	if other != nil && (first == nil && other.State == StatePrevious || first != nil && expired(first.X509, now) != "") {
		first, other = other, nil
	}
	if first == nil {
		return nil, nil, cmp.Or(problem, errors.New("no current certificate"))
	}
	return first, other, nil
}

func alias(k *Certificate) string {
	if k == nil {
		return ""
	}
	return k.Alias()
}

func (r *Rendered) add(k *Certificate) error {
	if k == nil {
		return nil
	}
	name := "certificates/" + k.Alias()
	r.Files[name+".pem"] = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: k.X509.Raw})
	if k.Key == nil {
		return nil
	}
	der, err := x509.MarshalPKCS8PrivateKey(k.Key)
	if err != nil {
		return err
	}
	r.Files[name+".key"] = pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	return nil
}

// Write puts a version in the folder of the configuration and makes it the current one; nothing
// when it is already. Files of a version never change, so a replica that stops in the middle leaves
// nothing wrong: the next one writes the rest.
func (r Rendered) Write(ctx context.Context, folders Folders) (changed bool, err error) {
	current, err := readSmall(filepath.Join(folders.Config, "current"))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return false, err
	}
	if strings.TrimSpace(string(current)) == r.Version {
		return false, nil
	}
	folder := filepath.Join(folders.Config, r.Version)
	for _, name := range slices.Sorted(maps.Keys(r.Files)) {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		file := filepath.Join(folder, filepath.FromSlash(name))
		if err := publish(filepath.Dir(file), filepath.Base(file), bytes.NewReader(r.Files[name])); err != nil {
			return false, err
		}
	}
	if err := publish(folders.Config, "current", strings.NewReader(r.Version+"\n")); err != nil {
		return false, err
	}
	return true, nil
}

// Each version holds the private keys in use, in a folder in memory that is small:
const (
	// versionEvery is the least between two of them, whatever changes meanwhile. The gateway takes half a
	// minute for one.
	versionEvery = 20 * time.Second
	// versionKept is how long one stays that is not the current one any more: the gateway may be reading
	// it. One that is taken away from it all the same is no harm, as it then reads the current one.
	versionKept = 2 * time.Minute
)

// justChanged reports whether the gateway was given a version a moment ago: the next one waits. A clock
// that is behind the folder's holds nothing back.
func justChanged(config string, now time.Time) bool {
	info, err := os.Stat(filepath.Join(config, "current"))
	if err != nil {
		return false
	}
	since := now.Sub(info.ModTime())
	return since >= 0 && since < versionEvery
}

// prune removes the versions that are not the current one any more. Run it under the lease of Write.
func prune(config string, now time.Time) error {
	current, err := readSmall(filepath.Join(config, "current"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(config)
	if err != nil {
		return err
	}
	var errs []error
	for _, e := range entries {
		if folder := filepath.Join(config, e.Name()); e.IsDir() && e.Name() != strings.TrimSpace(string(current)) &&
			older(folder, now.Add(-versionKept)) {
			errs = append(errs, os.RemoveAll(folder))
		}
	}
	return errors.Join(errs...)
}
