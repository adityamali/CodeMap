import { createRoot } from 'react-dom/client';
import GradientText from '../../react-bits/GradientText.jsx';

// Keep the page content and navigation usable before this bundle loads.
for (const emphasis of document.querySelectorAll('main em')) {
    const label = emphasis.textContent;
    createRoot(emphasis).render(
        <GradientText colors={['#3ecf8e', '#adffcf', '#5de2dc']} scale={2} animationSpeed={6}>
            {label}
        </GradientText>
    );
}
