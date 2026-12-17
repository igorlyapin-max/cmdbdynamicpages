export function initializeCmdbModelView(root, { initialHash = '', createControls, viewer } = {}) {
  if (root.dataset.cmdpModelReady === 'true') return;
  root.dataset.cmdpModelReady = 'true';
  const doc = root.ownerDocument;
  const panelSelector = 'details[data-result-row]';
  const allowed = new Set(['table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
    'p', 'br', 'div', 'span', 'ul', 'ol', 'li', 'strong', 'b', 'em', 'i', 'u', 's', 'code', 'pre', 'blockquote']);
  const discard = new Set(['script', 'style', 'iframe', 'object', 'embed', 'form', 'input',
    'button', 'textarea', 'template', 'audio', 'video']);
  const htmlNamespace = 'http://www.w3.org/1999/xhtml';

  function renderHelp(container) {
    const encoded = container.querySelector('template');
    if (!encoded) return;
    const parser = doc.createElement('template');
    parser.innerHTML = encoded.content.textContent;
    // Never adopt parsed nodes into the live document. Rebuild only harmless markup.
    const fragment = doc.createDocumentFragment();
    const stack = [];
    const enqueue = (input, output) => {
      for (let index = input.childNodes.length - 1; index >= 0; index--) {
        stack.push([input.childNodes[index], output]);
      }
    };
    enqueue(parser.content, fragment);
    while (stack.length) {
      const [node, output] = stack.pop();
      if (node.nodeType === 3) {
        output.appendChild(doc.createTextNode(node.data));
        continue;
      }
      if (node.nodeType !== 1 || node.namespaceURI !== htmlNamespace || discard.has(node.localName)) continue;
      let parent = output;
      if (allowed.has(node.localName)) {
        parent = doc.createElement(node.localName);
        if (node.localName === 'td' || node.localName === 'th') {
          for (const name of ['colspan', 'rowspan']) {
            const value = node.getAttribute(name);
            if (value && /^[1-9][0-9]{0,2}$/.test(value)) parent.setAttribute(name, value);
          }
        }
        output.appendChild(parent);
      }
      enqueue(node, parent);
    }
    container.replaceChildren(fragment);
  }

  root.querySelectorAll('[data-cmdp-model-help]').forEach(renderHelp);
  const search = root.querySelector('[data-result-filter]');
  const inherited = root.querySelector('[data-cmdp-model-inherited-toggle]');
  // Published v00.00.00.33 HTML identifies these sections only by their IDs.
  const sectionSelector = '[data-cmdp-model-section], section:is(#cmdp-build-classes, #cmdp-build-domains, #cmdp-build-lookups)';
  const sections = [...root.querySelectorAll(sectionSelector)];
  const noMatches = root.querySelector('[data-cmdp-model-no-matches]');
  const normalize = (value) => value.replace(/\s+/g, ' ').trim().toLowerCase();
  const label = (element) => normalize(element?.textContent || '');
  const panels = [...root.querySelectorAll(panelSelector)];
  const panelsInfo = new Map(panels.map((panel) => [panel, {
    parent: panel.parentElement.closest(panelSelector),
    section: panel.closest(sectionSelector),
    heading: normalize([...panel.querySelector(':scope > summary').childNodes]
      .filter((node) => !node.matches?.('[data-model-counts]')).map((node) => node.textContent).join(' ')),
    context: normalize([panel.dataset.filterText ?? panel.dataset.cmdpModelSearchContext ?? '', label(panel.querySelector(':scope > .cmdp-build-related'))].join(' '))
  }]));
  const rows = [...root.querySelectorAll('[data-result-row]')].filter((node) => !panelsInfo.has(node)).map((node) => ({
    node, panel: node.closest(panelSelector), section: node.closest(sectionSelector),
    inherited: node.hasAttribute('data-cmdp-model-inherited'),
    text: normalize([node.dataset.filterText || '', label(node)].join(' '))
  }));
  const anchors = new Map([...root.querySelectorAll('[id]')].map((node) => [node.id, node]));
  let disclosureBeforeSearch = null;
  const controls = root.querySelector('[data-model-heading]') ? createControls(root, viewer, applyFilter, anchors) : null;

  function applyFilter() {
    const query = normalize(search?.value || '');
    if (query && !disclosureBeforeSearch) {
      disclosureBeforeSearch = new Map(panels.map((panel) => [panel, panel.open]));
    }
    if (!query && disclosureBeforeSearch) {
      for (const [panel, wasOpen] of disclosureBeforeSearch) panel.open = wasOpen;
      disclosureBeforeSearch = null;
    }
    const headings = new Set();
    const shown = new Set();
    const visibleRows = new Set();
    const visibleSections = new Set();
    if (query) {
      for (const [panel, info] of panelsInfo) {
        // An index hit reveals the panel, not all of its rows.
        if (info.heading.includes(query)) headings.add(panel);
        if (`${info.heading} ${info.context}`.includes(query)) {
          shown.add(panel);
          visibleSections.add(info.section);
        }
      }
    }
    for (const row of rows) {
      if (row.inherited && !inherited?.checked) continue;
      if (!query || headings.has(row.panel) || row.text.includes(query)) {
        visibleRows.add(row.node);
        visibleSections.add(row.section);
        if (row.panel) shown.add(row.panel);
        let ancestor = !controls && row.node.parentElement.closest('[data-result-row]');
        while (ancestor && root.contains(ancestor) && !panelsInfo.has(ancestor)) {
          visibleRows.add(ancestor);
          ancestor = ancestor.parentElement.closest('[data-result-row]');
        }
      }
    }
    controls?.filterRows(visibleRows);
    for (let index = panels.length - 1; index >= 0; index--) {
      const panel = panels[index];
      const { parent } = panelsInfo.get(panel);
      if (shown.has(panel) && parent) shown.add(parent);
    }
    for (const { node } of rows) {
      const hide = !visibleRows.has(node);
      if (node.hidden !== hide) node.hidden = hide;
    }
    for (const panel of panels) {
      panel.hidden = Boolean(query) && !shown.has(panel);
      if (query && !panel.hidden) panel.open = true;
    }
    for (const section of sections) section.hidden = Boolean(query) && !visibleSections.has(section);
    const hasResults = controls?.update(query, shown, visibleRows);
    if (noMatches) noMatches.hidden = hasResults ?? (!query || sections.some((section) => !section.hidden));
  }

  function navigate(hash, link) {
    if (!hash.startsWith('#cmdp-build-')) return false;
    let id;
    try { id = decodeURIComponent(hash.slice(1)); } catch { return false; }
    let target = anchors.get(id);
    if (!target) return false;
    if (search?.value && (controls ? controls.excluded(target) : target.closest('[hidden]'))) {
      search.value = '';
      applyFilter();
    }
    const revealed = controls?.reveal(target, link);
    if (revealed === false) return true;
    target = revealed || target;
    for (let node = target; node && node !== root; node = node.parentElement) {
      if (node.localName === 'details') node.open = true;
    }
    const focus = target.querySelector(':scope > summary, :scope > h2, :scope > [data-model-heading] > h2') || target;
    if (!focus.matches('summary')) focus.tabIndex = -1;
    focus.focus({ preventScroll: true });
    focus.scrollIntoView({ block: 'center', inline: 'nearest' });
    // Align the domain name, not the indented attribute summary, on narrow screens.
    const domains = focus.closest('#cmdp-build-domains > .table-wrap');
    if (domains) domains.scrollLeft = 0;
    if (controls) {
      root.querySelector('[data-model-target]')?.removeAttribute('data-model-target');
      focus.setAttribute('data-model-target', '');
    }
    return true;
  }

  search?.addEventListener('input', (event) => {
    event.stopPropagation();
    applyFilter();
  });
  inherited?.addEventListener('change', applyFilter);
  root.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey ||
      event.shiftKey || event.altKey) return;
    const link = event.target.closest?.('a[href^="#cmdp-build-"]');
    if (link && root.contains(link) && navigate(link.getAttribute('href'), link)) event.preventDefault();
  });
  if (controls) applyFilter();
  if (initialHash) navigate(initialHash);
}
