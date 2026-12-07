package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestNotesDiagnosticsCLIReportsCanonicalOwnersAndByteSpans(t *testing.T) {
	const comment = "\"\"\"\r\n  Notes: |md\r\n    binding-result: \u0421\u0435\u0442\u044c \U0001f4cd\r\n  |\r\n  \"\"\""
	source := "# \u0421\u0445\u0435\u043c\u0430 \U0001f4cd\r\nclasses: { item: {\r\n  " + comment + "\r\n} }\r\n" +
		"outer: { \"child.one\": {\r\n  class: item\r\n  " + comment + "\r\n} }\r\n"
	var stdout bytes.Buffer
	if code := runCLI([]string{"--notes-diagnostics"}, strings.NewReader(source), &stdout); code != 0 {
		t.Fatalf("exit code = %d", code)
	}
	var got notesDiagnostics
	if err := json.Unmarshal(stdout.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Version != 1 || got.Source.Parser != "d2-v0.7.1" || got.Source.Bytes != len(source) ||
		got.Source.SHA256 != fmt.Sprintf("%x", sha256.Sum256([]byte(source))) || len(got.Source.Errors) != 0 {
		t.Fatalf("unexpected diagnostics: %#v", got)
	}
	if len(got.Notes) != 2 || got.Notes[0].OwnerKind != "class" || got.Notes[0].OwnerID != "item" ||
		got.Notes[1].OwnerKind != "object" || got.Notes[1].OwnerID != `outer."child.one"` {
		t.Fatalf("unexpected Notes owners: %#v", got.Notes)
	}
	for _, note := range got.Notes {
		if source[note.Comment.Start:note.Comment.End] != comment ||
			source[note.Body.Start:note.Body.End] != "    binding-result: \u0421\u0435\u0442\u044c \U0001f4cd\r\n" {
			t.Fatalf("incorrect UTF-8 byte spans: %#v", note)
		}
	}
	for _, key := range []string{`"elements"`, `"classes"`, `"template"`} {
		if strings.Contains(stdout.String(), key) {
			t.Fatalf("diagnostics included IR key %s", key)
		}
	}
	stdout.Reset()
	runCLI(nil, strings.NewReader(source), &stdout)
	var normal importResult
	if err := json.Unmarshal(stdout.Bytes(), &normal); err != nil {
		t.Fatal(err)
	}
	if normal.Version != 4 || len(normal.Source.Errors) != 0 || len(normal.Elements.Nodes) == 0 ||
		strings.Contains(stdout.String(), "notesDiagnosticsVersion") {
		t.Fatalf("normal import response changed: %s", stdout.String())
	}
}

func TestNotesDiagnosticsRejectsInvalidSourcesWithoutPartialNotes(t *testing.T) {
	const note = "\n  \"\"\"\n  Notes: |md\n    binding-result: items\n  |\n  \"\"\"\n"
	for _, tc := range []struct{ source, code string }{
		{"ok: {" + note + "}\na: { style: {" + note + "} }", "invalid_notes_target"},
		{"a -> b: { source-arrowhead: {" + note + "} }", "invalid_notes_target"},
		{"item: {" + note + "}\nItem: {" + note + "}", "duplicate_notes"},
		{"a: {", "parse_error"},
		{"\xff", "invalid_encoding"},
	} {
		t.Run(tc.code, func(t *testing.T) {
			result := inspectNotes([]byte(tc.source), 50)
			if len(result.Notes) != 0 || len(result.Source.Errors) == 0 || result.Source.Errors[0].Code != tc.code {
				t.Fatalf("unexpected diagnostics: %#v", result)
			}
		})
	}
}
