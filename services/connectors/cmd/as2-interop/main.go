// Command as2-interop runs the AS2 prototype (internal/as2) as a station for
// interoperability tests against another AS2 implementation, such as OpenAS2
// (infra/as2-eval). It is a test tool, not part of the service.
//
// It receives AS2 messages on -listen, takes asynchronous MDNs on -mdn-listen, and sends
// messages when asked on -control:
//
//	POST /send?partner=ID&file=/path&n=1&async=1&compress=1&contentType=application/EDIFACT
//
// answers a JSON line per message: its Message-ID, the outcome of its MDN and the time.
// Every received message and MDN is logged as a JSON line on stdout.
package main

import (
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/as2"
)

type partnerFlags []string

func (p *partnerFlags) String() string     { return strings.Join(*p, " ") }
func (p *partnerFlags) Set(v string) error { *p = append(*p, v); return nil }

func main() {
	var partners partnerFlags
	self := flag.String("self", "", "AS2 name of this station")
	certFile := flag.String("cert", "", "PEM certificate of this station")
	keyFile := flag.String("key", "", "PEM PKCS#8 private key of this station")
	flag.Var(&partners, "partner", "ID,URL,cert.pem,asyncMDNURL (repeatable)")
	listen := flag.String("listen", ":8080", "AS2 receiver")
	mdnListen := flag.String("mdn-listen", ":8081", "asynchronous MDN receiver")
	control := flag.String("control", ":8082", "control endpoint")
	asyncURL := flag.String("async-url", "", "the URL partners post asynchronous MDNs to")
	out := flag.String("out", "/data/in", "folder for received files")
	maxBody := flag.Int64("max-body", 200<<20, "largest message accepted, in bytes")
	flag.Parse()

	station := as2.Station{ID: *self, Cert: mustCert(*certFile), Key: mustKey(*keyFile)}
	byID := map[string]as2.Partner{}
	for _, p := range partners {
		f := strings.Split(p, ",")
		if len(f) < 3 {
			log.Fatalf("partner %q: want ID,URL,cert.pem[,asyncMDNURL]", p)
		}
		partner := as2.Partner{ID: f[0], URL: f[1], Cert: mustCert(f[2])}
		if len(f) > 3 {
			partner.AsyncMDNURL = f[3]
		}
		byID[partner.ID] = partner
	}
	if err := os.MkdirAll(*out, 0o755); err != nil {
		log.Fatal(err)
	}
	enc := json.NewEncoder(os.Stdout)
	var logMu sync.Mutex
	emit := func(v map[string]any) {
		v["time"] = time.Now().UTC().Format(time.RFC3339Nano)
		logMu.Lock()
		defer logMu.Unlock()
		_ = enc.Encode(v)
	}

	server := &as2.Server{Self: station, Partners: byID, Seen: &as2.MemorySeen{}, MaxBody: *maxBody,
		HTTP: &http.Client{Timeout: 5 * time.Minute},
		Deliver: func(_ context.Context, r as2.Received) error {
			sum := sha256.Sum256(r.Body)
			name := strings.Trim(strings.NewReplacer("/", "_", "<", "", ">", "", "@", "_").Replace(r.MessageID), ".")
			if err := os.WriteFile(filepath.Join(*out, name), r.Body, 0o644); err != nil {
				return err
			}
			emit(map[string]any{"event": "delivered", "from": r.From, "messageId": r.MessageID, "filename": r.Filename,
				"size": len(r.Body), "sha256": hex.EncodeToString(sum[:])})
			return nil
		},
		OnAsyncError: func(partner, id string, err error) {
			emit(map[string]any{"event": "async-mdn-failed", "partner": partner, "messageId": id, "error": err.Error()})
		},
	}
	// Every request, duplicates included, is logged before the prototype handles it.
	receiver := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		emit(map[string]any{"event": "request", "from": r.Header.Get("AS2-From"), "messageId": r.Header.Get("Message-ID"),
			"contentType": r.Header.Get("Content-Type"), "asyncMdn": r.Header.Get("Receipt-Delivery-Option") != "",
			"length": r.ContentLength})
		server.ServeHTTP(w, r)
	})

	waiting := &waiters{done: map[string]chan error{}}
	receipts := &as2.Receipts{Partners: byID, Done: func(r as2.Receipt, err error) {
		emit(map[string]any{"event": "async-mdn", "messageId": r.MessageID, "disposition": r.MDN.Disposition, "error": errText(err)})
		waiting.finish(r.MessageID, err)
	}}
	client := &as2.Client{Self: station, HTTP: &http.Client{Timeout: 10 * time.Minute}}

	mux := http.NewServeMux()
	mux.HandleFunc("POST /send", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		p, ok := byID[q.Get("partner")]
		if !ok {
			http.Error(w, "unknown partner", http.StatusBadRequest)
			return
		}
		body, err := os.ReadFile(q.Get("file"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		n, _ := strconv.Atoi(q.Get("n"))
		n = max(n, 1)
		ct := q.Get("contentType")
		if ct == "" {
			ct = "application/EDIFACT"
		}
		m := as2.Message{ContentType: ct, Filename: filepath.Base(q.Get("file")), Body: body, Compress: q.Get("compress") == "1"}
		w.Header().Set("Content-Type", "application/x-ndjson")
		out := json.NewEncoder(w)
		for range n {
			began := time.Now()
			res := map[string]any{"partner": p.ID, "size": len(body), "compress": m.Compress, "async": q.Get("async") == "1"}
			var rec as2.Receipt
			if q.Get("async") == "1" {
				rec, err = client.SendAsync(r.Context(), p, m, *asyncURL, receipts)
				if err == nil {
					err = waiting.wait(rec.MessageID, 5*time.Minute)
				}
			} else {
				rec, err = client.Send(r.Context(), p, m)
				res["disposition"] = rec.MDN.Disposition
			}
			res["messageId"], res["error"], res["ms"] = rec.MessageID, errText(err), time.Since(began).Milliseconds()
			_ = out.Encode(res)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
		}
	})

	go func() { log.Fatal(http.ListenAndServe(*mdnListen, receipts)) }()
	go func() { log.Fatal(http.ListenAndServe(*control, mux)) }()
	emit(map[string]any{"event": "ready", "self": *self})
	log.Fatal(http.ListenAndServe(*listen, receiver))
}

type waiters struct {
	mu   sync.Mutex
	done map[string]chan error
}

func (w *waiters) ch(id string) chan error {
	w.mu.Lock()
	defer w.mu.Unlock()
	c, ok := w.done[id]
	if !ok {
		c = make(chan error, 1)
		w.done[id] = c
	}
	return c
}

func (w *waiters) finish(id string, err error) { w.ch(id) <- err }

func (w *waiters) wait(id string, d time.Duration) error {
	select {
	case err := <-w.ch(id):
		return err
	case <-time.After(d):
		return errors.New("no asynchronous MDN in time")
	}
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func mustCert(path string) *x509.Certificate {
	b, err := os.ReadFile(path)
	if err != nil {
		log.Fatal(err)
	}
	block, _ := pem.Decode(b)
	if block == nil {
		log.Fatalf("%s: no PEM block", path)
	}
	c, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		log.Fatal(fmt.Errorf("%s: %w", path, err))
	}
	return c
}

func mustKey(path string) any {
	b, err := os.ReadFile(path)
	if err != nil {
		log.Fatal(err)
	}
	block, _ := pem.Decode(b)
	if block == nil {
		log.Fatalf("%s: no PEM block", path)
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		log.Fatal(fmt.Errorf("%s: %w", path, err))
	}
	return k
}
