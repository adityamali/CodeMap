'use strict';

// Keep form submission and existing change handlers on the original select.
module.exports = function choices(icon) {
    const updates = new WeakMap();
    let sequence = 0;
    function enhanceChoice(select) {
        const id = 'choice-' + ++sequence;
        const label = select.labels[0];
        const name = select.getAttribute('aria-label') || label?.firstChild?.textContent.trim() || select.title;
        const wrap = document.createElement('span');
        wrap.className = 'choice';
        wrap.dataset.select = select.id;
        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.id = id;
        trigger.className = 'choice-trigger';
        trigger.setAttribute('role', 'combobox');
        trigger.setAttribute('aria-label', name);
        trigger.setAttribute('aria-expanded', 'false');
        const value = document.createElement('span');
        trigger.append(value, icon('down'));
        select.before(wrap);
        wrap.append(trigger, select);
        if (label?.htmlFor) { label.htmlFor = id; }
        select.tabIndex = -1;
        select.setAttribute('aria-hidden', 'true');

        let menu, controller, active, prefix = '', lastKey = 0;
        function close() {
            if (!menu) { return; }
            controller.abort();
            menu.remove();
            menu = undefined;
            prefix = '';
            trigger.setAttribute('aria-expanded', 'false');
            trigger.removeAttribute('aria-controls');
            trigger.removeAttribute('aria-activedescendant');
        }
        function sync() {
            close();
            value.textContent = select.selectedOptions[0]?.label || 'Select…';
            trigger.title = select.title || value.textContent;
            trigger.disabled = select.disabled || !select.length;
        }
        updates.set(select, sync);
        new MutationObserver(sync).observe(select, { subtree: true, childList: true, attributes: true,
            attributeFilter: ['disabled', 'label', 'selected'] });
        select.addEventListener('change', sync);
        select.addEventListener('input', sync);
        sync();

        function highlight(index) {
            if (!menu.children[index] || select.options[index].disabled) { return; }
            menu.children[active]?.classList.remove('highlight');
            active = index;
            const row = menu.children[index];
            row.classList.add('highlight');
            trigger.setAttribute('aria-activedescendant', row.id);
            row.scrollIntoView({ block: 'nearest' });
        }
        function commit(index) {
            if (!select.options[index] || select.options[index].disabled) { return; }
            close();
            trigger.focus({ preventScroll: true });
            if (select.selectedIndex === index) { return; }
            select.selectedIndex = index;
            select.dispatchEvent(new Event('input', { bubbles: true }));
            select.dispatchEvent(new Event('change', { bubbles: true }));
        }
        function open() {
            trigger.focus({ preventScroll: true });
            controller = new AbortController();
            const { signal } = controller;
            menu = document.createElement('div');
            menu.className = 'choice-menu';
            menu.id = id + '-menu';
            menu.setAttribute('role', 'listbox');
            menu.setAttribute('aria-label', name);
            for (const [index, option] of Array.from(select.options).entries()) {
                const row = document.createElement('div');
                row.id = id + '-' + index;
                row.setAttribute('role', 'option');
                row.setAttribute('aria-selected', String(option.selected));
                row.setAttribute('aria-disabled', String(option.disabled));
                row.textContent = option.label;
                if (option.selected) { row.append(icon('success')); }
                row.onclick = () => commit(index);
                menu.append(row);
            }
            menu.onpointermove = event => {
                if (event.pointerType === 'mouse') { menu.classList.add('pointing'); }
            };
            menu.onmousedown = event => event.preventDefault();
            const dialog = trigger.closest('dialog');
            menu.setAttribute('popover', 'manual');
            (dialog || document.body).append(menu);
            menu.showPopover?.();
            const rect = trigger.getBoundingClientRect();
            const below = innerHeight - rect.bottom;
            const above = below < Math.min(menu.scrollHeight + 16, 300) && rect.top > below;
            const width = Math.min(innerWidth - 16, Math.max(rect.width, menu.offsetWidth));
            Object.assign(menu.style, {
                width: width + 'px', left: Math.max(8, Math.min(rect.left, innerWidth - width - 8)) + 'px',
                [above ? 'bottom' : 'top']: (above ? innerHeight - rect.top : rect.bottom) + 5 + 'px',
                maxHeight: Math.min(320, (above ? rect.top : below) - 14) + 'px',
            });
            trigger.setAttribute('aria-expanded', 'true');
            trigger.setAttribute('aria-controls', menu.id);
            highlight(select.selectedOptions[0]?.disabled || select.selectedIndex < 0
                ? Array.from(select.options).findIndex(option => !option.disabled) : select.selectedIndex);
            const dismiss = event => {
                // A scroll queued before the opening click can arrive after the popover appears.
                if (event.type === 'scroll' && trigger.getBoundingClientRect().top === rect.top) { return; }
                if (!wrap.contains(event.target) && !menu.contains(event.target)) { close(); }
            };
            for (const type of ['pointerdown', 'focusin', 'scroll']) {
                document.addEventListener(type, dismiss, { capture: true, signal });
            }
            window.addEventListener('resize', close, { signal });
            dialog?.addEventListener('close', close, { signal });
        }
        trigger.onclick = () => menu ? close() : open();
        trigger.onkeydown = event => {
            const key = event.key;
            if (key === 'Tab') { close(); return; }
            if (event.ctrlKey || event.metaKey || event.altKey || (!menu && key === 'Escape')) { return; }
            if (key.length !== 1 && !['Escape', 'Enter', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) { return; }
            event.preventDefault();
            event.stopPropagation();
            if (key === 'Escape') { close(); return; }
            if (key === 'Enter' || key === ' ') {
                if (menu) { commit(active); } else { open(); }
                return;
            }
            if (!menu) { open(); }
            menu.classList.remove('pointing');
            const options = Array.from(select.options).filter(option => !option.disabled);
            if (key.length === 1) {
                prefix = (event.timeStamp - lastKey < 650 ? prefix : '') + key.toLowerCase();
                lastKey = event.timeStamp;
                const match = options.find(option => option.label.toLowerCase().startsWith(prefix));
                if (match) { highlight(match.index); }
                return;
            }
            const position = options.indexOf(select.options[active]);
            const next = key === 'Home' ? 0 : key === 'End' ? options.length - 1 : position + (key === 'ArrowUp' ? -1 : 1);
            if (options[next]) { highlight(options[next].index); }
        };
    }
    return { enhanceChoice, syncChoice: select => updates.get(select)?.() };
};
