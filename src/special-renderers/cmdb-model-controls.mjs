// Serialized into both shells. The model is already a complete, authorized HTML document.
export function createModelControls(root, viewer, refresh, anchors, noteSkipped) {
  const { language, viewerFilters, viewerColumnButton, viewerFilterBar, bindViewerFilters, syncViewerFilters } = viewer;
  const doc = root.ownerDocument;
  const local = (ru, en) => language === 'ru' ? ru : en;
  const compare = new Intl.Collator(language, { sensitivity: 'base', numeric: true }).compare;
  const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const isDirection = (value) => value === 1 || value === -1;
  const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
  const search = root.querySelector('[data-result-filter]');
  const inherited = root.querySelector('[data-cmdp-model-inherited-toggle]');
  const make = (tag, parent, text) => {
    const node = doc.createElement(tag);
    if (text != null) node.textContent = text;
    parent.append(node);
    return node;
  };
  function button(parent, name, value, text, fn) {
    const node = make('button', parent, text);
    node.type = 'button';
    node.dataset[name] = value;
    node.addEventListener('click', fn);
    return node;
  }
  function segment(parent, label) {
    const node = make('div', parent);
    node.className = 'cmdp-model-segment';
    node.setAttribute('role', 'group');
    node.setAttribute('aria-label', label);
    return node;
  }
  const heading = (name) => root.querySelector('#cmdp-build-' + name + ' > [data-model-heading]');
  const summaries = [...root.querySelectorAll('.cmdp-build-summary a')].map((link) => ({
    link, original: link.textContent, key: link.hash.slice('#cmdp-build-'.length)
  }));
  const reset = button(root.querySelector('.cmdp-build-toolbar'), 'modelReset', '', local('Сбросить', 'Reset'), resetAll);
  let savedTree;
  let activeDepth = '1';
  let classDirection = 0;
  const branches = [...root.querySelectorAll('[data-model-branch]')].map((node) => {
    const panel = node.querySelector(':scope > details');
    const children = node.querySelector(':scope > [data-cmdp-model-children]');
    const arrow = node.querySelector(':scope > [data-model-expand]');
    const counts = panel.querySelector('[data-model-counts]');
    const count = counts.querySelector('[data-model-attributes]');
    const own = count.textContent;
    const total = Number(own) + panel.querySelectorAll('tr[data-cmdp-model-inherited]').length;
    const attrs = local('Атрибуты: ', 'Attributes: ');
    count.textContent = attrs + own;
    counts.querySelector('[data-model-subclasses]').prepend(local('Подклассы: ', 'Subclasses: '));
    counts.querySelector('[data-model-relations]').prepend(local('Домены: ', 'Domains: '));
    const branch = {
      node, panel, children, arrow, depth: Number(node.dataset.modelBranch),
      title: panel.querySelector('.cmdp-build-title').textContent,
      updateCount() {
        if (total > Number(own)) count.textContent = attrs + (inherited.checked ? total : own);
      },
      expand(open) {
        if (!children) return;
        children.hidden = !open;
        arrow.setAttribute('aria-expanded', String(open));
      }
    };
    if (arrow) {
      arrow.title = arrow.getAttribute('aria-label');
      arrow.onclick = () => {
        branch.expand(children.hidden);
        markDepth('');
      };
    }
    return branch;
  });
  const branchByNode = new Map(branches.map((branch) => [branch.node, branch]));
  const lookups = [...root.querySelectorAll('#cmdp-build-lookups > details')];
  const siblings = Map.groupBy(branches, (branch) => branch.node.parentElement);
  const depthButtons = [];
  let classSort;
  if (branches.length) {
    const bar = heading('classes');
    const last = Math.max(...branches.map(({ depth }) => depth));
    if (last > 1) {
      const label = local('Уровень', 'Level');
      make('span', bar, label).className = 'muted';
      const levels = segment(bar, label);
      for (let i = 1; i <= last + 1; i++) {
        const key = i > last ? 'all' : String(i);
        depthButtons.push(button(levels, 'modelDepth', key, key === 'all' ? local('Все', 'All') : key, () => setDepth(key)));
      }
      markDepth('1');
    }
    classSort = button(bar, 'modelClassSort', '', local('Название', 'Name'), () => sortClasses(next(classDirection)));
    classSort.title = local('Сортировка внутри ветви', 'Sort within each branch');
    classSort.dataset.direction = '0';
  }
  function markDepth(value) {
    activeDepth = value;
    for (const item of depthButtons) item.setAttribute('aria-pressed', String(item.dataset.modelDepth === value));
  }
  function setDepth(value) {
    markDepth(value);
    for (const branch of branches) branch.expand(value === 'all' || branch.depth < Number(value));
  }
  function captureTree(tree) {
    const open = tree ? tree.open : branches.filter(({ children }) => children && !children.hidden);
    return { depth: tree ? tree.depth : activeDepth, expanded: open.map(({ panel }) => panel.id) };
  }
  function restoreTree(tree) {
    if (!isRecord(tree)) return noteSkipped();
    const validDepth = tree.depth === '1' || depthButtons.some((button) => button.dataset.modelDepth === tree.depth);
    if (!validDepth && tree.depth !== '') noteSkipped();
    if (!strings(tree.expanded) || tree.expanded.some((id) => !branchByNode.get(anchors.get(id)?.parentElement)?.children)) {
      noteSkipped();
    }
    if (validDepth) {
      setDepth(tree.depth);
    } else if (strings(tree.expanded)) {
      const expanded = new Set(tree.expanded);
      for (const branch of branches) branch.expand(expanded.has(branch.panel.id));
      markDepth('');
    }
  }
  function next(direction) { return direction === 0 ? 1 : direction === 1 ? -1 : 0; }
  function sortClasses(direction) {
    classDirection = direction;
    classSort.dataset.direction = String(direction);
    for (const [parent, list] of siblings) {
      const sorted = direction ? [...list].sort((a, b) => direction * compare(a.title, b.title)) : list;
      for (const branch of sorted) parent.append(branch.node);
    }
    updateReset();
  }

  // Keep one set of indexed rows per logical table, even for multi-endpoint domains.
  const tables = [];
  let domains;
  // Persist the fixed model header keys, never positions in the rendered (possibly grouped) table.
  function mapFilters(filters, from, to) {
    if (!Array.isArray(filters) || filters.length > from.length) return [];
    const result = [];
    for (const filter of filters) {
      if (!isRecord(filter)) continue;
      const column = to[from.indexOf(filter.column)];
      if (column === undefined || result.some((item) => item.column === column)) continue;
      const { contains, values, exclude } = filter;
      if (contains !== undefined && (typeof contains !== 'string' || contains.length > 256)) continue;
      if (values !== undefined && (!Array.isArray(values) || values.length > 4096 ||
        !values.every((value) => typeof value === 'string' && value.length <= 4096))) continue;
      if (exclude !== undefined && (exclude !== true || !values?.length)) continue;
      if (!contains && !values) continue;
      result.push({ column, ...(contains && { contains }), ...(values && { values: [...values] }), ...(exclude && { exclude }) });
    }
    return result;
  }
  function captureTables() {
    const settings = {};
    for (const { key, container, filters, columns, labels, sort, direction } of tables) {
      const { scrollLeft, scrollTop } = container;
      if (!filters.length && !direction && !scrollLeft && !scrollTop) continue;
      settings[key] = {
        ...(filters.length && { filters: mapFilters(filters, columns, labels) }),
        ...(direction && { sort: labels[sort], direction }),
        ...(scrollLeft && { scrollLeft }), ...(scrollTop && { scrollTop })
      };
    }
    return settings;
  }
  function restoreScroll(settings) {
    if (!isRecord(settings)) return;
    for (const { key, container } of tables) {
      const position = settings[key];
      if (!isRecord(position)) continue;
      for (const axis of ['scrollLeft', 'scrollTop']) {
        const offset = position[axis];
        if (Number.isFinite(offset) && offset > 0) container[axis] = Math.min(offset, 2 ** 25);
        else if (offset !== undefined && offset !== 0) noteSkipped();
      }
    }
  }
  for (const table of root.querySelectorAll('table.cmdp-build-table')) {
    const body = table.tBodies[0];
    const headers = [...table.tHead.rows[0].cells];
    const labels = headers.map((th) => th.textContent);
    const columns = labels.map((_, index) => String(index));
    const rows = [...body.rows];
    const section = table.closest('[data-cmdp-model-section]');
    const isDomain = section.id === 'cmdp-build-domains' && !table.closest('details');
    // Most tables stay closed. Extract cell values only for a requested sort or filter.
    const values = new Map();
    function text(row, column) {
      if (!values.has(row)) values.set(row, []);
      const cache = values.get(row);
      return cache[column] ??= [...row.cells[column].childNodes].map((node) => node.matches?.('.cmdp-build-links')
        ? [...node.children].map((link) => link.textContent).join(', ') : node.textContent).join(' ').replace(/\s+/g, ' ').trim();
    }
    const container = table.parentElement;
    const state = { rows, eligible: [], filters: [], sort: -1, direction: 0, container, columns, labels, sortRows,
      panel: table.closest('details'), section: section.id.slice('cmdp-build-'.length) };
    state.key = state.panel?.id || section.id;
    const match = (input, filters) => viewerFilters.match(input, columns, '', filters, text);
    tables.push(state);
    const parents = new Map();
    const stack = [];
    for (const row of rows) {
      const level = Number(row.dataset.modelLevel || 0);
      stack.length = level;
      if (level) parents.set(row, stack[level - 1]);
      stack.push(row);
    }
    const byParent = Map.groupBy(rows, (row) => parents.get(row));
    const controls = make('div', container);
    controls.className = 'cmdp-model-filters';
    container.prepend(controls);
    controls.innerHTML = viewerFilterBar();
    const chips = make('span', controls);
    const head = table.tHead;
    headers.forEach((th, index) => {
      th.textContent = '';
      th.scope = 'col';
      const sort = button(th, 'modelSort', index, labels[index], () => sortRows(index));
      sort.title = local('Сортировать: ', 'Sort: ') + labels[index];
      sort.dataset.direction = '0';
      th.insertAdjacentHTML('beforeend', viewerColumnButton(columns[index], labels[index]));
    });
    if (isDomain) domains = domainGroups(state, body, headers, match);
    const controller = {
      labels,
      filters: () => state.filters,
      facets: (query) => viewerFilters.facets(state.eligible, columns, query, text),
      apply(filters) {
        state.filters = filters;
        refresh();
        if (isDomain && filters.length) domains.expandMatches();
      },
      reset() { this.apply([]); }
    };
    // A domain detail contains another independent table. Never delegate through its tbody.
    bindViewerFilters(head, controller);
    bindViewerFilters(controls, controller);
    function sortRows(index, direction = index === state.sort ? next(state.direction) : 1) {
      state.direction = direction;
      state.sort = state.direction ? index : -1;
      headers.forEach((th, i) => {
        const dir = state.sort === i ? state.direction : 0;
        th.firstChild.dataset.direction = String(dir);
        if (dir) th.setAttribute('aria-sort', dir > 0 ? 'ascending' : 'descending');
        else th.removeAttribute('aria-sort');
      });
      const ordered = [];
      function visit(parent) {
        const children = byParent.get(parent);
        if (!children) return;
        const sorted = state.direction ? [...children].sort((a, b) => state.direction * compare(text(a, index), text(b, index))) : children;
        for (const row of sorted) {
          ordered.push(row);
          visit(row);
        }
      }
      visit(undefined);
      if (isDomain) domains.order(ordered);
      else body.replaceChildren(...ordered);
      updateReset();
    }
    state.clear = () => {
      state.filters = [];
      if (state.direction) sortRows(state.sort, 0);
    };
    state.filter = (visible) => {
      state.eligible = rows.filter((row) => visible.has(row));
      const matched = match(state.eligible, state.filters);
      state.matches = matched.length;
      if (state.filters.length) {
        for (const row of state.eligible) visible.delete(row);
        for (const row of matched) visible.add(row);
      }
      // Preserve the path to a matching hierarchical lookup value, not unrelated siblings.
      if (parents.size) {
        for (const row of matched) {
          for (let parent = parents.get(row); parent && !visible.has(parent); parent = parents.get(parent)) visible.add(parent);
        }
      }
      const active = state.filters.length > 0;
      controls.hidden = !active;
      if (active || state.wasActive) {
        syncViewerFilters(controls, state.filters, '', matched.length, state.eligible.length);
        chips.replaceChildren();
        for (const filter of state.filters) {
          const name = labels[filter.column];
          const chip = button(chips, 'modelRemove', filter.column, name + ' ×', () => {
            controller.apply(state.filters.filter((item) => item !== filter));
            head.querySelector('[data-model-sort="' + filter.column + '"]')?.focus({ preventScroll: true });
          });
          chip.title = local('Сбросить фильтр: ', 'Clear filter: ') + name;
          chip.setAttribute('aria-label', chip.title);
        }
        for (const trigger of head.querySelectorAll('[data-viewer-column-filter]')) {
          const on = state.filters.some((filter) => filter.column === trigger.dataset.viewerColumnFilter);
          trigger.toggleAttribute('data-active', on);
          trigger.setAttribute('aria-pressed', String(on));
        }
      }
      state.wasActive = active;
    };
  }

  function domainGroups(state, body, headers, match) {
    const bar = heading('domains');
    const modes = segment(bar, local('Группировка', 'Group by'));
    const grouping = { source: 1, destination: 2, flat: -1 };
    let groupedBy = 'source';
    let groups;
    let ordered = state.rows;
    let searching = false;
    let expanded = new Set();
    const byPanel = new Map();
    const byRow = new Map();
    const modeButtons = Object.keys(grouping).map((mode) => button(modes, 'modelGroup', mode,
      mode === 'flat' ? local('Без группировки', 'Ungrouped') : headers[grouping[mode]].firstChild.textContent,
      () => groupBy(mode)));
    const actions = segment(bar, local('Группы', 'Groups'));
    button(actions, 'modelGroups', 'expand', local('Развернуть все', 'Expand all'), () => expandAll(true));
    button(actions, 'modelGroups', 'collapse', local('Свернуть все', 'Collapse all'), () => expandAll(false));

    for (const row of state.rows) {
      const id = row.cells[0].querySelector('a')?.hash.slice(1);
      const panel = anchors.get(id);
      const record = { row, panel, occurrences: [], source: endpoints(row, 1), destination: endpoints(row, 2) };
      byRow.set(row, record);
      if (!panel) continue;
      byPanel.set(panel, record);
      const detail = doc.createElement('tr');
      detail.dataset.modelDetail = '';
      make('td', detail).append(panel);
      // Keep the panel in its section until its nested table has been indexed.
      body.append(detail);
      record.detail = detail;
      panel.addEventListener('toggle', () => {
        if (panel.open) return;
        // One panel moves between occurrences. Return to the link in its current host row.
        if (!detail.hidden && panel.contains(doc.activeElement)) {
          detail.previousElementSibling?.cells[0]?.querySelector('a')?.focus();
        }
        detail.hidden = true;
      });
    }
    function endpoints(row, index) {
      const links = row.cells[index].firstElementChild;
      const names = JSON.parse(links.dataset.modelEndpoints);
      if (!names.length) return [{ key: '' }];
      return names.map((key, i) => ({ key, link: links.children[i] }));
    }
    function groupBy(mode, restoredExpansion = false) {
      groupedBy = mode;
      const index = grouping[mode];
      for (const node of modeButtons) node.setAttribute('aria-pressed', String(node.dataset.modelGroup === mode));
      actions.hidden = index < 0;
      headers.forEach((header, i) => { header.hidden = i === index; });
      const lists = new Map();
      for (const row of ordered) {
        const record = byRow.get(row);
        record.occurrences = [];
        if (record.detail) record.detail.cells[0].colSpan = headers.length - (index < 0 ? 0 : 1);
        for (const { key, link } of index < 0 ? [{ key: '' }] : record[mode]) {
          if (!lists.has(key)) lists.set(key, { key: mode + ':' + key, link, rows: [] });
          const group = lists.get(key);
          const occurrence = { group, record };
          group.rows.push(occurrence);
          record.occurrences.push(occurrence);
        }
      }
      groups = [...lists.values()].sort((a, b) => compare(a.link?.textContent || '', b.link?.textContent || ''));
      const fragment = doc.createDocumentFragment();
      for (const group of groups) {
        if (index >= 0) {
          const title = group.link?.textContent || local('Не задано', 'Not specified');
          group.heading = make('tr', fragment);
          const cell = make('th', group.heading);
          cell.colSpan = headers.length - 1;
          const line = make('div', cell);
          line.className = 'cmdp-model-group';
          const toggle = button(line, 'modelGroupToggle', group.key, '', () => {
            setExpanded(group, !isExpanded(group));
            display();
          });
          group.toggle = toggle;
          toggle.setAttribute('aria-label', title);
          toggle.title = title;
          if (group.link) {
            line.append(group.link.cloneNode(true));
            const key = group.key.slice(mode.length + 1);
            if (key !== title) make('code', line, key);
          } else make('span', line, title);
          group.count = make('span', line);
          group.count.className = 'pill';
        }
        // Keep a unique link target even before the first expansion.
        for (const occurrence of group.rows) {
          const { record } = occurrence;
          if (record.occurrences[0] !== occurrence) continue;
          const anchor = index < 0 ? record.row : doc.createElement('tr');
          anchor.id = record.row.id;
          anchor.hidden = true;
          occurrence.node = anchor;
          fragment.append(anchor);
          if (record.detail) fragment.append(record.detail);
        }
      }
      body.replaceChildren(fragment);
      if (!restoredExpansion && (searching || state.filters.length)) expandAll(true);
      else display();
    }
    // Search, facets and sorting use the original row. Do not duplicate the
    // list of N endpoints in each of its N groups, even as hidden markup.
    function mount(group) {
      const index = grouping[groupedBy];
      const fragment = doc.createDocumentFragment();
      for (const occurrence of group.rows) {
        const { record } = occurrence;
        const row = occurrence.node ??= doc.createElement('tr');
        if (!row.cells.length) {
          row.dataset.resultRow = '';
          for (const cell of record.row.cells) {
            if (cell.cellIndex !== index) row.append(cell.cloneNode(true));
          }
        }
        fragment.append(row);
      }
      if (group.heading) group.heading.after(fragment);
      else body.append(fragment);
      group.mounted = true;
    }
    function isExpanded(group) { return !group.heading || expanded.has(group.key); }
    function setExpanded(group, value) {
      if (value) expanded.add(group.key);
      else expanded.delete(group.key);
    }
    function expandAll(value) {
      for (const group of groups) setExpanded(group, value);
      display();
    }
    function display() {
      for (const group of groups) {
        const open = isExpanded(group);
        const count = group.rows.filter(({ record }) => record.matched).length;
        if (open && count && !group.mounted) mount(group);
        for (const { node, record } of group.rows) {
          if (node) node.hidden = !open || !record.matched;
        }
        if (!group.heading) continue;
        group.toggle.setAttribute('aria-expanded', String(open));
        group.heading.hidden = count === 0;
        group.count.textContent = String(count);
      }
      // A multi-endpoint domain has exactly one attribute table and one stable anchor.
      for (const record of byPanel.values()) {
        const { detail, panel, occurrences } = record;
        const visible = occurrences.filter(({ node }) => node && !node.hidden);
        const host = visible.find(({ group }) => group.key === record.activeGroup) || visible[0];
        if (host && host.node !== detail.previousElementSibling) host.node.after(detail);
        detail.hidden = !host || !panel.open;
      }
      const expandable = groups.filter((group) => group.heading && !group.heading.hidden);
      actions.firstChild.disabled = expandable.every(isExpanded);
      actions.lastChild.disabled = !expandable.some(isExpanded);
    }
    function restore(saved, query) {
      if (!isRecord(saved)) {
        noteSkipped();
        return false;
      }
      if (typeof saved.mode === 'string' && Object.hasOwn(grouping, saved.mode)) groupedBy = saved.mode;
      else noteSkipped();
      const valid = new Set(['flat:']);
      const pending = new Set(Object.keys(isRecord(saved.active) ? saved.active : {}));
      if (!isRecord(saved.active)) noteSkipped();
      for (const record of byRow.values()) {
        const active = record.panel && saved.active?.[record.panel.id];
        for (const mode of ['source', 'destination']) {
          for (const endpoint of record[mode]) {
            const key = mode + ':' + endpoint.key;
            valid.add(key);
            if (active === key) {
              record.activeGroup = key;
              pending.delete(record.panel.id);
            }
          }
        }
      }
      if (pending.size) noteSkipped();
      function validGroups(keys) {
        if (!strings(keys)) return noteSkipped();
        const kept = keys.filter((key) => valid.has(key));
        if (kept.length !== keys.length) noteSkipped();
        return new Set(kept);
      }
      if (query) searching = validGroups(saved.beforeSearch);
      const open = validGroups(saved.expanded);
      if (!open) return false;
      expanded = open;
      return true;
    }
    return {
      state,
      capture() {
        const active = {};
        for (const [panel, record] of byPanel) {
          if (record.activeGroup && record.activeGroup !== 'flat:') active[panel.id] = record.activeGroup;
        }
        return { mode: groupedBy, expanded: [...expanded], active, ...(searching && { beforeSearch: [...searching] }) };
      },
      order(rows) {
        ordered = rows;
        if (!groups) return;
        const rank = new Map(rows.map((row, i) => [row, i]));
        for (const group of groups) {
          group.rows.sort((a, b) => rank.get(a.record.row) - rank.get(b.record.row));
          if (group.mounted) mount(group);
        }
        display();
      },
      expandMatches() { expandAll(true); },
      includeDetails(visible) {
        for (const { row, panel } of byPanel.values()) {
          if (!visible.has(row) && [...panel.querySelectorAll('tr[data-result-row]')].some((item) => visible.has(item))) {
            visible.add(row);
          }
        }
      },
      excluded(target) {
        const record = byPanel.get(target) || byRow.get(target);
        return record && !state.eligible.includes(record.row);
      },
      update(query, changed, visible, saved) {
        const restoredExpansion = saved !== undefined && restore(saved, query);
        if (query && !searching) searching = new Set(expanded);
        if (!query && searching) {
          expanded = searching;
          searching = false;
        }
        for (const record of byRow.values()) {
          record.matched = visible.has(record.row);
          if (record.panel) {
            record.panel.hidden = false;
          }
        }
        if (!groups) groupBy(groupedBy, restoredExpansion);
        else if (query && changed) expandAll(true);
        else display();
      },
      reveal(target, link) {
        const record = byPanel.get(target) || byRow.get(target);
        if (!record) return;
        if (!record.matched && state.filters.length) {
          state.filters = state.filters.filter((filter) => match([record.row], [filter]).length);
          refresh();
        }
        const clicked = link?.closest('tr');
        const owner = link?.closest('[data-cmdp-model-class]');
        const host = record.occurrences.find(({ node }) => clicked && node === clicked)
          || record.occurrences.find(({ group }) => owner && group.link?.hash === '#' + owner.id)
          || record.occurrences[0];
        record.activeGroup = host.group.key;
        setExpanded(host.group, true);
        const close = target === record.panel && clicked && host.node === clicked &&
          clicked.nextElementSibling === record.detail && target.open;
        if (target === record.panel) {
          target.open = !close;
        }
        display();
        if (close) return false;
        return target === record.panel ? target : host.node;
      }
    };
  }

  let lastQuery = '';
  function updateReset() {
    reset.disabled = !search.value && !inherited?.checked && !classDirection &&
      !tables.some((state) => state.filters.length || state.direction);
  }
  function resetAll() {
    search.value = '';
    if (inherited) inherited.checked = false;
    if (classDirection) sortClasses(0);
    for (const table of tables) table.clear();
    refresh();
    search.focus({ preventScroll: true });
  }
  return {
    capture() {
      return {
        classDirection, tree: captureTree(), tables: captureTables(),
        ...(savedTree && { treeBeforeSearch: captureTree(savedTree) }),
        ...(domains && { domains: domains.capture() })
      };
    },
    restore(saved) {
      if (classSort && isDirection(saved.classDirection)) sortClasses(saved.classDirection);
      else if (saved.classDirection !== 0) noteSkipped();
      if (Boolean(domains) !== (saved.domains !== undefined)) noteSkipped();
      if (search.value.trim()) restoreTree(saved.treeBeforeSearch);
      if (!isRecord(saved.tables)) return noteSkipped();
      const pending = new Set(Object.keys(saved.tables));
      for (const table of tables) {
        if (!pending.delete(table.key)) continue;
        const settings = saved.tables[table.key];
        if (!isRecord(settings)) {
          noteSkipped();
          continue;
        }
        table.filters = mapFilters(settings.filters, table.labels, table.columns);
        if (settings.filters !== undefined && (!Array.isArray(settings.filters) || table.filters.length !== settings.filters.length)) noteSkipped();
        const index = table.labels.indexOf(settings.sort);
        if (index >= 0 && isDirection(settings.direction)) table.sortRows(index, settings.direction);
        else if (settings.sort !== undefined || settings.direction !== undefined) noteSkipped();
      }
      if (pending.size) noteSkipped();
    },
    filterRows(visible) {
      domains?.includeDetails(visible);
      for (const table of tables) table.filter(visible);
    },
    update(query, shown, visibleRows, { restore, revealMatches }) {
      if (query && !savedTree) {
        savedTree = { depth: activeDepth, open: branches.filter((item) => item.children && !item.children.hidden) };
      }
      if (!query && savedTree) {
        const open = new Set(savedTree.open);
        for (const branch of branches) branch.expand(open.has(branch));
        markDepth(savedTree.depth);
        savedTree = null;
      }
      for (let i = branches.length - 1; i >= 0; i--) {
        const branch = branches[i];
        branch.updateCount();
        const hasChild = branch.children?.querySelector(':scope > [data-model-branch]:not([hidden])');
        branch.node.hidden = Boolean(query) && !shown.has(branch.panel) && !hasChild;
        branch.panel.hidden = false;
        if (branch.arrow) {
          branch.arrow.disabled = !hasChild;
          if (revealMatches) branch.expand(Boolean(hasChild));
        }
      }
      if (revealMatches) markDepth('');
      if (restore) restoreTree(restore.tree);
      domains?.update(query, query !== lastQuery, visibleRows, restore?.domains);
      lastQuery = query;
      // A panel with zero matches must still expose its active filter controls.
      // Count matching panels separately from visible navigation and filter hosts.
      const filteredSections = new Set();
      const excluded = new Set();
      for (const table of tables) {
        if (!table.filters.length) continue;
        filteredSections.add(table.section);
        if (table.panel && !table.matches) excluded.add(table.panel);
      }
      const matches = (panel) => (!query || shown.has(panel)) && !excluded.has(panel);
      let hasResults = !query && !filteredSections.size;
      for (const { link, original, key } of summaries) {
        const filtered = query || filteredSections.has(key);
        let count = 0;
        if (key === 'domains') count = domains?.state.rows.filter((row) => visibleRows.has(row)).length || 0;
        else if (key === 'classes') count = branches.filter(({ panel }) => matches(panel)).length;
        else count = lookups.filter(matches).length;
        if (count) hasResults = true;
        link.textContent = filtered ? original.replace(/\d+$/, (total) => count + ' / ' + total) : original;
      }
      updateReset();
      if (restore) restoreScroll(restore.tables);
      return hasResults;
    },
    excluded(target) {
      return domains?.excluded(target) ?? (target.closest('[data-model-branch]') || target).hidden;
    },
    reveal(target, link) {
      let branch = target.closest('[data-model-branch]');
      while ((branch = branch?.parentElement.closest('[data-model-branch]'))) {
        const item = branchByNode.get(branch);
        if (item.children.hidden) markDepth('');
        item.expand(true);
      }
      return domains?.reveal(target, link);
    }
  };
}
