/**
 * SnackzTin Custom Styled Dropdown Component
 * Wine-Burgundy & Warm Blush theme-matched dropdown menus replacing native <select> popups,
 * while keeping underlying <select> state, .value, onchange, and dynamic options in sync.
 */
(function (global) {
  const nativeValueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  let portalEl = null;
  let activeSelect = null;
  let activeTrigger = null;

  function injectThemeStyles() {
    if (document.getElementById('snackztin-custom-dd-styles')) return;
    const style = document.createElement('style');
    style.id = 'snackztin-custom-dd-styles';
    style.textContent = `
      .sz-dd-trigger {
        display: inline-flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        background: var(--sz-dd-trigger-bg, linear-gradient(180deg, #ffffff 0%, #fdf5f7 100%));
        border: 1px solid var(--sz-dd-border, #e6cad4);
        color: var(--sz-dd-text, #330d1a);
        font-size: 12px;
        font-weight: 600;
        line-height: 1.25;
        box-shadow: 0 1px 3px rgba(15, 23, 42, 0.05);
        transition: border-color 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
        cursor: pointer;
        user-select: none;
        text-align: left;
      }
      .sz-dd-trigger:hover:not(:disabled) {
        border-color: var(--sz-dd-hover-border, #9e274f);
        background: var(--sz-dd-hover-bg, linear-gradient(180deg, #ffffff 0%, #fbecef 100%));
        box-shadow: 0 4px 12px -3px var(--sz-dd-shadow, rgba(122, 14, 50, 0.16));
      }
      .sz-dd-trigger[aria-expanded="true"] {
        border-color: var(--sz-dd-accent, #7a0e32);
        background: #ffffff;
        box-shadow: 0 0 0 3px var(--sz-dd-ring, rgba(122, 14, 50, 0.14)), 0 6px 16px -4px var(--sz-dd-shadow, rgba(122, 14, 50, 0.2));
      }
      .sz-dd-trigger:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
      .sz-dd-pill { border-radius: 9999px; padding: 7px 10px 7px 14px; }
      .sz-dd-lg { border-radius: 10px; padding: 6px 8px 6px 10px; }
      .sz-dd-xl { border-radius: 12px; padding: 8px 10px 8px 13px; }
      .sz-dd-compact { border-radius: 10px; padding: 5px 8px 5px 10px; }
      .sz-dd-full { width: 100%; }

      .sz-dd-chev-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        border-radius: 9999px;
        background: var(--sz-dd-soft-bg, #fdf0f3);
        color: var(--sz-dd-accent, #7a0e32);
        flex-shrink: 0;
        transition: transform 0.2s ease, background-color 0.18s ease, color 0.18s ease;
      }
      .sz-dd-trigger[aria-expanded="true"] .sz-dd-chev-badge {
        background: var(--sz-dd-accent, #7a0e32);
        color: #ffffff;
        transform: rotate(180deg);
      }

      @keyframes szDdPopIn {
        from { opacity: 0; transform: translateY(-4px) scale(0.98); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      #snackztin-custom-dropdown-portal {
        position: fixed;
        z-index: 9999;
        background: var(--sz-dd-portal-bg, linear-gradient(180deg, #ffffff 0%, #fff8fa 100%));
        border: 1.5px solid var(--sz-dd-border, #ead1da);
        border-radius: 16px;
        padding: 6px;
        box-shadow: 0 22px 48px -12px rgba(15, 23, 42, 0.24), 0 6px 16px -4px var(--sz-dd-shadow, rgba(122, 14, 50, 0.1));
        max-height: 264px;
        overflow-y: auto;
        overscroll-behavior: contain;
        animation: szDdPopIn 0.14s cubic-bezier(0.16, 1, 0.3, 1);
      }
      #snackztin-custom-dropdown-portal::-webkit-scrollbar { width: 5px; }
      #snackztin-custom-dropdown-portal::-webkit-scrollbar-track { background: transparent; }
      #snackztin-custom-dropdown-portal::-webkit-scrollbar-thumb {
        background: var(--sz-dd-scroll, #e2becb);
        border-radius: 9999px;
      }
      .sz-dd-option {
        width: 100%;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 11px;
        margin-bottom: 2px;
        border-radius: 11px;
        font-size: 12px;
        font-weight: 600;
        color: var(--sz-dd-text, #3a1220);
        background: transparent;
        border: none;
        text-align: left;
        cursor: pointer;
        transition: background 0.15s ease, color 0.15s ease, padding-left 0.15s ease;
      }
      .sz-dd-option:last-child { margin-bottom: 0; }
      .sz-dd-option:hover:not(:disabled):not(.is-selected) {
        background: var(--sz-dd-soft-bg, #fdf0f3);
        color: var(--sz-dd-accent, #7a0e32);
        padding-left: 14px;
      }
      .sz-dd-option.is-selected {
        background: var(--sz-dd-selected-bg, linear-gradient(135deg, #7a0e32 0%, #5b0823 100%));
        color: #ffffff;
        font-weight: 700;
        box-shadow: 0 4px 10px -2px var(--sz-dd-shadow, rgba(122, 14, 50, 0.32));
      }
      .sz-dd-option:disabled {
        color: #bfa5af;
        cursor: not-allowed;
      }
      .sz-dd-check {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 18px;
        height: 18px;
        border-radius: 9999px;
        background: rgba(255, 255, 255, 0.2);
        color: #fcd34d;
        font-size: 11px;
        font-weight: 800;
        flex-shrink: 0;
      }
    `;
    document.head.appendChild(style);
  }

  function ensurePortal() {
    injectThemeStyles();
    if (portalEl && document.body.contains(portalEl)) return portalEl;
    portalEl = document.createElement('div');
    portalEl.id = 'snackztin-custom-dropdown-portal';
    portalEl.setAttribute('role', 'listbox');
    portalEl.className = 'hidden';
    document.body.appendChild(portalEl);
    return portalEl;
  }

  function closePortal() {
    if (!portalEl) return;
    portalEl.classList.add('hidden');
    portalEl.innerHTML = '';
    if (activeTrigger) {
      activeTrigger.setAttribute('aria-expanded', 'false');
    }
    activeSelect = null;
    activeTrigger = null;
  }

  function positionPortal(trigger) {
    if (!portalEl || !trigger) return;
    const rect = trigger.getBoundingClientRect();
    const minW = Math.max(rect.width, 175);
    const maxW = Math.min(window.innerWidth - 16, Math.max(minW, 340));
    portalEl.style.minWidth = `${minW}px`;
    portalEl.style.maxWidth = `${maxW}px`;

    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const estimatedHeight = Math.min(264, portalEl.scrollHeight || 220);

    let top;
    if (spaceBelow < estimatedHeight && spaceAbove > spaceBelow) {
      portalEl.style.maxHeight = `${Math.max(120, Math.min(264, spaceAbove))}px`;
      const actualH = Math.min(estimatedHeight, spaceAbove);
      top = Math.max(8, rect.top - actualH - 6);
    } else {
      portalEl.style.maxHeight = `${Math.max(120, Math.min(264, spaceBelow))}px`;
      top = rect.bottom + 6;
    }

    let left = rect.left;
    if (left + minW > window.innerWidth - 8) {
      left = Math.max(8, window.innerWidth - minW - 8);
    }
    portalEl.style.top = `${top}px`;
    portalEl.style.left = `${left}px`;
  }

  function getSelectedOptionLabel(select) {
    const opt = select.options[select.selectedIndex] || select.options[0];
    return opt ? opt.textContent.trim() : 'Select...';
  }

  function syncTrigger(select) {
    const trigger = select._customDropdownTrigger;
    if (!trigger) return;
    const labelEl = trigger.querySelector('[data-dd-label]');
    if (labelEl) {
      labelEl.textContent = getSelectedOptionLabel(select);
    }
    trigger.disabled = Boolean(select.disabled);
  }

  function openPortalFor(select, trigger) {
    if (select.disabled) return;
    if (activeSelect === select) {
      closePortal();
      return;
    }
    closePortal();

    const portal = ensurePortal();
    activeSelect = select;
    activeTrigger = trigger;

    const options = Array.from(select.options || []);
    portal.innerHTML = '';

    options.forEach((opt, idx) => {
      const isSelected = idx === select.selectedIndex;
      const item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      item.disabled = Boolean(opt.disabled);
      item.className = `sz-dd-option${isSelected ? ' is-selected' : ''}`;

      const textSpan = document.createElement('span');
      textSpan.style.overflow = 'hidden';
      textSpan.style.textOverflow = 'ellipsis';
      textSpan.style.whiteSpace = 'nowrap';
      textSpan.textContent = opt.textContent.trim();
      item.appendChild(textSpan);

      if (isSelected) {
        const check = document.createElement('span');
        check.className = 'sz-dd-check';
        check.textContent = '✓';
        item.appendChild(check);
      }

      item.addEventListener('click', (e) => {
        e.stopPropagation();
        if (opt.disabled) return;
        if (nativeValueDesc && nativeValueDesc.set) {
          nativeValueDesc.set.call(select, opt.value);
        } else {
          select.value = opt.value;
        }
        syncTrigger(select);
        closePortal();
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });

      portal.appendChild(item);
    });

    portal.classList.remove('hidden');
    positionPortal(trigger);
    trigger.setAttribute('aria-expanded', 'true');
  }

  function buildTriggerClasses(select) {
    const raw = select.className || '';
    const isFull = /\bw-full\b/.test(raw) || /\bflex-1\b/.test(raw);
    const isPill = /\brounded-full\b/.test(raw);
    const isLg = /\brounded-lg\b/.test(raw);
    const isCompact = /\bpy-1\.5\b/.test(raw);

    const shapeCls = isPill ? 'sz-dd-pill' : isCompact ? 'sz-dd-compact' : isLg ? 'sz-dd-lg' : 'sz-dd-xl';
    return ['sz-dd-trigger', shapeCls, isFull ? 'sz-dd-full' : ''].filter(Boolean).join(' ');
  }

  function upgradeSelect(select) {
    if (!select || select.tagName !== 'SELECT') return;
    if (select.dataset.customDropdown === '1' || select.dataset.nativeSelect === 'true') return;
    injectThemeStyles();
    select.dataset.customDropdown = '1';

    const rawCls = select.className || '';
    const wrap = document.createElement('div');
    wrap.className = [
      'custom-dd-wrap relative inline-flex items-center',
      /\bw-full\b/.test(rawCls) ? 'w-full' : '',
      /\bflex-1\b/.test(rawCls) ? 'flex-1' : ''
    ]
      .filter(Boolean)
      .join(' ');

    select.parentNode.insertBefore(wrap, select);
    wrap.appendChild(select);

    select.style.position = 'absolute';
    select.style.opacity = '0';
    select.style.pointerEvents = 'none';
    select.style.width = '1px';
    select.style.height = '1px';
    select.style.overflow = 'hidden';
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = buildTriggerClasses(select);
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    if (select.id) trigger.setAttribute('data-for-select', select.id);

    const labelSpan = document.createElement('span');
    labelSpan.setAttribute('data-dd-label', '1');
    labelSpan.style.overflow = 'hidden';
    labelSpan.style.textOverflow = 'ellipsis';
    labelSpan.style.whiteSpace = 'nowrap';
    labelSpan.style.flex = '1';
    labelSpan.textContent = getSelectedOptionLabel(select);

    const chevWrap = document.createElement('span');
    chevWrap.className = 'sz-dd-chev-badge';
    chevWrap.innerHTML =
      '<svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7"/></svg>';

    trigger.appendChild(labelSpan);
    trigger.appendChild(chevWrap);
    wrap.appendChild(trigger);
    select._customDropdownTrigger = trigger;

    trigger.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPortalFor(select, trigger);
    });

    select.addEventListener('change', () => syncTrigger(select));

    if (nativeValueDesc && nativeValueDesc.get && nativeValueDesc.set) {
      Object.defineProperty(select, 'value', {
        configurable: true,
        enumerable: true,
        get() {
          return nativeValueDesc.get.call(this);
        },
        set(nextVal) {
          nativeValueDesc.set.call(this, nextVal);
          syncTrigger(this);
        }
      });
    }

    const optObserver = new MutationObserver(() => {
      syncTrigger(select);
      if (activeSelect === select) {
        closePortal();
      }
    });
    optObserver.observe(select, { childList: true, subtree: true, attributes: true });
  }

  function upgradeAllSelects(root = document) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    root.querySelectorAll('select').forEach(upgradeSelect);
  }

  document.addEventListener('click', (e) => {
    if (!portalEl || portalEl.classList.contains('hidden')) return;
    if (portalEl.contains(e.target)) return;
    if (activeTrigger && activeTrigger.contains(e.target)) return;
    closePortal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePortal();
  });

  window.addEventListener('resize', () => {
    if (activeTrigger && portalEl && !portalEl.classList.contains('hidden')) {
      positionPortal(activeTrigger);
    }
  });

  window.addEventListener(
    'scroll',
    (e) => {
      if (!portalEl || portalEl.classList.contains('hidden')) return;
      if (e.target === portalEl) return;
      if (activeTrigger) positionPortal(activeTrigger);
    },
    true
  );

  document.addEventListener('DOMContentLoaded', () => {
    injectThemeStyles();
    upgradeAllSelects(document);
    const bodyObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.tagName === 'SELECT') upgradeSelect(node);
          else if (node.querySelectorAll) upgradeAllSelects(node);
        }
      }
    });
    bodyObserver.observe(document.body, { childList: true, subtree: true });
  });

  global.upgradeCustomDropdowns = upgradeAllSelects;
  global.syncCustomDropdown = syncTrigger;
})(typeof window !== 'undefined' ? window : globalThis);
