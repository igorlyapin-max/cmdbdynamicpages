// Both catalogs reject duplicate names ignoring case. Keep CMDBuild spelling
// in the output, including when a relation was returned in a different case.
export function domainCatalog(classes) {
  const catalog = new Map();
  for (const { name, parent } of classes) catalog.set(name.toLowerCase(), { name, parent });
  return catalog;
}

export function domainClass(catalog, name) {
  return typeof name === 'string' && catalog.get(name.toLowerCase())?.name;
}

export function domainAncestors(catalog, name) {
  const chain = new Set();
  for (let current = name; typeof current === 'string' && current; ) {
    const entry = catalog.get(current.toLowerCase());
    if (!entry || chain.has(entry.name)) break;
    chain.add(entry.name);
    current = entry.parent;
  }
  return chain;
}

export function domainRule(data, catalog, fail) {
  function side(key, disabledKey) {
    const root = domainClass(catalog, data[key]);
    if (!root) fail('domain_root_missing', key, data[key]);
    const disabled = data[disabledKey] ?? [];
    // A descendant listed by CMDBuild may be absent from the user's catalog.
    // Only a confirmed inheritance chain can establish membership.
    if (![data[key + 's'] ?? [], disabled].every((items) => Array.isArray(items) &&
        items.every((item) => typeof item === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(item)))) {
      fail('domain_metadata_invalid', key, root);
    }
    return { root, disabled: new Set(disabled.map((item) => item.toLowerCase())) };
  }
  return { name: data.name, catalog, source: side('source', 'disabledSourceDescendants'),
    destination: side('destination', 'disabledDestinationDescendants') };
}

export function domainDirection(direction) {
  if (direction === 'direct') return 'source';
  if (direction === 'inverse') return 'destination';
  return direction || 'both';
}

export function domainMembership(rule, name) {
  const ancestors = domainAncestors(rule.catalog, name);
  return { name, source: ancestors.has(rule.source.root), destination: ancestors.has(rule.destination.root) };
}

export function domainTransitionIssue(rule, driver, target, from) {
  const to = from === 'source' ? 'destination' : 'source';
  if (!driver[from]) return { issue: driver[to] ? 'domain_direction_mismatch' : 'domain_inheritance_unconfirmed',
    side: from, className: driver.name };
  if (!target[to]) return { issue: 'domain_inheritance_unconfirmed', side: to, className: target.name };
  if (rule[from].disabled.has(driver.name.toLowerCase())) {
    return { issue: 'domain_endpoint_disabled', side: from, className: driver.name };
  }
  if (rule[to].disabled.has(target.name.toLowerCase())) {
    return { issue: 'domain_endpoint_disabled', side: to, className: target.name };
  }
  return null;
}

// Resolve the whole declared branch, not just the subset of cards returned by
// a filter. An allowed branch with no cards is a valid empty result.
export function domainBranches(rule, drivers, targets, direction, fail) {
  const sides = domainDirection(direction) === 'both' ? ['source', 'destination'] : [domainDirection(direction)];
  const origins = [...drivers].map((name) => domainMembership(rule, name));
  const candidates = [...targets].map((name) => domainMembership(rule, name));
  const resolved = new Set();
  const eligibleDrivers = new Set();
  const used = { source: new Set(), destination: new Set() };
  let failure;
  // Endpoint exclusions are independent: no Cartesian product of subclasses.
  const allowed = (items, side) => items.filter((item) => item[side] && !rule[side].disabled.has(item.name.toLowerCase()));
  for (const from of sides) {
    const to = from === 'source' ? 'destination' : 'source';
    const sources = allowed(origins, from);
    const destinations = allowed(candidates, to);
    if (!sources.length || !destinations.length) {
      const driver = sources[0] || origins.find((item) => item[from]) || origins[0];
      const target = destinations[0] || candidates.find((item) => item[to]) || candidates[0];
      if (driver && target) {
        const cause = domainTransitionIssue(rule, driver, target, from);
        if (!failure || cause.issue === 'domain_endpoint_disabled') {
          failure = { ...cause, sourceClass: driver.name, targetClass: target.name };
        }
      }
      continue;
    }
    for (const { name } of sources) {
      used[from].add(name);
      eligibleDrivers.add(name);
    }
    for (const { name } of destinations) {
      used[to].add(name);
      resolved.add(name);
    }
  }
  if (!resolved.size && failure) fail(failure);
  return { resolved, used, eligibleDrivers };
}
