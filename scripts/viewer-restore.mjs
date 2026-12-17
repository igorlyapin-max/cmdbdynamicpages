// Serialized into the Viewer. Keep this factory self-contained and never persist a result payload.
export function createViewerRestore({ app, tableStates, filters, captureModel, setScale, note, discarded }) {
  const maxSize = 256 * 1024;
  let slot;
  let pending;
  let identity;
  let timer;
  let enabled = false;
  let listening = false;
  let interrupted = false;
  const failedTables = new Map();
  const failedDiagrams = new Map();
  const coordinates = node => ({ x: node?.scrollLeft || 0, y: node?.scrollTop || 0 });
  const validPosition = pos => Number.isFinite(pos?.x) && Number.isFinite(pos.y);
  const diagramKey = (node, index) => node.closest('[data-result-diagram]')?.dataset.resultDiagram || String(index);

  // Sibling embeds share sessionStorage, even across origins of the parent wiki.
  function framePath() {
    const path = [];
    for (let frame = window; frame !== frame.parent; frame = frame.parent) {
      const parent = frame.parent;
      let index = 0;
      while (index < parent.length && parent[index] !== frame) index++;
      path.unshift(index);
    }
    return path.join('.') || 'top';
  }

  // Consume the previous document's state once, even when /run or the session probe fails.
  try {
    slot = 'cmdp:viewer:v1:' + framePath();
    if (discarded) pending = window.sessionStorage.getItem(slot);
    window.sessionStorage.removeItem(slot);
  } catch {
    slot = pending = undefined;
    note('storage');
  }

  function capture() {
    const tables = Array.from(failedTables.values());
    for (const node of app.querySelectorAll('[data-viewer-table]')) {
      const item = tableStates.get(node);
      if (!item) continue;
      tables.push({
        name: node.dataset.viewerTable, scope: item.scope, keyed: !!item.keyed, grouped: !!item.grouped,
        selectionKey: item.selection?.key, selectionOrder: item.selectionOrder || 0,
        rowView: item.rowView || 'summary', offset: item.page?.offset || 0,
        search: item.search || '', columnFilters: item.columnFilters || [],
        sort: item.sort || '', direction: item.direction || '',
        scroll: coordinates(node.querySelector('[data-viewer-rows]'))
      });
    }
    const diagrams = Array.from(app.querySelectorAll('[data-diagram-viewport]'), (node, index) => ({
      name: diagramKey(node, index), scale: Number(node.dataset.diagramViewportScale),
      scroll: coordinates(node.querySelector('[data-diagram-viewport-canvas]'))
    }));
    diagrams.push(...failedDiagrams.values());
    return { identity, tables, diagrams, model: captureModel(), scroll: coordinates(document.scrollingElement) };
  }

  function clear() {
    enabled = false;
    pending = undefined;
    resetFailures();
    clearTimeout(timer);
    try { if (slot) window.sessionStorage.removeItem(slot); } catch { note('storage'); }
  }
  function resetFailures() {
    failedTables.clear();
    failedDiagrams.clear();
  }
  function retain(saved, name, diagram) {
    const entry = diagram ? saved.diagrams.find(item => item?.name === name) : saved.tables.get(name);
    if (entry) (diagram ? failedDiagrams : failedTables).set(name, entry);
  }
  function retry() {
    // Keep edits made to healthy grids while the failed blocks were unavailable.
    const raw = JSON.stringify(capture());
    if (raw.length > maxSize) return false;
    clear();
    pending = raw;
    return true;
  }
  function save() {
    clearTimeout(timer);
    // On iframe teardown Chrome can fire pagehide after dropping all layout boxes.
    if (!enabled || !app.getClientRects().length) return;
    try {
      const value = JSON.stringify(capture());
      if (value.length <= maxSize) window.sessionStorage.setItem(slot, value);
      else window.sessionStorage.removeItem(slot);
    } catch {
      clear();
      note('storage');
    }
  }
  function schedule() {
    if (!enabled) return;
    clearTimeout(timer);
    timer = setTimeout(save, 300);
  }
  function start() {
    enabled = !!identity;
    if (!enabled) return;
    if (!listening) {
      listening = true;
      for (const event of ['input', 'change', 'click', 'keydown', 'toggle', 'scroll']) {
        document.addEventListener(event, schedule, true);
      }
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') save();
      });
      window.addEventListener('pagehide', save);
    }
    schedule();
  }

  function readTable(item) {
    if (!item || typeof item.name !== 'string' || !item.name || typeof item.scope !== 'string' ||
        !Number.isSafeInteger(item.offset) || item.offset < 0 ||
        !Number.isSafeInteger(item.selectionOrder) || item.selectionOrder < 0 ||
        !['summary', 'rows'].includes(item.rowView) || typeof item.sort !== 'string' ||
        !['', 'asc', 'desc'].includes(item.direction) || typeof item.search !== 'string' ||
        !Array.isArray(item.columnFilters) || !validPosition(item.scroll)) throw new TypeError();
    filters.match([], item.columnFilters.map(filter => filter.column), item.search, item.columnFilters);
    const key = item.selectionKey;
    if (key !== undefined && (typeof key !== 'string' || !key)) throw new TypeError();
    return { ...item, selection: key ? { key, label: '' } : null };
  }

  async function read(context, serverIdentity) {
    const raw = pending;
    pending = undefined;
    if (!slot) return;
    try {
      // The server can fingerprint the actual /run context even on HTTP without Web Crypto.
      if (/^[0-9a-f]{64}$/.test(serverIdentity)) identity = serverIdentity;
      else {
        const bytes = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(context)));
        identity = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
      }
    } catch { note('storage'); return; }
    if (!discarded && !raw) return;
    if (!raw) { note('missing'); return; }
    try {
      if (raw.length > maxSize) throw new TypeError();
      const saved = JSON.parse(raw);
      if (saved.identity !== identity) { note('context'); return; }
      if (!validPosition(saved.scroll) || !Array.isArray(saved.tables) || !Array.isArray(saved.diagrams)) throw new TypeError();
      const tables = new Map();
      for (const item of saved.tables) {
        try { tables.set(item.name, readTable(item)); } catch { note('table'); }
      }
      return { tables, diagrams: saved.diagrams, scroll: saved.scroll, model: saved.model };
    } catch { note('invalid'); }
  }

  function interrupt() { interrupted = true; }
  const interactions = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
  function watch() {
    interrupted = false;
    for (const event of interactions) window.addEventListener(event, interrupt, true);
  }
  function layout(saved) {
    for (const event of interactions) window.removeEventListener(event, interrupt, true);
    if (interrupted) note('interrupted');
    let count = 0;
    const missing = new Set(saved.tables.keys());
    for (const name of failedTables.keys()) missing.delete(name);
    for (const node of app.querySelectorAll('[data-viewer-table]')) {
      const item = saved.tables.get(node.dataset.viewerTable);
      const current = tableStates.get(node);
      if (!item || !missing.has(item.name) || item.scope !== current?.scope || current.refreshKeyUnavailable) continue;
      if (!interrupted) node.querySelector('[data-viewer-rows]')?.scrollTo(item.scroll.x, item.scroll.y);
      missing.delete(item.name);
      count++;
    }
    if (missing.size) note('table');
    const diagrams = new Map(Array.from(app.querySelectorAll('[data-diagram-viewport]'),
      (node, index) => [diagramKey(node, index), node]));
    for (const entry of saved.diagrams) {
      if (failedDiagrams.has(entry?.name)) continue;
      const node = diagrams.get(entry?.name);
      if (!node || !Number.isFinite(entry.scale) || !validPosition(entry.scroll)) { note('diagram'); continue; }
      if (interrupted) continue;
      setScale(node, entry.scale);
      node.querySelector('[data-diagram-viewport-canvas]')?.scrollTo(entry.scroll.x, entry.scroll.y);
      diagrams.delete(entry.name);
      count++;
    }
    if (!interrupted) window.scrollTo(saved.scroll.x, saved.scroll.y);
    return count;
  }
  return { read, watch, layout, start, schedule, clear, retry, retain, resetFailures,
    failedTable: name => failedTables.get(name) };
}
