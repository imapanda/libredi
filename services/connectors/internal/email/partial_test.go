package email

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/emersion/go-imap/v2"

	"github.com/imapanda/libredi/services/connectors/internal/archive"
	"github.com/imapanda/libredi/services/connectors/internal/lease"
)

// A mail of several files is done as a whole (#610): when one of them fails, or the mail cannot
// be put away, it is read again, and the files recorded before are the same messages.

func twoFiles() []byte {
	headers, body := multipartMixed(
		"Content-Type: application/edifact\nContent-Disposition: attachment; filename=\"first.edi\"\n\nUNA-1",
		"Content-Type: application/edifact\nContent-Disposition: attachment; filename=\"second.edi\"\n\nUNA-2")
	return mime822("orders@partner.test", "1@partner.test", headers, body)
}

// recorder is an intake that remembers each file it recorded by what its key is made of, the
// endpoint and the content.
func recorder(p *Poller, fails func(r Received) bool) (recorded *[]string) {
	recorded = &[]string{}
	p.Archive, p.Leases, p.Owner = &archive.Memory{}, &lease.Memory{}, "r1"
	p.Deliver = func(_ context.Context, r Received) error {
		if fails(r) {
			return errors.New("intake down")
		}
		*recorded = append(*recorded, r.Endpoint+" "+r.Filename+" "+string(r.Ref))
		return nil
	}
	return recorded
}

func TestIMAPTakesTheFirstFileAgainWhenTheSecondFailed(t *testing.T) {
	cfg, user := startIMAP(t, twoFiles())
	cfg.MoveTo = "Processed"
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	down := true
	recorded := recorder(p, func(r Received) bool { return down && r.Filename == "second.edi" })

	got, err := p.PollOnce(t.Context())
	if err == nil || !strings.Contains(err.Error(), "intake down") || len(got) != 1 {
		t.Fatalf("took %v, %v; want the first file, and the failure of the second", got, err)
	}
	if unseen(t, user, "INBOX") != 1 || mailboxCount(t, user, "Processed") != 0 {
		t.Fatal("the mail was put away before its second file was recorded")
	}
	down = false
	if got, err := p.PollOnce(t.Context()); err != nil || len(got) != 2 {
		t.Fatalf("took %v, %v; want both files", got, err)
	}
	if mailboxCount(t, user, "INBOX") != 0 || mailboxCount(t, user, "Processed") != 1 {
		t.Fatal("the mail was not put away once both files were recorded")
	}
	if r := *recorded; len(r) != 3 || r[1] != r[0] || r[2] == r[0] {
		t.Fatalf("recorded %v, want the first file twice under one key, then the second", r)
	}
}

// A mail that cannot be moved once its files are recorded is an error, and stays unseen: it is
// read again at the next poll, and its files are the same messages.
func TestIMAPSaysWhenAMailCannotBePutAway(t *testing.T) {
	cfg, user := startIMAP(t, twoFiles())
	cfg.MoveTo = "Archive" // the mailbox is not there
	p, err := NewPoller("mailbox-1", cfg, env)
	if err != nil {
		t.Fatal(err)
	}
	recorded := recorder(p, func(Received) bool { return false })

	got, err := p.PollOnce(t.Context())
	if err == nil || len(got) != 2 {
		t.Fatalf("took %v, %v; want both files, and the failure of the move", got, err)
	}
	if unseen(t, user, "INBOX") != 1 {
		t.Fatal("the mail is not unseen in INBOX any more")
	}
	if err := user.Create("Archive", &imap.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := p.PollOnce(t.Context()); err != nil {
		t.Fatal(err)
	}
	if mailboxCount(t, user, "INBOX") != 0 || mailboxCount(t, user, "Archive") != 1 {
		t.Fatal("the mail was not put away once its mailbox was there")
	}
	if r := *recorded; len(r) != 4 || !slices.Equal(r[:2], r[2:]) {
		t.Fatalf("recorded %v, want the same two files twice", r)
	}
}
