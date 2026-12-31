// Adapted from https://reactbits.dev/r/AnimatedList-JS-CSS.json (see LICENSE.md).
// Keep native list buttons so the picker also works without the effects bundle.
import { useEffect } from 'react';

const SPRING =
  'linear(0, 0.0603, 0.2033, 0.3821, 0.5633, 0.7258, 0.8584, 0.9574, 1.0242, 1.0634, 1.0809, 1.0828, 1.0747, 1.0613, 1.046, 1.0313, 1.0186, 1.0085, 1.0012, 0.9965, 0.994, 0.9931, 0.9933, 0.9941, 0.9953, 0.9966, 0.9978, 0.9988, 1)';

export default function AnimatedList({ viewport }) {
    useEffect(() => {
        if (!viewport) return;
        const reduced = matchMedia('(prefers-reduced-motion: reduce)');
        const springEase = CSS.supports('transition-timing-function', 'linear(0, 1)')
            ? SPRING : 'cubic-bezier(0.34, 1.4, 0.64, 1)';
        const animate = () => {
            if (reduced.matches) return;
            for (const [index, item] of Array.from(viewport.children).entries()) {
                if (index >= 6) break;
                if (item.dataset.seen) continue;
                item.dataset.seen = 'true';
                item.animate([
                    { transform: 'translate3d(0, 6px, 0)', opacity: 0.55 },
                    { transform: 'none', opacity: 1 }
                ], { duration: 260, delay: index * 22, easing: springEase, fill: 'backwards' });
            }
        };
        const onKeyDown = event => {
            if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
            const items = Array.from(viewport.querySelectorAll('button:enabled'));
            const index = items.indexOf(document.activeElement);
            const count = items.length;
            if (!count) return;
            let next;
            if (event.key === 'ArrowDown') next = index < 0 ? 0 : index + 1;
            else if (event.key === 'ArrowUp') next = index < 0 ? count - 1 : index - 1;
            else if (event.key === 'Home') next = 0;
            else if (event.key === 'End') next = count - 1;
            else return;
            event.preventDefault();
            items[Math.min(count - 1, Math.max(0, next))].focus();
        };
        const observer = new MutationObserver(animate);
        observer.observe(viewport, { childList: true });
        viewport.addEventListener('keydown', onKeyDown);
        return () => {
            observer.disconnect();
            viewport.removeEventListener('keydown', onKeyDown);
        };
    }, [viewport]);
    return null;
}
