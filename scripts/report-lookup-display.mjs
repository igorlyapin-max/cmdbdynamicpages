import { selectionPageEvidence } from './cmdbuild-pagination.mjs';

const PATH_SEPARATOR = ' \\ ';
const PAGE_SIZE = 1000;

function lookupId(value) {
  const id = value && typeof value === 'object' ? value._id ?? value.id : value;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ||
    typeof id === 'string' && /^[1-9]\d*$/.test(id) ? String(id) : '';
}

function typeName(value) {
  return typeof value === 'string' && value.trim() && !/[\\/\u0000-\u001f]/.test(value) &&
    value !== '.' && value !== '..' ? value : '';
}

function label(...values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim() || '';
}

// Only cache the label and the parent edge. A type may refer to a different
// lookup type; parent ids alone are not a stable path across dictionaries.
export async function readLookupValues(request, name) {
  const rows = [];
  const seen = new Set();
  let total = null;
  let savedRestCalls = 0;
  const incomplete = (reason) => ({ value: rows, reason, savedRestCalls });
  for (let start = 0; ; ) {
    const path = '/cmdbuild/services/rest/v3/lookup_types/' + encodeURIComponent(name) +
      '/values?start=' + start + '&limit=' + PAGE_SIZE;
    const response = await request(path, { optionalLookup: true });
    savedRestCalls++;
    if (response.statusCode === 403 || response.statusCode === 404) return incomplete('lookup_unavailable');
    const page = selectionPageEvidence(response, start, PAGE_SIZE, total);
    if (page.conflict) return incomplete('lookup_incomplete');
    total = page.total;
    for (const item of page.rows) {
      const id = lookupId(item);
      if (!id || seen.has(id) || item._type && item._type !== name) return incomplete('lookup_incomplete');
      seen.add(id);
      if (item._can_read === false || item.permissions?._can_read === false || item.accessType === 'none') continue;
      const parentId = lookupId(item.parent_id ?? item.parent);
      rows.push({ id, label: label(item.description, item.code), translation: label(item._description_translation), parentId,
        parentType: parentId ? typeName(item.parent_type ?? item.parent?._type) : '' });
    }
    start += page.rows.length;
    if (start === total || total == null && page.short) return { value: rows, savedRestCalls };
    if (!page.rows.length) return incomplete('lookup_incomplete');
  }
}

export function createLookupDisplay(load, warn) {
  const catalogs = new Map();
  const paths = new Map();
  const reported = new Set();
  function report(reason) {
    if (reported.has(reason)) return;
    reported.add(reason);
    warn(reason);
  }
  async function entry(type, id) {
    if (!catalogs.has(type)) {
      const { value, reason } = await load(type);
      if (reason) report(reason);
      catalogs.set(type, new Map(value.map((item) => [item.id, item])));
    }
    return catalogs.get(type).get(id);
  }
  async function resolve(type, raw, translation) {
    const supplied = raw?.fullPath;
    if (typeof supplied === 'string' && supplied.trim()) return supplied.trim();
    if (Array.isArray(supplied) && supplied.length && supplied.every((part) => typeof part === 'string' && part.trim())) {
      return supplied.join(PATH_SEPARATOR);
    }
    let id = lookupId(raw);
    if (!typeName(type) || !id) {
      report('lookup_value_unavailable');
      return '';
    }
    const original = type + ':' + id;
    // The translated leaf belongs to the card and may differ between rows.
    const translated = label(translation, raw?._description_translation);
    if (paths.has(original)) return format(paths.get(original), translated);
    const visited = new Set();
    const parents = [];
    let leaf;
    while (id) {
      const key = type + ':' + id;
      if (visited.has(key)) {
        report('lookup_cycle');
        break;
      }
      visited.add(key);
      const item = await entry(type, id);
      if (!item || (leaf && !item.translation && !item.label)) {
        report('lookup_value_unavailable');
        break;
      }
      if (!leaf) leaf = item;
      else parents.push(item.translation || item.label);
      id = item.parentId;
      type = item.parentType;
      if (id && !typeName(type)) {
        report('lookup_parent_type_missing');
        break;
      }
    }
    const path = { leaf, prefix: parents.length ? parents.reverse().join(PATH_SEPARATOR) + PATH_SEPARATOR : '' };
    paths.set(original, path);
    return format(path, translated);
  }
  function format({ leaf, prefix }, translated) {
    if (!leaf) return '';
    const text = leaf.translation || translated || leaf.label;
    if (!text) {
      report('lookup_value_unavailable');
      return '';
    }
    return prefix + text;
  }
  return async (type, raw, leaf, separator = ', ', { translations, descriptions } = {}) => {
    if (raw == null || raw === '') return leaf;
    if (!Array.isArray(raw)) return await resolve(type, raw, translations) || leaf;
    const labels = [];
    // Related cards can each contribute an array. Descend through the parallel
    // metadata at the same index before joining, including when a label is absent.
    async function append(value, translated, description) {
      if (Array.isArray(value)) {
        for (const [index, child] of value.entries()) {
          await append(child, Array.isArray(translated) ? translated[index] : undefined,
            Array.isArray(description) ? description[index] : undefined);
        }
      } else {
        labels.push(await resolve(type, value, translated) ||
          label(translated, value?._description_translation, description, value?.description, value?.code));
      }
    }
    await append(raw, translations, descriptions);
    return labels.some(Boolean) ? labels.map((item) => item || '[...]').join(separator) : leaf;
  };
}
