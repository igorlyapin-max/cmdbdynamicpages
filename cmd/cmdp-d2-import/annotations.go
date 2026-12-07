package main

import (
	"bytes"
	"fmt"
	"strings"

	"oss.terrastruct.com/d2/d2ast"
	"oss.terrastruct.com/d2/d2graph"
	"oss.terrastruct.com/d2/d2ir"
	"oss.terrastruct.com/d2/d2parser"
)

const staticDirective = "vars.data.cmdp.import.static"

var legacyStaticPath = strings.Split(staticDirective, ".")

type authoringNote struct {
	board    string
	target   string
	isClass  bool
	markdown string
	location *sourceRange
}

type authoringAnnotations struct {
	notes  []authoringNote
	static staticElementIndex
	errors []sourceError
}

func readAuthoringAnnotations(root *d2ast.Map, input []byte) authoringAnnotations {
	a := authoringAnnotations{static: make(staticElementIndex)}
	var walk func(*d2ast.Map, []d2ast.String, bool, bool)
	walk = func(m *d2ast.Map, path []d2ast.String, unsupported, inEdge bool) {
		for _, node := range m.Nodes {
			switch {
			case node.Comment != nil:
				comment := node.Comment
				a.readStaticComments(comment, input, m == root)
			case node.BlockComment != nil:
				comment := node.BlockComment
				a.readNotesComment(comment, input, path, unsupported)
			case node.MapKey != nil:
				key := node.MapKey
				childPath := path
				if key.Key != nil {
					childPath = append(path, key.Key.IDA()...)
				}
				edge := len(key.Edges) != 0
				if !unsupported && !edge && isLegacyStaticPath(childPath) {
					a.errors = append(a.errors, legacyStaticError(rangeFromD2(key.Range)))
					continue
				}
				if inEdge && len(childPath) > 0 && keyword(childPath[len(childPath)-1], "notes") && isExplicitMarkdownBlock(key, input) {
					a.problem("invalid_notes_target", "place Notes in a reusable connection class, not on an arrow", key.Range)
					continue
				}
				if !unsupported && !edge && len(childPath) >= 2 && keyword(childPath[len(childPath)-1], "notes") && isExplicitMarkdownBlock(key, input) {
					_, owner, _ := noteOwner(childPath[:len(childPath)-1])
					if owner != "" {
						a.problem("legacy_notes_property", "Notes: |md properties are no longer supported; move the block into a standalone D2 triple-quoted comment inside the owning class, node, or container", key.Range)
						continue
					}
				}
				if child, ok := key.Value.Unbox().(*d2ast.Map); ok {
					walk(child, childPath, unsupported || edge || key.Ampersand || key.NotAmpersand || key.Key != nil && key.Key.HasGlob(), inEdge || edge)
				}
			}
		}
	}
	walk(root, nil, false, false)
	return a
}

func isLegacyStaticPath(path []d2ast.String) bool {
	_, path = splitBoardPath(path)
	if len(path) < len(legacyStaticPath) {
		return false
	}
	for i, segment := range legacyStaticPath {
		if !strings.EqualFold(path[i].ScalarString(), segment) {
			return false
		}
	}
	return true
}

func legacyStaticError(location *sourceRange) sourceError {
	return sourceError{
		Code:    "legacy_static_elements",
		Message: "active vars.data.cmdp.import.static is no longer supported; use a standalone root comment #vars.data.cmdp.import.static.<id>: true",
		Range:   location,
	}
}

func isExplicitMarkdownBlock(key *d2ast.Key, input []byte) bool {
	block, ok := key.Value.Unbox().(*d2ast.BlockString)
	if !ok || block.Tag != "md" || block.Quote != "" {
		return false
	}
	// D2 sets Tag to md even when the source has no explicit tag.
	start := block.Range.Start.Byte
	return start >= 0 && start < len(input) && bytes.HasPrefix(input[start:], []byte("|md"))
}

func (a *authoringAnnotations) readNotesComment(comment *d2ast.BlockComment, input []byte, path []d2ast.String, unsupported bool) {
	lines := strings.Split(strings.TrimSpace(strings.ReplaceAll(comment.Value, "\r\n", "\n")), "\n")
	name, rest, _ := strings.Cut(strings.TrimSpace(lines[0]), ":")
	fence := strings.TrimSpace(rest)
	if strings.EqualFold(name, "Notes") && strings.HasPrefix(fence, "|") {
		if !standaloneComment(input, comment.Range) || len(lines) < 3 || fence != "|md" || strings.TrimSpace(lines[len(lines)-1]) != "|" {
			a.problem("invalid_notes_comment", "use a standalone D2 triple-quoted comment with Notes: |md on its first line and | on its last line", comment.Range)
			return
		}
		body := strings.TrimSpace(strings.Join(lines[1:len(lines)-1], "\n"))
		board, target, isClass := noteOwner(path)
		if unsupported || target == "" {
			a.problem("invalid_notes_target", "place the Notes comment directly inside a declared class, node, or container", comment.Range)
			return
		}
		if body == "" {
			a.problem("invalid_notes_comment", "Notes: |md must contain Markdown before its closing |", comment.Range)
			return
		}
		a.notes = append(a.notes, authoringNote{board: board, target: target, isClass: isClass, markdown: body, location: rangeFromD2(comment.Range)})
	}
}

func (a *authoringAnnotations) readStaticComments(comment *d2ast.Comment, input []byte, root bool) {
	if !strings.Contains(comment.Value, staticDirective) {
		return
	}
	// The pinned parser groups consecutive # lines into a single AST comment.
	location := comment.Range
	var rawLines [][]byte
	if location.Start.Byte >= 0 && location.Start.Byte <= location.End.Byte && location.End.Byte <= len(input) {
		rawLines = bytes.Split(input[location.Start.Byte:location.End.Byte], []byte{'\n'})
	}
	start := location.Start
	for i, line := range strings.Split(comment.Value, "\n") {
		lineLocation := location
		if i < len(rawLines) {
			raw := rawLines[i]
			if hash := bytes.IndexByte(raw, '#'); hash >= 0 {
				lineLocation.Start = d2ast.Position{Line: start.Line, Column: start.Column + hash, Byte: start.Byte + hash}
				lineLocation.End = d2ast.Position{Line: start.Line, Column: start.Column + len(raw), Byte: start.Byte + len(raw)}
			}
			start = d2ast.Position{Line: start.Line + 1, Byte: start.Byte + len(raw) + 1}
		}
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, staticDirective+".") && line != staticDirective && !strings.HasPrefix(line, staticDirective+":") {
			continue
		}
		if !root || !standaloneComment(input, lineLocation) {
			a.problem("invalid_static_element", "use a standalone root comment #vars.data.cmdp.import.static.<id>: true", lineLocation)
			continue
		}
		a.readStaticDirective(line, lineLocation)
	}
}

func (a *authoringAnnotations) readStaticDirective(line string, location d2ast.Range) {
	// Parse the directive with D2 as well, so quoted IDs and dotted paths have
	// exactly the same meaning as in the graph and no trailing code is accepted.
	m, err := d2parser.Parse(sourcePath, strings.NewReader(line), nil)
	var id string
	if err == nil && len(m.Nodes) == 1 {
		key := m.Nodes[0].MapKey
		if key != nil && key.Key != nil && len(key.Edges) == 0 && !key.Ampersand && !key.NotAmpersand && !key.Key.HasGlob() &&
			len(key.Key.Path) > len(legacyStaticPath) && key.Primary.Unbox() == nil && key.Range.End.Byte == len(line) {
			id = strings.Join(d2graph.Key(key.Key)[len(legacyStaticPath):], ".")
			if enabled, ok := key.Value.Unbox().(*d2ast.Boolean); ok && enabled.Value && line[enabled.Range.Start.Byte:] == "true" {
				if _, exists := a.static[id]; exists {
					a.problem("duplicate_static_element", fmt.Sprintf("static D2 element %q is already declared; keep one root directive", id), location)
					return
				}
				a.static[id] = staticElementEntry{Range: rangeFromD2(location)}
				return
			}
		}
	}
	message := "invalid static directive"
	if id != "" {
		message += fmt.Sprintf(" for D2 element %q", id)
	}
	a.problem("invalid_static_element", message+"; use #vars.data.cmdp.import.static.<id>: true with unquoted true", location)
}

func standaloneComment(input []byte, location d2ast.Range) bool {
	start, end := location.Start.Byte, location.End.Byte
	if start < 0 || end < start || end > len(input) {
		return false
	}
	prefix := input[bytes.LastIndexByte(input[:start], '\n')+1 : start]
	suffix := input[end:]
	if newline := bytes.IndexByte(suffix, '\n'); newline >= 0 {
		suffix = suffix[:newline]
	}
	return len(bytes.TrimSpace(prefix)) == 0 && len(bytes.TrimSpace(suffix)) == 0
}

func keyword(part d2ast.String, name string) bool {
	return part.IsUnquoted() && strings.EqualFold(part.ScalarString(), name)
}

func splitBoardPath(path []d2ast.String) (string, []d2ast.String) {
	var board []string
	for len(path) >= 2 {
		kind := strings.ToLower(path[0].ScalarString())
		if !path[0].IsUnquoted() || kind != "layers" && kind != "scenarios" && kind != "steps" {
			break
		}
		board = append(board, kind, path[1].ScalarString())
		path = path[2:]
	}
	return strings.Join(board, "."), path
}

func noteOwner(path []d2ast.String) (board, target string, isClass bool) {
	board, path = splitBoardPath(path)
	if len(path) == 0 {
		return board, "", false
	}
	if keyword(path[0], "classes") {
		if len(path) == 2 && board == "" {
			return board, path[1].ScalarString(), true
		}
		return board, "", false
	}
	for _, part := range path {
		name := strings.ToLower(part.ScalarString())
		_, reserved := d2ast.ReservedKeywords[name]
		if part.IsUnquoted() && (reserved || name == "_" || name == "layers" || name == "scenarios" || name == "steps") {
			return board, "", false
		}
	}
	return board, strings.Join(d2graph.Key(d2ast.MakeKeyPathString(path)), "."), false
}

func (a *authoringAnnotations) problem(code, message string, location d2ast.Range) {
	a.errors = append(a.errors, sourceError{Code: code, Message: message, Range: rangeFromD2(location)})
}

func (a *authoringAnnotations) resolveNotes(ir *d2ir.Map, visits []graphVisit, onResolved func(authoringNote, string)) (map[string]string, map[string]string) {
	classNotes := make(map[string]string)
	objectNotes := make(map[string]string)
	objects := make(map[string]string)
	if len(a.notes) == 0 {
		return classNotes, objectNotes
	}
	for _, visit := range visits {
		for _, object := range visit.graph.Objects {
			id := elementID(visit.board, object.AbsID())
			objects[strings.ToLower(id)] = id
		}
	}
	classes := ir.GetField(d2ast.FlatUnquotedString("classes"))
	for _, note := range a.notes {
		notes := objectNotes
		id := objects[strings.ToLower(elementID(note.board, note.target))]
		if note.isClass {
			notes = classNotes
			if classes != nil && classes.Map() != nil {
				if class := classes.Map().GetField(d2ast.RawString(note.target, true)); class != nil {
					id = class.Name.ScalarString()
				}
			}
		}
		switch {
		case id == "":
			a.errors = append(a.errors, sourceError{Code: "invalid_notes_target", Message: fmt.Sprintf("Notes target %q must be a declared class, node, or container", note.target), Range: note.location})
		case notes[id] != "":
			a.errors = append(a.errors, sourceError{Code: "duplicate_notes", Message: fmt.Sprintf("Notes target %q has multiple comments; keep one Notes comment", id), Range: note.location})
		default:
			notes[id] = note.markdown
			if onResolved != nil {
				onResolved(note, id)
			}
		}
	}
	return classNotes, objectNotes
}
