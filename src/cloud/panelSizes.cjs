'use strict';

// Store the preferred widths separately from the clamped widths for smaller windows.
module.exports = function panelSizes(workspace, handles, read, save) {
    const minimum = [214, 300];
    const defaults = [260, 372];
    const preferred = defaults.map((_, i) => Number(read('panel' + i)) || undefined);
    let sizes = [], max = [];
    function layout() {
        const room = workspace.clientWidth - 414;
        const density = Number(getComputedStyle(workspace).getPropertyValue('--ui-scale')) || 1;
        const initial = (workspace.clientWidth < 1180 ? [228, 320] : defaults).map(width => Math.round(width * density));
        if (room < minimum[0] + minimum[1]) { return; }
        const size = (i, limit) => Math.max(minimum[i], Math.min(preferred[i] ?? initial[i], limit));
        sizes[0] = size(0, room - minimum[1]);
        sizes[1] = size(1, room - sizes[0]);
        document.body.style.setProperty('--library-width', sizes[0] + 'px');
        handles.forEach((handle,i) => {
            max[i] = room - sizes[1-i];
            workspace.style.setProperty(i ? '--inspector' : '--explorer', sizes[i] + 'px');
            handle.setAttribute('aria-valuemin', minimum[i]);
            handle.setAttribute('aria-valuemax', max[i]);
            handle.setAttribute('aria-valuenow', sizes[i]);
            handle.setAttribute('aria-valuetext', sizes[i] + ' pixels');
        });
    }
    handles.forEach((handle, i) => {
        const direction = i ? -1 : 1;
        let drag;
        function change(value) {
            preferred[i] = Math.round(Math.min(max[i], Math.max(minimum[i], value)));
            layout();
        }
        handle.addEventListener('pointerdown', e => {
            if (e.button || drag) { return; }
            handle.setPointerCapture(e.pointerId);
            drag = { x:e.clientX, width:sizes[i], id:e.pointerId };
        });
        handle.addEventListener('pointermove', e => {
            if (drag?.id === e.pointerId) { change(drag.width + direction * (e.clientX - drag.x)); }
        });
        handle.addEventListener('lostpointercapture', () => {
            if (drag) { save('panel' + i, preferred[i]); drag = undefined; }
        });
        handle.addEventListener('dblclick', () => { preferred[i] = undefined; save('panel' + i, ''); layout(); });
        handle.addEventListener('keydown', e => {
            const step = (e.shiftKey ? 40 : 10) * direction;
            const next = { ArrowLeft:sizes[i]-step, ArrowRight:sizes[i]+step, Home:minimum[i], End:max[i] }[e.key];
            if (next === undefined) { return; }
            e.preventDefault();
            change(next);
            save('panel' + i, preferred[i]);
        });
    });
    new ResizeObserver(layout).observe(workspace);
    layout();
    return () => { defaults.forEach((_,i) => { preferred[i] = undefined; save('panel' + i, ''); }); layout(); };
};
