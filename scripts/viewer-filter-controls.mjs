export const viewerFilterStyles = `
  .viewer-filter-bar{display:inline-flex;vertical-align:middle;align-items:center;gap:6px;flex-wrap:wrap;min-height:32px;max-width:100%;font-size:13px}
  .viewer-filter-bar [hidden],.viewer-filter-menu [hidden]{display:none!important}
  .viewer-filter-bar [data-filter-summary]{color:var(--muted);font-variant-numeric:tabular-nums}
  .runtime-large-filter:has(.viewer-filter-bar){display:flex;gap:8px;flex-wrap:wrap;align-items:center;max-width:none}
  .runtime-large-filter input[data-large-row-search]{flex:1 1 180px;max-width:320px}
  .viewer-filter-bar button,.viewer-filter-menu button{padding:5px 9px;min-height:30px;white-space:normal}
  .viewer-column-filter{display:inline-grid;place-items:center;vertical-align:middle;margin-inline-start:4px;width:28px;height:28px;padding:0;border:1px solid transparent;background:transparent;color:inherit}
  .viewer-column-filter:hover,.viewer-column-filter[aria-expanded=true]{border-color:var(--accent);color:var(--accent);background:var(--panel)}
  .viewer-column-filter[data-active]{background:var(--accent);color:white}
  .viewer-column-filter[data-active] svg{fill:currentColor}
  .viewer-filter-menu{position:fixed;z-index:10000;box-sizing:border-box;display:flex;flex-direction:column;gap:8px;width:min(340px,calc(100vw - 16px));max-height:calc(100dvh - 16px);padding:12px;overflow:auto;border:1px solid var(--line);border-radius:6px;background:var(--panel);box-shadow:0 8px 24px #11182722;color:var(--text);font-size:14px;overflow-wrap:anywhere}
  .viewer-filter-menu>*{flex:none}
  .viewer-filter-menu header,.viewer-filter-menu footer,.viewer-filter-menu label,.viewer-filter-menu .filter-line{display:flex;gap:8px;align-items:center;justify-content:space-between;min-height:30px;margin:0;padding:0;background:none;border:none;position:static;color:inherit}
  .viewer-filter-menu header{flex-direction:row;flex-wrap:nowrap}
  .viewer-filter-menu header strong{max-height:3em;overflow:auto}
  .viewer-filter-menu [data-filter-apply]{background:var(--accent);color:white}
  .viewer-filter-menu label{justify-content:flex-start;cursor:pointer;font-weight:400}
  .viewer-filter-menu label span{flex:1;min-width:0;white-space:pre-wrap}
  .viewer-filter-menu small{color:var(--muted);font-variant-numeric:tabular-nums}
  .viewer-filter-menu input[type=checkbox]{height:16px;width:16px;flex:none;accent-color:var(--accent);margin:0}
  .viewer-filter-menu input[type=search]{width:100%;min-width:0}
  .viewer-filter-menu .filter-options{overflow:auto;overscroll-behavior:contain;max-height:220px;min-height:70px;flex:0 1 auto;border-block:1px solid var(--line)}
  .viewer-filter-menu .filter-options label{padding:3px}
  .viewer-filter-menu .filter-options label:is(:hover,:focus-within){background:var(--bg)}
  .viewer-filter-menu .filter-actions{display:grid;gap:6px}
  .viewer-filter-menu [data-csv-choice]{display:flex;justify-content:space-between;align-items:center;gap:10px;text-align:left}
  .viewer-filter-menu :focus-visible,.viewer-filter-bar :focus-visible,.viewer-column-filter:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
  @media(max-width:768px){
    .viewer-filter-menu button,.viewer-filter-menu label,.viewer-filter-menu input[type=search],.viewer-filter-bar button,.viewer-column-filter{min-height:44px;min-width:44px}
    .runtime-large-filter input[data-large-row-search]{max-width:none}
  }
`;

// Embedded in the standalone Viewer; no module-scoped dependencies.
export function createViewerFilterControls(t, escapeHtml, language) {
  const fmt = (n) => n.toLocaleString(language());
  let active;
  function dismissViewerMenu(restore = false) {
    if (!active) return;
    const { panel, trigger, events } = active;
    active = null;
    events.abort();
    panel.remove();
    trigger.setAttribute('aria-expanded', 'false');
    if (restore && trigger.isConnected) trigger.focus({ preventScroll: true });
  }

  function open(trigger, title, content) {
    if (active?.trigger === trigger) return dismissViewerMenu(true);
    dismissViewerMenu();
    const panel = document.createElement('div');
    const events = new AbortController();
    const { signal } = events;
    active = { trigger, panel, events };
    panel.className = 'viewer-filter-menu';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', title);
    panel.innerHTML = '<header><strong>' + escapeHtml(title) + '</strong><button type="button" data-close aria-label="' +
      escapeHtml(t('vfClose')) + '">&times;</button></header>' + content;
    document.body.append(panel);
    trigger.setAttribute('aria-expanded', 'true');
    const find = (selector) => panel.querySelector(selector);
    find('[data-close]').onclick = () => dismissViewerMenu(true);
    function place() {
      if (signal.aborted) return;
      if (!trigger.isConnected) return dismissViewerMenu();
      const rect = trigger.getBoundingClientRect();
      const viewport = window.visualViewport;
      const left = (viewport?.offsetLeft || 0) + 8;
      const top = (viewport?.offsetTop || 0) + 8;
      const width = (viewport?.width || document.documentElement.clientWidth) - 16;
      const height = (viewport?.height || innerHeight) - 16;
      panel.style.maxWidth = width + 'px';
      panel.style.maxHeight = height + 'px';
      panel.style.left = Math.max(left, Math.min(rect.left, left + width - panel.offsetWidth)) + 'px';
      const above = rect.top - 4 - panel.offsetHeight;
      const last = top + height - panel.offsetHeight;
      panel.style.top = Math.max(top, rect.bottom + 4 <= last ? rect.bottom + 4 : above >= top ? above : last) + 'px';
    }
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    observer.observe(trigger);
    signal.addEventListener('abort', () => observer.disconnect());
    window.addEventListener('resize', place, { signal });
    window.visualViewport?.addEventListener('resize', place, { signal });
    document.addEventListener('pointerdown', (event) => {
      if (!panel.contains(event.target) && !trigger.contains(event.target)) dismissViewerMenu();
    }, { capture: true, signal });
    document.addEventListener('scroll', (event) => {
      if (!panel.contains(event.target)) place();
    }, { capture: true, signal });
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        dismissViewerMenu(true);
      } else if (event.key === 'Tab') {
        const enabled = [...panel.querySelectorAll('input,button')].filter((node) => !node.disabled && node.offsetHeight);
        const first = enabled[0];
        const last = enabled.at(-1);
        if (event.target === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
    });
    place();
    return { panel, find, signal };
  }

  function viewerColumnButton(column, label) {
    const name = escapeHtml(t('vfColumn', { name: label || column }));
    /* Lucide filter, lucide-static 0.468.0 (ISC).
     * Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT).
     * All other copyright (c) for Lucide are held by Lucide Contributors 2022.
     * Permission to use, copy, modify, and/or distribute this software for any purpose with or without
     * fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.
     * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE
     * INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE
     * FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
     * LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
     * ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
     */
    return '<button type="button" class="viewer-column-filter" title="' + name + '" aria-label="' + name +
      '" aria-haspopup="dialog" aria-expanded="false" data-viewer-column-filter="' + escapeHtml(column) +
      '"><svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">' +
      '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg></button>';
  }
  function viewerFilterBar() {
    return '<span class="viewer-filter-bar"><button type="button" data-filter-list aria-haspopup="dialog" aria-expanded="false" hidden></button>' +
      '<button type="button" data-filter-clear hidden>' + escapeHtml(t('vfClearAll')) +
      '</button><span data-filter-summary role="status"></span></span>';
  }
  function syncViewerFilters(wrapper, filters, search, total, unfilteredTotal) {
    const list = wrapper.querySelector('[data-filter-list]');
    if (!list) return;
    list.hidden = !filters.length;
    list.textContent = t('vfList') + ' (' + filters.length + ')';
    wrapper.querySelector('[data-filter-clear]').hidden = !filters.length && !search;
    wrapper.querySelector('[data-filter-summary]').textContent = Number.isSafeInteger(total) && Number.isSafeInteger(unfilteredTotal)
      ? t('vfCounts', { count: fmt(total), total: fmt(unfilteredTotal) }) : '';
    for (const button of wrapper.querySelectorAll('[data-viewer-column-filter]')) {
      const on = filters.some((filter) => filter.column === button.dataset.viewerColumnFilter);
      button.toggleAttribute('data-active', on);
      button.setAttribute('aria-pressed', String(on));
    }
  }

  function edit(trigger, controller) {
    const column = trigger.dataset.viewerColumnFilter;
    const filters = controller.filters();
    const previous = filters.find((filter) => filter.column === column);
    const others = filters.filter((filter) => filter.column !== column);
    const changed = new Set(previous?.values);
    // A complement set also covers values on pages the user hasn't loaded.
    let all = !previous?.values || previous.exclude === true;
    const field = (attribute, key) => '<input type="search" maxlength="256" ' + attribute +
      ' placeholder="' + escapeHtml(t(key)) + '" aria-label="' + escapeHtml(t(key)) + '">';
    const menu = open(trigger, controller.labels?.[column] || column,
      field('data-filter-contains', 'vfContains') + field('data-filter-values-search', 'vfFind') +
      '<label><input type="checkbox" data-filter-all>' + escapeHtml(t('vfAll')) + '</label>' +
      '<div class="filter-options"></div><div class="filter-line"><button type="button" data-prev aria-label="' +
      escapeHtml(t('vfPrev')) + '">&lsaquo;</button><small role="status"></small><button type="button" data-next aria-label="' +
      escapeHtml(t('vfNext')) + '">&rsaquo;</button></div><footer><button type="button" data-reset>' +
      escapeHtml(t('vfReset')) + '</button><button type="button" data-filter-apply>' + escapeHtml(t('vfApply')) + '</button></footer>');
    if (!menu) return;
    const { find, signal } = menu;
    const list = find('.filter-options');
    const master = find('[data-filter-all]');
    const contains = find('[data-filter-contains]');
    const input = find('[data-filter-values-search]');
    const status = find('[role=status]');
    const prev = find('[data-prev]');
    const next = find('[data-next]');
    status.tabIndex = -1;
    let total;
    let cleared = false;
    let unavailable = 0;
    contains.value = previous?.contains || '';
    function sync() {
      const toggled = changed.size - unavailable;
      master.indeterminate = toggled > 0 && toggled !== total;
      master.checked = all ? !toggled : toggled > 0 && toggled === total;
      for (const node of list.querySelectorAll('input')) node.checked = all !== changed.has(node.value);
    }
    master.onchange = () => {
      all = master.checked;
      changed.clear();
      cleared = true;
      unavailable = 0;
      sync();
    };
    list.onchange = ({ target }) => {
      if (all === target.checked) changed.delete(target.value);
      else changed.add(target.value);
      sync();
    };
    let pending;
    let timer;
    let offset = 0;
    function stop() {
      clearTimeout(timer);
      pending?.abort();
      list.replaceChildren();
      prev.disabled = next.disabled = true;
      status.textContent = t('vfLoading');
    }
    signal.addEventListener('abort', stop);
    async function load(start) {
      const pager = document.activeElement;
      if (pager === prev || pager === next) status.focus({ preventScroll: true });
      stop();
      pending = new AbortController();
      const current = pending.signal;
      try {
        const page = await controller.facets({ column, columnFilters: filters, valueSearch: input.value,
          offset: start, limit: 50 }, current);
        if (current.aborted) return;
        if (!input.value) {
          total = page.total;
          unavailable = cleared ? 0 : page.unavailable || 0;
        }
        offset = start;
        for (const { value, count } of page.items) {
          const line = document.createElement('label');
          line.innerHTML = '<input type="checkbox" data-filter-option><span></span><small></small>';
          line.firstChild.value = value;
          line.querySelector('span').textContent = value || t('vfEmpty');
          line.lastChild.textContent = fmt(count);
          list.append(line);
        }
        list.scrollTop = 0;
        prev.disabled = !offset;
        next.disabled = offset + page.items.length >= page.total;
        status.textContent = page.items.length ? fmt(offset + 1) + ' - ' + fmt(offset + page.items.length) +
          ' / ' + fmt(page.total) : t('vfNone');
        sync();
        if (document.activeElement === status) {
          const fallback = pager === next ? prev : next;
          (pager.disabled ? fallback : pager).focus({ preventScroll: true });
        }
      } catch {
        if (!current.aborted) status.textContent = t('vfFailed');
      }
    }
    prev.onclick = () => load(Math.max(0, offset - 50));
    next.onclick = () => load(offset + 50);
    input.oninput = () => { stop(); timer = setTimeout(() => load(0), 300); };
    find('[data-reset]').onclick = () => { dismissViewerMenu(true); controller.apply(others); };
    find('[data-filter-apply]').onclick = () => {
      const filter = { column };
      if (contains.value.trim()) filter.contains = contains.value.trim();
      if (!all || changed.size) {
        filter.values = [...changed];
        if (all) filter.exclude = true;
      }
      dismissViewerMenu(true);
      controller.apply(filter.values || filter.contains ? others.concat(filter) : others);
    };
    contains.onkeydown = (event) => { if (event.key === 'Enter') find('[data-filter-apply]').click(); };
    sync();
    contains.focus({ preventScroll: true });
    load(0);
  }

  function bindViewerFilters(wrapper, controller) {
    wrapper.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      if (button.hasAttribute('data-viewer-column-filter')) return edit(button, controller);
      if (button.hasAttribute('data-filter-clear')) return controller.reset();
      if (!button.hasAttribute('data-filter-list')) return;
      const filters = controller.filters();
      const menu = open(button, t('vfList'), filters.map((filter, index) => {
        const pieces = [controller.labels?.[filter.column] || filter.column];
        if (filter.contains) pieces.push(t('vfContains') + ': ' + filter.contains);
        if (filter.values) pieces.push((filter.exclude ? t('vfExcept') + ': ' : '') +
          (filter.values.map((value) => value || t('vfEmpty')).join(', ') || t('vfNone')));
        return '<div class="filter-line"><span>' + escapeHtml(pieces.join(' · ')) +
          '</span><button type="button" data-remove="' + index + '" aria-label="' +
          escapeHtml(t('vfReset') + ': ' + pieces[0]) + '">&times;</button></div>';
      }).join(''));
      if (!menu) return;
      for (const remove of menu.panel.querySelectorAll('[data-remove]')) remove.onclick = () => {
        dismissViewerMenu(true);
        controller.apply(filters.filter((_, i) => i !== Number(remove.dataset.remove)));
      };
      menu.find('[data-remove]')?.focus();
    });
  }

  function chooseViewerCsv(button, enabled, total, unfilteredTotal, download) {
    if (!enabled) return download(false);
    const choice = (mode, label, count) => '<button type="button" data-csv-choice="' + mode + '"' +
      (!count ? ' disabled' : '') + '>' + escapeHtml(t(label)) + '<strong>' + fmt(count) + '</strong></button>';
    const menu = open(button, t('downloadCsv'), choice('filtered', 'vfCsvFiltered', total) + choice('all', 'vfCsvAll', unfilteredTotal));
    if (!menu) return;
    for (const option of menu.panel.querySelectorAll('[data-csv-choice]')) option.onclick = () => {
      dismissViewerMenu(true);
      if (!button.disabled) download(option.dataset.csvChoice === 'filtered');
    };
    (menu.find('[data-csv-choice]:enabled') || menu.find('[data-close]')).focus();
  }
  return { viewerColumnButton, viewerFilterBar, syncViewerFilters, bindViewerFilters, chooseViewerCsv, dismissViewerMenu };
}
