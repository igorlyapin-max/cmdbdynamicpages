import { runtimeRowValue, setRuntimeRowValue } from './runtime-row-semantics.mjs';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/;
const CODE = /^[A-Za-z][A-Za-z0-9_]{0,255}$/;
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const TYPES = new Set(['string', 'text', 'number', 'integer', 'decimal', 'double', 'boolean', 'ipAddress',
  'date', 'datetime', 'time', 'reference', 'lookup', 'id', 'json', 'unknown']);
const record = (item) => item !== null && typeof item === 'object' && !Array.isArray(item);
const identifier = (item) => typeof item === 'string' && IDENT.test(item) && !UNSAFE.has(item);
const fieldName = (item) => typeof item === 'string' && /^[A-Za-z_][A-Za-z0-9_.]{0,255}$/.test(item) &&
  item.split('.').every((part) => identifier(part) && !part.startsWith('__'));
const scalar = (item) => item === null || typeof item === 'string' || typeof item === 'boolean' || Number.isFinite(item);
const referenceId = (value) => {
  const id = record(value) ? value._id ?? value.id ?? value.Id ?? value._id_value ?? value.value : value;
  return typeof id === 'string' || Number.isSafeInteger(id) || id === null ? id : undefined;
};

export function validReportFunctionOutput(value) {
  return record(value) && (value.className === undefined || typeof value.className === 'string' && CODE.test(value.className)) &&
    Array.isArray(value.fields) && value.fields.length > 0 &&
    value.fields.every((field) => record(field) && fieldName(field.name) && TYPES.has(field.type)) &&
    new Set(value.fields.map(({ name }) => name)).size === value.fields.length &&
    Array.isArray(value.keys) && value.keys.length > 0 && new Set(value.keys).size === value.keys.length &&
    value.keys.every((key) => value.fields.some(({ name }) => name === key)) &&
    (!value.className || ['Class', '_id'].every((key) => value.keys.includes(key)));
}

export function validateReportFunctions(spec, parameterSpec = spec) {
  const errors = [];
  const fullSteps = Array.isArray(parameterSpec.steps) ? parameterSpec.steps : [];
  const exports = parameterSpec.reportExports ?? [];
  if (!Array.isArray(exports) || exports.length > 16) {
    errors.push({ path: '$.reportExports', message: 'Declare at most 16 report exports.' });
  } else {
    const names = new Set();
    for (const [index, output] of exports.entries()) {
      const path = '$.reportExports[' + index + ']';
      if (!validReportFunctionOutput(output) || !identifier(output.name) || names.has(output.name) ||
          !fullSteps.some((step) => step?.as === output.source)) {
        errors.push({ path, message: 'An export needs a unique name, an existing source, typed fields and keys.' });
      } else names.add(output.name);
    }
    if (exports.length && fullSteps.some((step) => step?.type === 'callReport')) {
      errors.push({ path: '$.reportExports', message: 'A callable report cannot itself call another report.' });
    }
  }
  const steps = Array.isArray(spec.steps) ? spec.steps : [];
  let calls = 0;
  for (const [index, step] of steps.entries()) {
    if (step?.type !== 'callReport') continue;
    calls++;
    const bindings = step.bindings;
    if (!identifier(step.as) || typeof step.reportCode !== 'string' || !CODE.test(step.reportCode) ||
        !identifier(step.exportName) || !validReportFunctionOutput(step.output) || !record(bindings) ||
        !Object.entries(bindings).every(([key, binding]) => identifier(key) && record(binding) &&
          Object.keys(binding).length === 1 && (Object.hasOwn(binding, 'param')
            ? identifier(binding.param) && Object.hasOwn(parameterSpec.params || {}, binding.param)
            : Object.hasOwn(binding, 'value') && (scalar(binding.value) ||
              Array.isArray(binding.value) && binding.value.every(scalar))))) {
      errors.push({ path: '$.steps[' + index + ']', message: 'A report call needs a saved report, an export contract and valid parameter bindings.' });
    }
  }
  if (calls > 16) errors.push({ path: '$.steps', message: 'Declare at most 16 report calls.' });
  return errors;
}

export function compatibleReportExport(actual, expected) {
  return validReportFunctionOutput(actual) && validReportFunctionOutput(expected) &&
    (actual.className || '') === (expected.className || '') &&
    actual.keys.length === expected.keys.length && expected.keys.every((key, index) => key === actual.keys[index]) &&
    expected.fields.every((field) => actual.fields.some(({ name, type }) => field.name === name && field.type === type));
}

const valueMatchesType = (value, type) => {
  if (value == null) return true;
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'integer') return Number.isSafeInteger(value) ||
    typeof value === 'string' && /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value));
  if (['number', 'decimal', 'double'].includes(type)) return Number.isFinite(value) ||
    typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
  if (type === 'id') return typeof value === 'string' && value.length > 0 || Number.isSafeInteger(value);
  if (['string', 'text', 'ipAddress', 'date', 'datetime', 'time'].includes(type)) return typeof value === 'string';
  return true;
};

export function reportFunctionRows(stage, output) {
  if (!validReportFunctionOutput(output) || !Array.isArray(stage?.rows) || stage.truncated || stage.partial) return null;
  const columns = output.fields.map(({ name }) => name);
  const references = output.fields.filter(({ type }) => type === 'reference').map(({ name }) => name);
  const stageColumns = Array.isArray(stage.columns) ? stage.columns : null;
  const { rows: stageRows, rawFields: cachedRawFields } = stage;
  if (cachedRawFields !== undefined && (!Array.isArray(cachedRawFields) || cachedRawFields.length !== stageRows.length)) return null;
  if (!stageRows.length && stageColumns?.length === 0) return { columns, rows: [], truncated: false, rawFields: [] };
  if (columns.some((name) => !stageColumns?.includes(name) && !stageRows.some((row) => record(row) && Object.hasOwn(row, name)))) return null;
  const identities = new Set();
  const rows = [];
  const rawFields = [];
  for (const [index, row] of stageRows.entries()) {
    if (!record(row)) return null;
    const key = output.keys.map((name) => Object.hasOwn(row, name) ? row[name] : null);
    if (key.some((part) => part === null || part === undefined || part === '' || !scalar(part)) ||
        (output.className && typeof row.Class !== 'string') ||
        output.fields.some(({ name, type }) => Object.hasOwn(row, name) && !valueMatchesType(row[name], type))) return null;
    const id = JSON.stringify(key);
    if (identities.has(id)) return null;
    identities.add(id);
    const projected = Object.fromEntries(columns.map((name) => [name, Object.hasOwn(row, name) ? row[name] : null]));
    const cached = cachedRawFields?.[index];
    if (cachedRawFields && !record(cached)) return null;
    // The private sidecar survives JSON; the projected rows expose display values only.
    const raw = {};
    for (const name of references) {
      const source = cached && Object.hasOwn(cached, name) ? cached[name] : runtimeRowValue(row, name, () => undefined);
      const value = Array.isArray(source) ? source.map(referenceId).filter((id) => id !== undefined) : referenceId(source);
      if (value === undefined) continue;
      raw[name] = value;
      setRuntimeRowValue(projected, name, value);
    }
    rows.push(projected);
    rawFields.push(raw);
  }
  return { columns, rows, truncated: false, rawFields };
}
