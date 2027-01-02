package as2

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/imapanda/libredi/services/connectors/internal/egress"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
	"github.com/imapanda/libredi/services/connectors/internal/retry"
)

const testKey = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"

// outboxTest is an outbox with a clock, and the gateway's part played by the test.
type outboxTest struct {
	t   *testing.T
	o   *Outbox
	now time.Time
	// opened counts the times the file was read from the archive, which is how often it was handed over.
	opened int
}

func newOutbox(t *testing.T) *outboxTest {
	x := &outboxTest{t: t, now: time.Now()}
	x.o = &Outbox{Folders: folders(t), Now: func() time.Time { return x.now }}
	return x
}

func (x *outboxTest) deliver() (*Receipt, error) {
	x.t.Helper()
	return x.o.Deliver(x.t.Context(), testEndpoint(), Delivery{Key: testKey, FileName: "orders 1.edi",
		Open: func(context.Context) (io.ReadCloser, error) {
			x.opened++
			return io.NopCloser(strings.NewReader("UNA:+.? '")), nil
		}})
}

func (x *outboxTest) waiting() string {
	return filepath.Join(x.o.Folders.outbox("12"), testKey[:32]+"|orders 1.edi")
}

// take is the gateway taking the file.
func (x *outboxTest) take() {
	x.t.Helper()
	if err := os.Remove(x.waiting()); err != nil {
		x.t.Fatal(err)
	}
}

func (x *outboxTest) says(fields map[string]any) {
	x.t.Helper()
	if fields["at"] == nil {
		fields["at"] = x.now.Format(time.RFC3339Nano)
	}
	writeJSON(x.t, x.o.Folders.outcome(testKey[:32]), fields)
}

func (x *outboxTest) busy(when string) {
	x.t.Helper()
	receipt, err := x.deliver()
	if receipt != nil || !errors.Is(err, jobs.ErrBusy) {
		x.t.Fatalf("%s: %+v, %v; want the delivery to wait", when, receipt, err)
	}
	if wait, ok := retry.AfterOf(err); !ok || wait < firstLook || wait > lookAtMost {
		x.t.Errorf("%s: next look in %v", when, wait)
	}
}

func TestADeliveryIsHandedOverOnceAndEndsWithItsReceipt(t *testing.T) {
	x := newOutbox(t)
	x.busy("handed over")
	if b, err := os.ReadFile(x.waiting()); err != nil || string(b) != "UNA:+.? '" {
		t.Fatalf("in the outbox: %q, %v", b, err)
	}
	x.busy("the gateway has not looked yet")
	x.take()
	x.busy("between the outbox and the first word of the gateway")
	x.says(map[string]any{"step": "msg_send_start", "outcome": nil})
	x.busy("being sent")
	at := x.now.Add(-time.Second).UTC()
	x.says(map[string]any{"step": "msg_sent_mdn_received_ok", "outcome": "delivered", "messageId": "<" + testKey[:32] + "@libredi>",
		"disposition": "automatic-action/MDN-sent-automatically; processed", "mic": "abc=, sha-256", "at": at.Format(time.RFC3339Nano)})
	// The replica that stops before it says so to the queue: the job comes back, and nothing is sent again.
	for range 2 {
		receipt, err := x.deliver()
		if err != nil || receipt.MIC != "abc=, sha-256" || receipt.MessageID != "<"+testKey[:32]+"@libredi>" || !receipt.At.Equal(at) {
			t.Fatalf("receipt %+v, %v", receipt, err)
		}
	}
	if x.opened != 1 || exists(x.waiting()) {
		t.Errorf("handed over %d times", x.opened)
	}
}

func TestAnAttemptThatFailedSaysWhyAndTheNextOneStartsAgain(t *testing.T) {
	const processed = "automatic-action/MDN-sent-automatically; processed"
	for name, c := range map[string]struct {
		outcome map[string]any
		relayed string
		want    error
		text    string
		forGood bool
	}{
		"refused, and would be again":     {map[string]any{"disposition": processed + "/error: decryption-failed"}, "done", ErrRefused, "decryption-failed", true},
		"refused this time":               {map[string]any{"disposition": processed + "/Error: unexpected-processing-error"}, "done", ErrRefused, "unexpected-processing-error", false},
		"failed":                          {map[string]any{"disposition": "automatic-action/MDN-sent-automatically; failed/Failure: unsupported format"}, "done", ErrRefused, "unsupported format", true},
		"refused in words of its own":     {map[string]any{"disposition": processed + "/error: call Bob on 555-0100"}, "done", ErrRefused, "a reason of its own", false},
		"a receipt that is not signed":    {map[string]any{"disposition": processed, "receiptProblem": "it is not signed"}, "done", ErrReceipt, "it is not signed", false},
		"another MIC":                     {map[string]any{"disposition": processed, "mic": "x"}, "done", ErrReceipt, "MIC", false},
		"a receipt that does not read":    {map[string]any{"step": "msg_sent_mdn_processing_error"}, "done", ErrReceipt, "", false},
		"no receipt":                      {map[string]any{"step": "mdn_asyn_receive_fail"}, "done", ErrNoReceipt, "", false},
		"a destination that is forbidden": {map[string]any{"step": "msg_send_fail"}, "forbidden destination", egress.ErrForbidden, "", true},
		"a certificate not trusted":       {map[string]any{"step": "msg_send_fail"}, "certificate not trusted", ErrUntrusted, "", false},
		"an HTTP error":                   {map[string]any{"step": "msg_send_fail"}, "HTTP 503", ErrAnswer, "HTTP 503", false},
		"nobody there":                    {map[string]any{"step": "msg_send_exception"}, "not reachable", ErrUnreachable, "", false},
		"cut off":                         {map[string]any{"outcome": "interrupted", "step": "msg_send_start"}, "", ErrInterrupted, "", false},
	} {
		t.Run(name, func(t *testing.T) {
			x := newOutbox(t)
			x.busy("handed over")
			x.take()
			if c.outcome["outcome"] == nil {
				c.outcome["outcome"] = "failed"
			}
			if c.relayed != "" {
				writeFile(t, filepath.Join(x.o.Folders.relayed(), testKey[:32]), []byte(c.relayed))
			}
			x.says(c.outcome)
			_, err := x.deliver()
			if !errors.Is(err, c.want) || !strings.Contains(err.Error(), c.text) || retry.IsPermanent(err) != c.forGood || errors.Is(err, jobs.ErrBusy) {
				t.Fatalf("error %v (for good: %v), want %v with %q (for good: %v)", err, retry.IsPermanent(err), c.want, c.text, c.forGood)
			}
			if strings.Contains(err.Error(), "555-0100") {
				t.Error("the partner's words are in the error")
			}
			x.busy("the next attempt")
			if x.opened != 2 || !exists(x.waiting()) {
				t.Errorf("handed over %d times, want the file there again", x.opened)
			}
		})
	}
}

func TestAWarningIsAMessageTaken(t *testing.T) {
	for disposition, want := range map[string]bool{
		"automatic-action/MDN-sent-automatically; processed":                             false,
		"automatic-action/MDN-sent-automatically; processed/warning: duplicate-document": false,
		"automatic-action/MDN-sent-automatically;processed/Error:authentication-failed":  true,
		"manual-action/MDN-sent-manually; failed":                                        true,
		"automatic-action/MDN-sent-automatically; deleted":                               true,
		"": false,
	} {
		if _, refused := negative(disposition); refused != want {
			t.Errorf("%q refused: %v", disposition, refused)
		}
	}
}

// A gateway that is down takes nothing: the file is taken back, and the attempt counts, so that a
// person sees the delivery in the end.
func TestAFileTheGatewayDoesNotTakeIsTakenBack(t *testing.T) {
	x := newOutbox(t)
	x.busy("handed over")
	x.now = x.now.Add(DefaultGatewayWait - time.Minute)
	x.busy("not for long")
	x.now = x.now.Add(2 * time.Minute)
	if _, err := x.deliver(); !errors.Is(err, ErrInterrupted) || retry.IsPermanent(err) {
		t.Fatalf("error %v", err)
	}
	if exists(x.waiting()) {
		t.Error("the file stays in the outbox: the gateway would send it while the next attempt hands it over")
	}
	if x.o.Knows(testKey) {
		t.Error("the delivery is still under way: it would go on although its endpoint was switched off")
	}
	x.busy("the next attempt")
	if x.opened != 2 {
		t.Errorf("handed over %d times", x.opened)
	}
}

func TestAGatewayThatSaysNothingMoreIsNotWaitedForForever(t *testing.T) {
	x := newOutbox(t)
	x.busy("handed over")
	x.take()
	x.says(map[string]any{"step": "msg_sent_await_async_mdn_response"})
	x.now = x.now.Add(DefaultReceiptWait - time.Minute)
	x.busy("a receipt may take an hour")
	x.now = x.now.Add(2 * time.Minute)
	if _, err := x.deliver(); !errors.Is(err, ErrInterrupted) {
		t.Fatalf("error %v", err)
	}
	// Taken, then stopped before it wrote a word: handed over again once the mark is old.
	y := newOutbox(t)
	y.busy("handed over")
	y.take()
	y.now = y.now.Add(takenFor + time.Second)
	y.busy("again")
	if y.opened != 2 {
		t.Errorf("handed over %d times", y.opened)
	}
}

func TestAnArchiveThatDoesNotAnswerLeavesNothing(t *testing.T) {
	o := &Outbox{Folders: folders(t)}
	gone := errors.New("the archive does not answer")
	_, err := o.Deliver(t.Context(), testEndpoint(), Delivery{Key: testKey, FileName: "a.edi",
		Open: func(context.Context) (io.ReadCloser, error) { return nil, gone }})
	if !errors.Is(err, gone) {
		t.Fatalf("error %v", err)
	}
	// Half a file: the reading fails on the way.
	_, err = o.Deliver(t.Context(), testEndpoint(), Delivery{Key: testKey, FileName: "a.edi",
		Open: func(context.Context) (io.ReadCloser, error) {
			return io.NopCloser(io.MultiReader(strings.NewReader("UNB"), &failing{gone})), nil
		}})
	if !errors.Is(err, gone) {
		t.Fatalf("error %v", err)
	}
	if left := listed(t, o.Folders.outbox("12")); len(left) != 0 {
		t.Errorf("in the outbox: %v", left)
	}
}

type failing struct{ err error }

func (f *failing) Read([]byte) (int, error) { return 0, f.err }

// The gateway writes the file of a delivery before it does anything with it: no step, no time.
func TestADeliveryTheGatewayHasJustTakenIsNotAnInterruptedOne(t *testing.T) {
	x := newOutbox(t)
	x.busy("handed over")
	x.take()
	writeJSON(t, x.o.Folders.outcome(testKey[:32]), map[string]any{"outcome": nil, "endpoint": "7"})
	x.busy("taken")
	x.now = x.now.Add(DefaultReceiptWait + time.Minute)
	if _, err := x.deliver(); !errors.Is(err, ErrInterrupted) {
		t.Errorf("a gateway that says nothing more: %v, want ErrInterrupted", err)
	}
}

// What the gateway could not even begin is ours to put right, not the partner's.
func TestAFailureBeforeTheFirstStepIsTheConfigurations(t *testing.T) {
	x := newOutbox(t)
	x.busy("handed over")
	x.take()
	x.says(map[string]any{"outcome": "failed", "detail": "no partner of the configuration is sent the files of endpoint 7"})
	_, err := x.deliver()
	if !errors.Is(err, ErrNotReady) || !strings.Contains(err.Error(), "no partner of the configuration") {
		t.Errorf("got %v, want ErrNotReady with the gateway's words", err)
	}
}

// A queue gives a job again when the first replica takes too long: one of them hands the file over, also
// when one that stopped before had left its mark.
func TestReplicasHandAFileOverOnce(t *testing.T) {
	for round := range 20 {
		f := folders(t)
		if mark := filepath.Join(f.outcomes(), testKey[:32]+".handed"); round%2 == 1 {
			writeFile(t, mark, nil)
			age(t, mark, time.Now().Add(-takenFor-time.Minute))
		}
		var opened atomic.Int32
		var wg sync.WaitGroup
		start := make(chan struct{})
		for range 8 {
			o := &Outbox{Folders: f}
			wg.Go(func() {
				<-start
				_, err := o.Deliver(t.Context(), testEndpoint(), Delivery{Key: testKey, FileName: "a.edi",
					Open: func(context.Context) (io.ReadCloser, error) {
						opened.Add(1)
						time.Sleep(time.Millisecond)
						return io.NopCloser(strings.NewReader("UNA")), nil
					}})
				if !errors.Is(err, jobs.ErrBusy) {
					t.Errorf("%v, want the delivery to wait", err)
				}
			})
		}
		close(start)
		wg.Wait()
		// Two may open it at the same moment after an old mark, and then one of them hands it over.
		if n := opened.Load(); n == 0 || n > 1 && round%2 == 0 {
			t.Errorf("round %d: opened %d times", round, n)
		}
		if left := listed(t, f.outbox("12")); len(left) != 1 {
			t.Errorf("round %d: in the outbox: %v", round, left)
		}
	}
}

// A replica so slow to open the file that another one took its place: the gateway has the message by then.
func TestASlowReplicaDoesNotHandOverWhatTheGatewayHas(t *testing.T) {
	x := newOutbox(t)
	slow := &Outbox{Folders: x.o.Folders}
	_, err := slow.Deliver(t.Context(), testEndpoint(), Delivery{Key: testKey, FileName: "a.edi",
		Open: func(context.Context) (io.ReadCloser, error) {
			writeJSON(t, x.o.Folders.outcome(testKey[:32]), map[string]any{"outcome": nil, "endpoint": "12"})
			return io.NopCloser(strings.NewReader("UNA")), nil
		}})
	if !errors.Is(err, jobs.ErrBusy) {
		t.Errorf("%v, want the delivery to wait", err)
	}
	if left := listed(t, x.o.Folders.outbox("12")); len(left) != 0 {
		t.Errorf("in the outbox: %v", left)
	}
}

// A partner that answers slowly, with more files for it than the gateway takes in GatewayWait: they wait
// their turn. None loses an attempt, and the folder never holds them all.
func TestTheFilesOfASlowPartnerWaitTheirTurn(t *testing.T) {
	f, now := folders(t), time.Now()
	o := &Outbox{Folders: f, Now: func() time.Time { return now }, MostWaiting: 30}
	const files = 80
	key := func(n int) string { return fmt.Sprintf("%032x", n+1) }
	done := map[string]bool{}
	var failed error
	most := 0
	for round := 0; len(done) < files && round < 2*files; round++ {
		for n := range files {
			if done[key(n)] {
				continue
			}
			receipt, err := o.Deliver(t.Context(), testEndpoint(), Delivery{Key: key(n), FileName: "invoice.edi",
				Open: func(context.Context) (io.ReadCloser, error) { return io.NopCloser(strings.NewReader("UNA")), nil }})
			switch {
			case receipt != nil:
				done[key(n)] = true
			case !errors.Is(err, jobs.ErrBusy):
				failed = errors.Join(failed, err)
			}
			if failed != nil {
				t.Fatalf("after %s: %v", now.Sub(time.Now()).Round(time.Minute), failed)
			}
		}
		// The gateway: a file every fifteen seconds, any of them, as a folder is not read in an order.
		waiting := listed(t, f.outbox("12"))
		most = max(most, len(waiting))
		for _, name := range waiting[max(0, len(waiting)-2):] {
			if err := os.Remove(filepath.Join(f.outbox("12"), name)); err != nil {
				t.Fatal(err)
			}
			writeJSON(t, f.outcome(name[:32]), map[string]any{"outcome": "delivered", "messageId": "<m>",
				"disposition": "automatic-action/MDN-sent-automatically; processed", "mic": "abc=, sha-256", "at": now})
		}
		if toSend, _ := Backlog(f, now); toSend > time.Minute {
			t.Fatalf("the gateway is said to take nothing for %s", toSend)
		}
		now = now.Add(30 * time.Second)
	}
	if len(done) != files || most > o.MostWaiting {
		t.Errorf("%d delivered of %d, %d in the outbox at most", len(done), files, most)
	}
	// The gateway stops: the next ones are taken back after GatewayWait, not before.
	if _, err := o.Deliver(t.Context(), testEndpoint(), Delivery{Key: key(files), FileName: "a.edi",
		Open: func(context.Context) (io.ReadCloser, error) { return io.NopCloser(strings.NewReader("UNA")), nil }}); !errors.Is(err, jobs.ErrBusy) {
		t.Fatal(err)
	}
	for _, c := range []struct {
		after time.Duration
		want  error
	}{{DefaultGatewayWait - 3*time.Minute, jobs.ErrBusy}, {4 * time.Minute, ErrInterrupted}} {
		now = now.Add(c.after)
		if _, err := o.Deliver(t.Context(), testEndpoint(), Delivery{Key: key(files), FileName: "a.edi"}); !errors.Is(err, c.want) {
			t.Errorf("%v, want %v", err, c.want)
		}
	}
}
