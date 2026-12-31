// Adapted from https://reactbits.dev/r/Dock-JS-CSS.json (see LICENSE.md).
// Apply the dock's cosine falloff to existing icons, keeping button hit areas fixed.
import { useEffect } from 'react';

export default function Dock({ group, vertical = false, distance = 78, magnification = 1.32 }) {
    useEffect(() => {
        const reset = () => {
            for (const icon of group.querySelectorAll('svg')) icon.style.removeProperty('scale');
        };
        const move = event => {
            if (event.pointerType === 'touch') return;
            const focus = vertical ? event.clientY : event.clientX;
            for (const button of group.querySelectorAll('button')) {
                const icon = button.querySelector('svg');
                if (!icon || button.disabled || button.hidden) continue;
                const rect = button.getBoundingClientRect();
                const center = vertical ? rect.top + rect.height / 2 : rect.left + rect.width / 2;
                const reach = Math.abs(focus - center) / distance;
                const weight = reach < 1 ? Math.cos(reach * Math.PI / 2) ** 2 : 0;
                icon.style.scale = String(1 + (magnification - 1) * weight);
            }
        };
        group.classList.add('bits-dock');
        group.addEventListener('pointermove', move);
        group.addEventListener('pointerleave', reset);
        group.addEventListener('pointercancel', reset);
        return () => {
            reset();
            group.classList.remove('bits-dock');
            group.removeEventListener('pointermove', move);
            group.removeEventListener('pointerleave', reset);
            group.removeEventListener('pointercancel', reset);
        };
    }, [group, vertical, distance, magnification]);
    return null;
}
