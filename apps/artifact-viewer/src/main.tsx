import './styles.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './app';
import { parseTarget } from './params';

// A page left open across a deploy asks for chunks that no longer exist.
// Reload once to get the current build; a second failure is shown instead.
const RELOADED = 'artifact-viewer:reloaded';
window.addEventListener('vite:preloadError', (event) => {
  if (sessionStorage.getItem(RELOADED)) return;
  sessionStorage.setItem(RELOADED, '1');
  event.preventDefault();
  location.reload();
});
window.addEventListener('load', () => {
  setTimeout(() => sessionStorage.removeItem(RELOADED), 30_000);
});

const root = document.getElementById('root');
if (!root) throw new Error('The page has no #root element.');
createRoot(root).render(
  <StrictMode>
    <App target={parseTarget(location.search)} />
  </StrictMode>,
);
