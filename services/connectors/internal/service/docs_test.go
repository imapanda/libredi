package service

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The examples of connectors.json in docs/ are read by the loader that reads the real one: a key
// the pages name wrong, or a setting renamed since, stops a service that someone configured from
// them. The other code blocks of the pages are checked in packages/contracts/src/docs-examples.test.ts.

var jsonBlock = regexp.MustCompile("(?ms)^ *```json\n(.*?)^ *```$")

// blocksOf returns the JSON examples of a page, each as a document: one as it is, or the members of
// an object, or the items of a list, when the page shows them without what is around.
func blocksOf(t *testing.T, page string) []any {
	t.Helper()
	text, err := os.ReadFile(filepath.Join("../../../../docs", page))
	if err != nil {
		t.Fatal(err)
	}
	var found []any
	for _, match := range jsonBlock.FindAllSubmatch(text, -1) {
		bare := strings.TrimSuffix(strings.TrimSpace(string(match[1])), ",")
		var document any
		for _, whole := range []string{bare, "[" + bare + "]", "{" + bare + "}"} {
			if err = json.Unmarshal([]byte(whole), &document); err == nil {
				break
			}
		}
		if err != nil {
			t.Fatalf("%s: not JSON: %s", page, bare)
		}
		found = append(found, document)
	}
	return found
}

// place puts an example where it goes in a whole configuration; false when it is no part of one.
func place(config map[string]any, example any) bool {
	if list, ok := example.([]any); ok {
		config["endpoints"] = list
		return true
	}
	part := example.(map[string]any)
	gateway := maps.Clone(config["sftpGateway"].(map[string]any))
	_, whole := part["archiveDir"]
	_, named := part["endpoints"].(map[string]any)
	switch {
	case whole:
		clear(config)
		maps.Copy(config, part)
	case part["kind"] != nil:
		config["endpoints"] = []any{part}
	case named || part["sweep"] != nil:
		maps.Copy(gateway, part)
		config["sftpGateway"] = gateway
	case part["intake"] != nil || part["endpoints"] != nil || part["egress"] != nil:
		maps.Copy(config, part)
	default:
		return false
	}
	return true
}

func TestTheExamplesOfThePagesLoad(t *testing.T) {
	// How many examples of each page are a part of connectors.json, at least: fewer, and the test
	// no longer finds them.
	for page, least := range map[string]int{
		"connectors.md": 4, "install.md": 2, "pilot.md": 1, "sftp-gateway.md": 1,
	} {
		t.Run(page, func(t *testing.T) {
			placed := 0
			for i, example := range blocksOf(t, page) {
				config := map[string]any{}
				// The configuration of the install guide, which the other examples add to.
				for _, base := range blocksOf(t, "install.md") {
					if place(map[string]any{"sftpGateway": map[string]any{}}, base) {
						if document, ok := base.(map[string]any); ok && document["archiveDir"] != nil {
							maps.Copy(config, document)
						}
					}
				}
				if !place(config, example) {
					continue
				}
				placed++
				written, err := json.Marshal(config)
				if err != nil {
					t.Fatal(err)
				}
				path := filepath.Join(t.TempDir(), fmt.Sprintf("connectors-%d.json", i))
				if err := os.WriteFile(path, written, 0o600); err != nil {
					t.Fatal(err)
				}
				if _, err := Load(path); err != nil {
					t.Errorf("example %d: %v\n%s", i+1, err, written)
				}
			}
			if placed < least {
				t.Errorf("%d examples of connectors.json, want %d or more", placed, least)
			}
		})
	}
}
