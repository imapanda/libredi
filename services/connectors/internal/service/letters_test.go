package service

import (
	"os"
	"regexp"
	"testing"

	"github.com/imapanda/libredi/services/connectors/internal/email"
	"github.com/imapanda/libredi/services/connectors/internal/jobs"
)

// scripts/dead-letters.sh never sends a mail that may have arrived with the other letters. Until the
// worker has recorded the code on the message, it knows one by the reason of its letter: these texts.
func TestTheLettersOfAnUnsureMailAreKnownByTheirReason(t *testing.T) {
	sql, err := os.ReadFile("../../../../packages/db/migrations/0052_dead_letters.sql")
	if err != nil {
		t.Fatal(err)
	}
	pattern := regexp.MustCompile(`p_reason ~ '([^']+)'`).FindSubmatch(sql)
	if pattern == nil {
		t.Fatal("api.letter_fate looks at no reason")
	}
	for _, unsure := range []error{email.ErrUnconfirmed, jobs.ErrInterrupted} {
		if !regexp.MustCompile(string(pattern[1])).MatchString(unsure.Error()) {
			t.Errorf("api.letter_fate does not know %q", unsure)
		}
		if got := classify(unsure).Code; got != "UNCONFIRMED" {
			t.Errorf("%q is %s", unsure, got)
		}
	}
}
