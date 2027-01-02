package sftpgateway

import (
	"encoding/json"
	"os"
	"path"
	"slices"
	"testing"
)

// gatewayRules is infra/sftpgo/upload-rule.json, what these tests read of it.
type gatewayRules struct {
	Actions []struct {
		Name    string `json:"name"`
		Options struct {
			HTTP struct {
				Parts []struct {
					Name, Body, Filepath string
				} `json:"parts"`
			} `json:"http_config"`
			Files struct {
				Mkdirs  []string                      `json:"mkdirs"`
				Renames []struct{ Key, Value string } `json:"renames"`
			} `json:"fs_config"`
		} `json:"options"`
	} `json:"event_actions"`
	Rules []struct {
		Name       string `json:"name"`
		Conditions struct {
			Events  []string `json:"fs_events"`
			Options struct {
				Protocols []string        `json:"protocols"`
				Paths     []pathCondition `json:"fs_paths"`
			} `json:"options"`
		} `json:"conditions"`
		Actions []struct {
			Name    string `json:"name"`
			Order   int    `json:"order"`
			Options struct {
				OnFailure     bool `json:"is_failure_action"`
				StopOnFailure bool `json:"stop_on_failure"`
			} `json:"relation_options"`
		} `json:"actions"`
	} `json:"event_rules"`
}

type pathCondition struct {
	Pattern string `json:"pattern"`
	Inverse bool   `json:"inverse_match"`
}

func readRules(t *testing.T) gatewayRules {
	t.Helper()
	content, err := os.ReadFile("../../../../infra/sftpgo/upload-rule.json")
	if err != nil {
		t.Fatal(err)
	}
	var rules gatewayRules
	if err := json.Unmarshal(content, &rules); err != nil {
		t.Fatal(err)
	}
	return rules
}

// fires is SFTPGo's own test of a path (v2.8.0, checkConditionPatterns in
// internal/common/eventmanager.go): no pattern marked inverse_match, and one of the others.
func fires(t *testing.T, conditions []pathCondition, name string) bool {
	t.Helper()
	matches, regular := false, false
	for _, c := range conditions {
		matched, err := path.Match(c.Pattern, name)
		if err != nil {
			t.Fatal(err)
		}
		if c.Inverse {
			if matched {
				return false
			}
			continue
		}
		regular = true
		matches = matches || matched
	}
	return matches || !regular
}

// The rule on uploads moves away a file whose hook call failed, so it must not fire for a file the
// hook refuses because its client will rename it: it takes what Recordable does, and nothing else.
func TestTheUploadRuleTakesWhatTheHookRecords(t *testing.T) {
	rules := readRules(t)
	paths := []string{"/in/orders.edi", "/in/ORDERS.EDI", "/in/orders", "/in/a", "/in/report.partial.edi",
		"/in/archive.tar.partition", "/in/orders.tmp ", "/in/a.fİlepart", "/in/part", "/in/tmp", "/in/filepart",
		"/in/orders.tmp", "/in/orders.edi.TMP", "/in/orders.edi.filepart", "/in/A.FILEPART", "/in/a.FilePart",
		"/in/orders.edi.part", "/in/a.Part", "/in/.orders.edi", "/in/.part", "/in/.processed/1-a.edi",
		"/in/.waiting/1-a.edi", "/in/sub/orders.edi", "/orders.edi", "/out/orders.edi"}
	for _, p := range paths {
		if got := fires(t, rules.Rules[0].Conditions.Options.Paths, p); got != Recordable(p) {
			t.Errorf("the rule fires for %q: %v, Recordable: %v", p, got, Recordable(p))
		}
	}
}

// Every rule sends the time of SFTPGo's event, and names with it the file it moves, to
// /in/.processed once recorded or to /in/.waiting otherwise: the sweeper makes the key of the hook
// from that name.
func TestTheRulesNameAFileAfterTheTimeTheySend(t *testing.T) {
	rules := readRules(t)
	actions := map[string]int{}
	for i, a := range rules.Actions {
		if _, twice := actions[a.Name]; twice {
			t.Errorf("the action %s is there twice", a.Name)
		}
		actions[a.Name] = i
	}
	for _, rule := range rules.Rules {
		var sent, processed, waited, madeWaiting bool
		last := 0
		for _, step := range rule.Actions {
			if step.Order <= last {
				t.Errorf("%s: %s is not after the one before it", rule.Name, step.Name)
			}
			last = step.Order
			i, ok := actions[step.Name]
			if !ok {
				t.Fatalf("%s: no action %s", rule.Name, step.Name)
			}
			action := rules.Actions[i]
			for n, part := range action.Options.HTTP.Parts {
				if part.Name == FieldTime {
					sent = part.Body == "{{.Timestamp}}" && n < len(action.Options.HTTP.Parts)-1 && step.Options.StopOnFailure
				}
			}
			if slices.Contains(action.Options.Files.Mkdirs, WaitingDir) {
				madeWaiting = step.Options.OnFailure
			}
			for _, r := range action.Options.Files.Renames {
				dir, name := path.Split(r.Value)
				if name != "{{.Timestamp}}-{{.ObjectName}}" && name != "{{.Timestamp}}-{{.TargetName}}" {
					t.Errorf("%s: %s names the file %q", rule.Name, step.Name, name)
				}
				if dir == WaitingDir+"/" {
					waited = step.Options.OnFailure && madeWaiting
				} else {
					processed = !step.Options.OnFailure
				}
			}
		}
		if !sent || !processed || !waited {
			t.Errorf("%s: sends the time %v, moves a recorded file %v, and another to %s %v", rule.Name, sent, processed, WaitingDir, waited)
		}
	}
}

// The sweeper's own moves, made through SFTPGo's API, are not a client's renames: without the
// protocols, the rule would post each file the sweeper moves, and move it again.
func TestTheRenameRuleIsForClientsOnly(t *testing.T) {
	rename := readRules(t).Rules[1]
	if !slices.Equal(rename.Conditions.Events, []string{"rename"}) {
		t.Fatalf("the second rule is on %v", rename.Conditions.Events)
	}
	if p := rename.Conditions.Options.Protocols; len(p) == 0 || slices.Contains(p, "HTTP") || !slices.Contains(p, "SFTP") {
		t.Errorf("it is for %v", p)
	}
}
