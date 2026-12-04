import { animateGraphBackground } from './graph-background.js';

const background = document.querySelector('.graph-background');
if (background) animateGraphBackground(background).catch(() => {}); // The static SVG remains if canvas is unavailable.

const graphHost = document.querySelector('#landing-graph');
if (graphHost) {
  const load = () => import('./landing-graph.ts')
    .then(({ mountLandingGraph }) => {
      const viewer = mountLandingGraph(graphHost);
      if (import.meta.hot) import.meta.hot.dispose(() => viewer.dispose());
    })
    .catch(() => { graphHost.textContent = 'Interactive graph unavailable.'; });
  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) { observer.disconnect(); load(); }
    }, { rootMargin: '150px' });
    observer.observe(graphHost);
  } else load();
}

const copyStatus = document.querySelector('#copy-status');
for (const copy of document.querySelectorAll('[data-copy-command]')) {
  const command = copy.closest('.command-box').querySelector('code');
  const hint = copy.querySelector('.command-copy-hint');
  let reset;
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(command.textContent);
      if (copyStatus) copyStatus.textContent = 'Copied npx sessiongraph to your clipboard. Paste it into your terminal to get started.';
      copy.setAttribute('aria-label', 'Command copied. Copy again');
      copy.dataset.copied = '';
      if (hint) hint.textContent = 'Copied!';
      clearTimeout(reset);
      reset = setTimeout(() => {
        copy.setAttribute('aria-label', 'Copy npx sessiongraph');
        delete copy.dataset.copied;
        if (hint) hint.textContent = 'Copy command';
      }, 2000);
    } catch {
      const selection = window.getSelection(), range = document.createRange();
      range.selectNodeContents(command); selection?.removeAllRanges(); selection?.addRange(range);
      if (copyStatus) copyStatus.textContent = 'Command selected. Copy it and paste it into your terminal.';
    }
  });
}

if ('IntersectionObserver' in window) {
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      target.classList.add('database-demo-reveal');
      observer.unobserve(target);
    }
  }, { threshold: .25 });
  for (const demo of document.querySelectorAll('[data-database-demo]')) observer.observe(demo);
}
