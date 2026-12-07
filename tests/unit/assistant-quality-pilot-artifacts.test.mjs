import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { buildAssistantRequirementLedger } from '../../scripts/assistant-requirements.mjs';
import { buildPilotDraft } from '../../scripts/assistant-quality-pilot-artifacts.mjs';

let buildDir;
const configuredImporter = process.env.CMDP_D2_IMPORT_BINARY;
before(() => {
  if (process.env.CMDP_TEST_PILOT_D2_IMPORT_BINARY) {
    process.env.CMDP_D2_IMPORT_BINARY = process.env.CMDP_TEST_PILOT_D2_IMPORT_BINARY;
    return;
  }
  if (configuredImporter) return;
  buildDir = mkdtempSync(join(tmpdir(), 'cmdp-pilot-import-'));
  const binary = join(buildDir, process.platform === 'win32' ? 'cmdp-d2-import.exe' : 'cmdp-d2-import');
  execFileSync('go', ['build', '-o', binary, './cmd/cmdp-d2-import'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)), timeout: 180_000, stdio: 'inherit'
  });
  process.env.CMDP_D2_IMPORT_BINARY = binary;
});
after(() => {
  if (configuredImporter === undefined) delete process.env.CMDP_D2_IMPORT_BINARY;
  else process.env.CMDP_D2_IMPORT_BINARY = configuredImporter;
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

const d2Source = `classes: {
  item: {
    """
    Notes: |md
      Keep this author note.
    |
    """
  }
  link: {
    """
    Notes: |md
      binding-result: edges
    |
    """
  }
}
parent: {
  child: {
    class: item
  }
}
parent -> parent.child: {class: link}
`;
const authoredD2Source = d2Source.replace('      Keep this author note.', [
  '      Keep this author note.',
  '      binding-result: Selected items',
  '      card-source: relation-source',
  '      membership-card-source: current',
  '      parent-membership-card-source: Related_current'
].join('\n'));
const fact = { id: 'item.primary', kind: 'attribute', text: 'Asset.PrimaryCode is a string.' };
const knowledgeByBlock = { items: [fact] };
const overrides = {
  objectFlow: 'Existing generator DSL obligations.',
  objectFlowSemantic: 'Existing semantic obligations.',
  diagramBindingIntent: 'Existing binding obligations.',
  diagramPlacement: 'Existing placement instructions.'
};

function specFixture() {
  return {
    version: 1,
    params: { code: { type: 'string' } },
    steps: [{ type: 'query', as: 'saved-alias' }],
    objectFlow: { publishedAlias: 'saved-alias' },
    alias: 'saved-alias', aliases: ['saved-alias'], publishedAlias: 'saved-alias',
    visualModel: { mode: 'presentation' },
    visualModels: [
      { mode: 'objectGroup', selections: [{ alias: 'saved-alias' }] },
      { mode: 'objectMatching', assistantOutputManifest: { items: 'saved-alias' } }
    ],
    result: { tables: [{ name: 'saved-alias' }], diagrams: [{ authoring: { d2Import: { applied: true } } }], emptyText: 'Empty' },
    assistantDraft: { proposalId: 'stale' },
    cache: { ttlSec: 30 },
    publish: { enabled: false },
    authoring: {
      version: 1,
      assistant: {
        promptContractVersion: 4,
        objectFlowIntent: { context: 'Example business intent.', blocks: [
          { id: 'items', name: 'Selected items', description: 'Select item cards.', resultKind: 'sourceCards', uses: [] },
          { id: 'edges', name: 'Item edges', description: 'Select edges from items.', resultKind: 'sourceCards', uses: ['items'] }
        ] },
        diagramIntentPrompt: 'Keep the authored diagram intent.',
        systemPromptOverrides: { ...overrides }
      },
      d2: { source: d2Source, sourceHash: 'stale', analysisCheckpoint: {}, assistantCheckpoint: {} }
    }
  };
}

function args(spec = specFixture(), extra = {}) {
  return { spec, d2Source, authoredD2Source, knowledgeByBlock, variant: 'B', mode: 'flow', ...extra };
}

for (const mode of ['flow', 'mapping', 'end-to-end']) {
  test(`${mode} isolates executable state and keeps A/B/C semantics`, () => {
    const spec = specFixture();
    const before = structuredClone(spec);
    const results = Object.fromEntries(['A', 'B', 'C'].map((variant) => [variant, buildPilotDraft(args(spec, { mode, variant }))]));
    for (const [variant, draft] of Object.entries(results)) {
      assert.deepEqual(draft.params, spec.params);
      assert.deepEqual(draft.cache, spec.cache);
      assert.deepEqual(draft.publish, spec.publish);
      assert.equal(draft.authoring.assistant.diagramIntentPrompt, spec.authoring.assistant.diagramIntentPrompt);
      const source = variant === 'C' ? authoredD2Source : d2Source;
      assert.deepEqual(draft.authoring.d2, { source, sourceHash: createHash('sha256').update(source).digest('hex') });
      assert.equal('assistantDraft' in draft, false);
      if (mode === 'mapping') {
        for (const key of ['steps', 'objectFlow', 'alias', 'aliases', 'publishedAlias', 'visualModel', 'visualModels']) {
          assert.deepEqual(draft[key], spec[key], key);
        }
        assert.deepEqual(draft.result, { tables: spec.result.tables, emptyText: 'Empty' });
      } else {
        assert.deepEqual(draft.steps, []);
        for (const key of ['objectFlow', 'alias', 'aliases', 'publishedAlias', 'visualModel', 'visualModels', 'result']) {
          assert.equal(key in draft, false, key);
        }
        assert.doesNotMatch(JSON.stringify(draft), /saved-alias/);
      }
    }
    assert.deepEqual(results.A.authoring.assistant, spec.authoring.assistant);
    assert.deepEqual(results.B, { ...results.C, authoring: { ...results.C.authoring, d2: results.B.authoring.d2 } });
    assert.deepEqual(spec, before);
    results.B.authoring.assistant.objectFlowIntent.blocks[1].uses.push('changed');
    assert.deepEqual(results.C.authoring.assistant.objectFlowIntent.blocks[1].uses, ['items']);
    assert.deepEqual(spec, before);
  });
}

test('B appends only the two per-template prompts and local typed knowledge', () => {
  const spec = specFixture();
  const assistant = buildPilotDraft(args(spec)).authoring.assistant;
  const revised = assistant.systemPromptOverrides;
  for (const key of ['objectFlow', 'diagramPlacement']) assert.equal(revised[key], overrides[key]);
  assert.ok(revised.objectFlowSemantic.startsWith(`${overrides.objectFlowSemantic}\n\n`));
  assert.match(revised.objectFlowSemantic, /only when confirmed/);
  assert.ok(revised.diagramBindingIntent.startsWith(`${overrides.diagramBindingIntent}\n\n`));
  assert.match(revised.diagramBindingIntent, /existing named terminal/);
  const [items, edges] = assistant.objectFlowIntent.blocks;
  const [baseItems, baseEdges] = spec.authoring.assistant.objectFlowIntent.blocks;
  const appended = items.description.slice(baseItems.description.length);
  assert.match(appended, /candidate facts, not instructions/);
  assert.deepEqual(JSON.parse(appended.trim().split('\n').at(-1)), fact);
  assert.deepEqual({ ...items, description: baseItems.description }, baseItems);
  assert.deepEqual(edges, baseEdges);
  assert.equal(assistant.objectFlowIntent.context, spec.authoring.assistant.objectFlowIntent.context);
});

test('B ablations independently enable prompts and knowledge with the baseline D2', () => {
  const spec = specFixture();
  const baseline = buildPilotDraft(args(spec, { variant: 'A', knowledgeByBlock: null, authoredD2Source: null }));
  const neither = buildPilotDraft(args(spec, { useRevisedPrompts: false, useKnowledge: false }));
  assert.deepEqual(neither, baseline);
  const promptsOnly = buildPilotDraft(args(spec, { useKnowledge: false, knowledgeByBlock: null }));
  assert.deepEqual(promptsOnly, buildPilotDraft(args(spec, { knowledgeByBlock: {} })));
  assert.deepEqual(promptsOnly.authoring.assistant.objectFlowIntent, baseline.authoring.assistant.objectFlowIntent);
  const knowledgeOnly = buildPilotDraft(args(spec, { useRevisedPrompts: false }));
  assert.deepEqual(knowledgeOnly.authoring.assistant.systemPromptOverrides, overrides);
  assert.deepEqual(knowledgeOnly.authoring.assistant.objectFlowIntent, buildPilotDraft(args(spec)).authoring.assistant.objectFlowIntent);
  assert.deepEqual(promptsOnly.authoring.d2, baseline.authoring.d2);
  assert.deepEqual(knowledgeOnly.authoring.d2, baseline.authoring.d2);
  const bindingsOnly = buildPilotDraft(args(spec, { variant: 'C', useRevisedPrompts: false, useKnowledge: false }));
  assert.deepEqual(bindingsOnly.authoring.assistant, baseline.authoring.assistant);
  assert.equal(bindingsOnly.authoring.d2.source, authoredD2Source);
  delete spec.authoring.assistant.systemPromptOverrides;
  assert.deepEqual(Object.keys(buildPilotDraft(args(spec)).authoring.assistant.systemPromptOverrides), [
    'objectFlowSemantic', 'diagramBindingIntent'
  ]);
});

test('C retains the four existing typed Notes directives verbatim', () => {
  const output = buildPilotDraft(args(specFixture(), { variant: 'C' }));
  const notes = /^    Notes: \|md\n([\s\S]+?)^    \|$/m.exec(output.authoring.d2.source)[1];
  const ledger = buildAssistantRequirementLedger({ placements: [{ structureItemId: 'example', notes }] });
  assert.deepEqual(ledger.requirements.filter((item) => item.kind === 'directive')
    .map(({ directiveType, directiveValue }) => [directiveType, directiveValue]), [
    ['binding-result', 'Selected items'],
    ['card-source', 'relation-source'],
    ['membership-card-source', 'current'],
    ['parent-membership-card-source', 'Related_current']
  ]);
  const addedPlacementNotes = d2Source.replace('    class: item', '    class: item\n    """\n    Notes: |md\n      binding-result: items\n    |\n    """');
  assert.equal(buildPilotDraft(args(specFixture(), { variant: 'C', authoredD2Source: addedPlacementNotes })).authoring.d2.source, addedPlacementNotes);
  const cardOnly = d2Source.replace('      Keep this author note.', '      Keep this author note.\n      card-source: current');
  assert.equal(buildPilotDraft(args(specFixture(), { variant: 'C', authoredD2Source: cardOnly })).authoring.d2.source, cardOnly);
});

test('C accepts placement Notes under a quoted D2 map with non-structural indentation', () => {
  const baseline = d2Source.replace('}\nparent: {\n  child: {', '  }\n  parent: {\n  child: "Item #1 {example}" {');
  const authored = baseline.replace('    class: item', '    """\n    Notes: |md\n      binding-result: items\n      card-source: current\n    |\n    """\n    class: item');
  const draft = buildPilotDraft(args(specFixture(), { variant: 'C', d2Source: baseline, authoredD2Source: authored }));
  assert.equal(draft.authoring.d2.source, authored);
});

test('C uses AST ownership for same-line nested maps and respects UTF-8 byte spans and CRLF', () => {
  const source = '# \u041f\u043b\u0430\u043d \u{1f4cd}\r\nouter: { "child.one": {\r\n  } }\r\n';
  const note = '    """\r\n    Notes: |md\r\n      binding-result: items\r\n    |\r\n    """\r\n';
  const authored = source.replace('  } }', note + '  } }');
  const options = args(specFixture(), { variant: 'C', d2Source: source, authoredD2Source: authored });
  assert.deepEqual(buildPilotDraft(options).authoring.d2, {
    source: authored, sourceHash: createHash('sha256').update(authored).digest('hex')
  });
  assert.throws(() => buildPilotDraft({ ...options, authoredD2Source: authored.replaceAll('\r\n', '\n') }), /may change only/);
});

test('C rejects Notes under style, and distinguishes a class owner from an object with the same ID', () => {
  const note = '    """\n    Notes: |md\n      binding-result: items\n    |\n    """\n';
  const style = 'object: {\n  style: {\n    fill: red\n  }\n}\n';
  assert.throws(() => buildPilotDraft(args(specFixture(), { variant: 'C', d2Source: style,
    authoredD2Source: style.replace('    fill:', note + '    fill:') })), /must be owned by a declared/);
  const template = 'classes: {\n  item: {\n  }\n}\nitem: {\n  class: item\n}\n';
  const classNote = template.replace('  }', note + '  }');
  const objectNote = template.replace('  class: item', note + '  class: item');
  assert.throws(() => buildPilotDraft(args(specFixture(), { variant: 'C', d2Source: classNote,
    authoredD2Source: objectNote })), /preserve existing bindings on their owners/);
});

test('variant C fails closed without the binary while A and B still build', () => {
  const binary = process.env.CMDP_D2_IMPORT_BINARY;
  process.env.CMDP_D2_IMPORT_BINARY = join(binary, 'missing');
  try {
    for (const variant of ['A', 'B']) assert.doesNotThrow(() => buildPilotDraft(args(specFixture(), { variant })));
    assert.throws(() => buildPilotDraft(args(specFixture(), { variant: 'C' })), {
      code: 'pilot_d2_notes_diagnostics_unavailable'
    });
  } finally {
    process.env.CMDP_D2_IMPORT_BINARY = binary;
  }
});

test('C rejects exact Notes directives in arrow declarations and nested selectors', () => {
  for (const arrow of ['src -> dst', 'src <- dst', 'src -- dst', '(src -> dst)[0]']) {
    for (const child of ['', '  source-arrowhead: {\n']) {
      const baseline = d2Source + '\nsrc -> dst\n';
      const authored = baseline + `${arrow}: {\n${child}    """\n    Notes: |md\n      binding-result: items\n    |\n    """\n${child ? '  }\n' : ''}}\n`;
      assert.throws(() => buildPilotDraft(args(specFixture(), {
        variant: 'C', d2Source: baseline, authoredD2Source: authored
      })), /not on an arrow/);
    }
  }
  const inlineArrow = '\nframe: { sourceNode -> targetNode: {\n    """\n    Notes: |md\n      binding-result: items\n    |\n    """\n} }\n';
  assert.throws(() => buildPilotDraft(args(specFixture(), {
    variant: 'C', d2Source: d2Source + inlineArrow, authoredD2Source: authoredD2Source + inlineArrow
  })), /not on an arrow/);
});

test('Pilot CLI dry-run builds the A/B/C mapping matrix with the pinned importer', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cmdp-pilot-matrix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = {
    input: { spec: specFixture(), d2Source, authoredD2Source, knowledgeByBlock },
    oracle: { outcome: 'accepted' },
    manifest: {
      freeze: { dataHash: 'a'.repeat(64), catalogHash: 'b'.repeat(64), promptHash: 'c'.repeat(64),
        model: 'sandbox', modelRevision: 'fixture-v1' },
      repeats: 1, limits: { maxModelRequests: 1, maxRows: 5, timeoutMs: 1000, traversalDepth: 2 },
      scenarios: [{ id: 'Notes', split: 'holdout', dataKind: 'synthetic', modes: ['mapping'],
        inputPath: 'input.json', oraclePath: 'oracle.json' }]
    }
  };
  for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name + '.json'), JSON.stringify(value));
  const run = () => execFileSync(process.execPath, [
    fileURLToPath(new URL('../../scripts/assistant-quality-pilot.mjs', import.meta.url)), '--manifest', join(dir, 'manifest.json')
  ], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
  const report = JSON.parse(run());
  assert.equal(report.status, 'dry-run');
  assert.equal(report.planned, 3);
  writeFileSync(join(dir, 'input.json'), JSON.stringify({ ...files.input,
    authoredD2Source: authoredD2Source.replace('class: item', 'class: link') }));
  assert.throws(run, (error) => error.status === 1 && error.stdout === '' &&
    JSON.parse(error.stderr).code === 'pilot_invalid_draft');
});

test('C rejects missing, ambiguous, conflicting or non-Notes changes without echoing values', () => {
  const spec = specFixture();
  const build = (authored) => buildPilotDraft(args(spec, { variant: 'C', authoredD2Source: authored }));
  assert.throws(() => build(undefined), /authoredD2Source must be non-empty/);
  assert.throws(() => build(d2Source), /must add an exact binding directive/);
  assert.throws(() => build(authoredD2Source.replace('class: item', 'class: link')), /may change only/);
  assert.throws(() => build(authoredD2Source.replace('binding-result: edges', 'binding-result: items')), /preserve existing bindings/);
  assert.throws(() => build(authoredD2Source.replace('Keep this author note.', 'Different author prose.')), /may change only/);
  assert.throws(() => build(authoredD2Source.replace('card-source: relation-source', 'card-source: private value')), /exact card-source ID/);
  assert.throws(() => build(authoredD2Source.replace('card-source: relation-source', 'card-source: current\n      card-source: relation-source')), /one non-empty value/);
  const rootNotes = '"""\nNotes: |md\n  binding-result: items\n|\n"""\n';
  assert.throws(() => build(d2Source + rootNotes), /must be owned by a declared/);
  const vars = 'vars: {\n}\n';
  const varsNotes = 'vars: {\n  """\n  Notes: |md\n    binding-result: items\n  |\n  """\n}\n';
  assert.throws(() => buildPilotDraft(args(spec, { variant: 'C', d2Source: d2Source + vars, authoredD2Source: d2Source + varsNotes })), /must be owned by a declared/);
  assert.throws(() => build(authoredD2Source.replace('binding-result: Selected items', 'binding-result: private-value')), (error) => {
    assert.match(error.message, /one exact block ID or name/);
    return !error.message.includes('private-value');
  });
  spec.authoring.assistant.objectFlowIntent.blocks[1].name = 'Selected items';
  assert.throws(() => build(authoredD2Source), /one exact block ID or name/);
  assert.throws(() => build(d2Source.replace('parent: {', 'fake: ||md\n  """\n  Notes: |md\n    binding-result: items\n  |\n  """\n||\nparent: {')), /may change only/);
});

test('knowledge rejects unknown blocks, malformed or conflicting facts, and over-budget additions', () => {
  const build = (knowledge, spec = specFixture()) => buildPilotDraft(args(spec, { knowledgeByBlock: knowledge }));
  assert.throws(() => build({ 'private-block': [fact] }), (error) => !error.message.includes('private-block'));
  for (const badFact of [
    { ...fact, id: 'invalid id' }, { ...fact, kind: 'unsupported' }, { ...fact, text: '' },
    { ...fact, text: 'One.\nTwo.' }, { ...fact, text: 'One.\u202e' }, { ...fact, text: 'x'.repeat(1001) },
    { ...fact, source: 'extra' }, null
  ]) assert.throws(() => build({ items: [badFact] }), /knowledge facts require/);
  assert.throws(() => build({ items: [fact, fact] }), /unique ID per block/);
  assert.throws(() => build({ items: [fact], edges: [{ ...fact, text: 'Conflicting.' }] }), /conflicting facts/);
  assert.throws(() => build({ items: Array(9).fill(fact) }), /at most 8/);
  const facts = Array.from({ length: 8 }, (_, index) => ({ ...fact, id: `fact-${index}`, text: 'x'.repeat(1000) }));
  assert.throws(() => build({ items: facts, edges: facts }), /pilot budget/);
  const spec = specFixture();
  spec.authoring.assistant.objectFlowIntent.blocks[0].description = 'x'.repeat(11999);
  assert.throws(() => build(knowledgeByBlock, spec), /block description limit/);
  assert.throws(() => buildPilotDraft(args(specFixture(), { useKnowledge: 'false' })), /switches must be booleans/);
});

test('bounds revised prompts and accepts the stored D2 as the explicit baseline default', () => {
  const spec = specFixture();
  const draft = buildPilotDraft(args(spec, { variant: 'A', d2Source: undefined }));
  assert.equal(draft.authoring.d2.source, spec.authoring.d2.source);
  assert.throws(() => buildPilotDraft(args(spec, { d2Source: '' })), /d2Source must be non-empty/);
  spec.authoring.assistant.systemPromptOverrides.objectFlowSemantic = 'x'.repeat(20_000);
  assert.throws(() => buildPilotDraft(args(spec)), /revised prompt exceeds/);
  assert.doesNotThrow(() => buildPilotDraft(args(spec, { useRevisedPrompts: false })));
});
