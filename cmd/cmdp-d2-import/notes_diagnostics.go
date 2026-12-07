package main

import (
	"bytes"
	"unicode/utf8"
)

type byteSpan struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

type noteDiagnostic struct {
	OwnerKind string   `json:"ownerKind"`
	OwnerID   string   `json:"ownerId"`
	Comment   byteSpan `json:"comment"`
	Body      byteSpan `json:"body"`
}

type notesDiagnostics struct {
	Version int              `json:"notesDiagnosticsVersion"`
	Source  sourceInfo       `json:"source"`
	Notes   []noteDiagnostic `json:"notes"`
}

func newNotesDiagnostics(source sourceInfo) notesDiagnostics {
	return notesDiagnostics{Version: 1, Source: source, Notes: make([]noteDiagnostic, 0)}
}

func inspectNotes(input []byte, maxElements int) notesDiagnostics {
	if !utf8.Valid(input) {
		result := newNotesDiagnostics(newImportResult(input).Source)
		result.Source.Errors = append(result.Source.Errors, sourceError{Code: "invalid_encoding", Message: "Notes diagnostics requires UTF-8 D2"})
		return result
	}
	notes := make([]noteDiagnostic, 0)
	var spanError *sourceRange
	result := importD2WithNotes(input, maxElements, func(note authoringNote, id string) {
		comment := byteSpan{Start: note.location.Start.Byte, End: note.location.End.Byte}
		body, ok := noteBodySpan(input, comment)
		if !ok {
			spanError = note.location
			return
		}
		kind := "object"
		if note.isClass {
			kind = "class"
		}
		notes = append(notes, noteDiagnostic{OwnerKind: kind, OwnerID: id, Comment: comment, Body: body})
	})
	diagnostics := newNotesDiagnostics(result.Source)
	if spanError != nil {
		diagnostics.Source.Errors = append(diagnostics.Source.Errors, sourceError{
			Code: "invalid_notes_span", Message: "could not locate the verified Notes Markdown body", Range: spanError,
		})
	}
	if len(diagnostics.Source.Errors) == 0 {
		diagnostics.Notes = notes
	}
	return diagnostics
}

// Only locate Markdown within a block comment already validated and resolved by
// the importer. Keep original line endings and indentation for byte-level edits.
func noteBodySpan(input []byte, comment byteSpan) (byteSpan, bool) {
	const fence = `"""`
	if comment.Start < 0 || comment.End > len(input) || comment.End-comment.Start < 2*len(fence) {
		return byteSpan{}, false
	}
	raw := input[comment.Start:comment.End]
	if !bytes.HasPrefix(raw, []byte(fence)) || !bytes.HasSuffix(raw, []byte(fence)) {
		return byteSpan{}, false
	}
	start := comment.Start + len(fence)
	end := comment.End - len(fence)
	headerEnd, footerStart := -1, -1
	for line := range bytes.SplitSeq(input[start:end], []byte{'\n'}) {
		if len(bytes.TrimSpace(line)) != 0 {
			if headerEnd < 0 {
				headerEnd = start + len(line) + 1
			}
			footerStart = start
		}
		start += len(line) + 1
	}
	return byteSpan{Start: headerEnd, End: footerStart}, headerEnd >= 0 && headerEnd < footerStart
}
