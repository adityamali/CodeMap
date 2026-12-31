import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import Dock from './Dock.jsx';
import GradientText from './GradientText.jsx';
import AnimatedList from './AnimatedList.jsx';

const headings = [...document.querySelectorAll('[data-gradient]')].map(node => [node, node.textContent]);
const docks = [...document.querySelectorAll('.side-group, .graph-controls, .view-switch, .button-group')];
const interactive = matchMedia('(any-hover: hover) and (prefers-reduced-motion: no-preference)');

function AppEffects() {
    const [enabled, setEnabled] = useState(interactive.matches);
    useEffect(() => {
        const update = () => setEnabled(interactive.matches);
        interactive.addEventListener('change', update);
        return () => interactive.removeEventListener('change', update);
    }, []);
    return <>
        {headings.map(([node, label], i) => createPortal(
            <GradientText colors={['#78edb7', '#e1fff1', '#75e3d8']} animationSpeed={9} scale={2}>
                {label}
            </GradientText>, node, i
        ))}
        <AnimatedList viewport={document.getElementById("github-repos")} />
        {enabled && docks.map((group, i) =>
            <Dock key={i} group={group} vertical={group.matches('.side-group, .button-group')} />
        )}
    </>;
}

// Keep the workbench's native focus, shortcut and graph handlers on their original nodes.
const host = document.createElement('span');
const root = createRoot(host);
flushSync(() => {
    for (const [node] of headings) node.replaceChildren();
    root.render(<AppEffects />);
});
