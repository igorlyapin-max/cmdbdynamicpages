// The executor reads every direct card attribute, even for a one-column
// table. Bind the source to that class, not to the whole report's shapeHash.
const IDENTITIES = new Set(['Class', 'Id', '_id']);
const LABELS = ['Code', 'Description'];
const REFERENCE_IDS = new Set(['_id', 'id', 'Id', '_id_value', 'value']);

function projectReference(value, labels) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => projectReference(item, labels));
  const entries = Object.entries(value).filter(([key, item]) => {
    if (item !== null && typeof item === 'object') return false;
    if (REFERENCE_IDS.has(key)) return true;
    if (key === 'Code' || key === 'code') return labels?.[0];
    return labels?.[1] && ['Description', 'description', '_description', '_description_translation'].includes(key);
  });
  return entries.length === Object.keys(value).length ? value : Object.fromEntries(entries);
}

function classProjection(fields) {
  if (!Array.isArray(fields)) return null;
  const byName = new Map();
  for (const field of fields) {
    if (!Array.isArray(field) || typeof field[0] !== 'string' || byName.has(field[0]) ||
        typeof field[1] !== 'boolean' || typeof field[2] !== 'boolean') return null;
    byName.set(field[0], field);
  }
  const readable = (name) => {
    const field = byName.get(name);
    return field ? field[1] && field[2] : IDENTITIES.has(name);
  };
  return { fields, readable, labels: LABELS.map(readable) };
}

export function reportSourceAccess(proof) {
  const { classShape, domainShape } = proof?.sourceAccess || {};
  if (!proof?.ok || !Array.isArray(classShape) || !Array.isArray(domainShape)) return null;
  const classes = new Map();
  for (const entry of classShape) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || classes.has(entry[0])) return null;
    const projection = classProjection(entry[1]);
    if (!projection) return null;
    classes.set(entry[0], projection);
  }
  const domains = new Map();
  for (const entry of domainShape) {
    if (!Array.isArray(entry) || entry.length !== 3 || typeof entry[0] !== 'string' || domains.has(entry[0])) return null;
    for (const side of entry.slice(1)) {
      if (!Array.isArray(side) || side.length !== 2 || !classes.has(side[0]) ||
          !Array.isArray(side[1]) || !side[1].length || !side[1].every((name) => classes.has(name))) return null;
    }
    domains.set(entry[0], entry);
  }
  for (const projection of classes.values()) {
    const references = new Map();
    for (const [field, active, readable, , target] of projection.fields) {
      if (active && readable && target) references.set(field, classes.get(target)?.labels || null);
    }
    projection.shape = [projection.fields, [...references]];
    const allowed = (card, key) => {
      if (key === '_id' || key === '_type' || key === '_can_read') return true;
      if (key === '_description' || key === '_description_translation') return projection.readable('Description');
      const display = /^_(.+?)_(code|description(?:_translation)?)$/.exec(key);
      const name = display ? display[1] : key;
      if (!projection.readable(name)) return false;
      if (!references.has(name) || card[key] == null) return true;
      const labels = references.get(name);
      return !display || labels?.[display[2] === 'code' ? 0 : 1] === true;
    };
    // CMDBuild can include unrelated, unproved fields and display metadata.
    // Never copy these into Redis or make them a prerequisite for L2.
    projection.project = (card) => {
      if (!card || typeof card !== 'object' || Array.isArray(card) || card.permissions?._can_read === false) return card;
      let result = card;
      for (const key of Object.keys(card)) {
        if (!allowed(card, key)) {
          if (result === card) result = { ...card };
          delete result[key];
        } else if (references.has(key)) {
          const value = projectReference(card[key], references.get(key));
          if (value !== card[key]) {
            if (result === card) result = { ...card };
            result[key] = value;
          }
        }
      }
      return result;
    };
    projection.accepts = (card) => Object.keys(card).every((key) => allowed(card, key));
  }
  return { classes, domains, domainRules: proof.sourceAccess.domainRules };
}

// Even with an upstream domain filter, verify the returned domain locally.
// Only the concrete endpoints proved for this report can back a projection.
export function relationSourceAccess(access, className, requestedDomains) {
  if (!access?.classes.has(className)) return null;
  const names = requestedDomains?.length ? [...new Set(requestedDomains)].sort() : [...access.domains.keys()];
  if (!names.length || names.some((name) => !access.domains.has(name))) return null;
  const shapes = names.map((name) => access.domains.get(name));
  const endpoints = new Set();
  const targets = new Set();
  const domains = new Map();
  const permits = ([, used], name) => used.includes(name);
  for (const [domain, source, destination] of shapes) {
    domains.set(domain, [source, destination]);
    for (const [from, to] of [[source, destination], [destination, source]]) {
      if (!permits(from, className)) continue;
      endpoints.add(className);
      for (const name of to[1]) {
        endpoints.add(name);
        targets.add(name.toLowerCase());
      }
    }
  }
  if (!targets.size) return null;
  const labels = [...endpoints].sort().map((name) => [name, access.classes.get(name).labels]);
  return {
    shape: [shapes, labels],
    targets,
    permitsTarget(domain, target, side) {
      const entry = domains.get(domain);
      if (!entry) return false;
      const [from, to] = entry;
      return side === 'source'
        ? permits(from, className) && permits(to, target)
        : permits(to, className) && permits(from, target);
    },
    projectLabels(side) {
      const target = access.classes.get(side.className);
      return { ...side, code: target?.readable('Code') ? side.code : '',
        description: target?.readable('Description') ? side.description : '' };
    },
    accepts(domain, source, destination) {
      if (!domains.has(domain)) return false;
      const [from, to] = domains.get(domain);
      const direct = permits(from, source.className) && permits(to, destination.className);
      const inverse = permits(to, source.className) && permits(from, destination.className);
      return (direct || inverse) && [source, destination].every((side) => {
        const target = access.classes.get(side.className);
        return endpoints.has(side.className) && (!side.code || target.readable('Code')) &&
          (!side.description || target.readable('Description'));
      });
    }
  };
}
