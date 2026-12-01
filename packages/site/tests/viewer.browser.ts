import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { DEFAULT_PUBLISHING, publishableGraph } from '@sessiongraph/core/public-graph';
import { blankSession } from '../../../server/adapters/common';

// Use only the public viewer's bundled CSS, never the desktop app's stylesheet.
const bundle = await build({
  absWorkingDir: fileURLToPath(new URL('../../../', import.meta.url)),
  entryPoints: ['packages/core/src/public-viewer.ts'],
  bundle: true, write: false, outfile: 'public-viewer.js', format: 'iife', globalName: 'PublicViewer',
});
const css = bundle.outputFiles.find(file => file.path.endsWith('.css'));
assert.ok(css, 'the public viewer includes its styles');
const browser = await chromium.launch({ channel: 'chromium' });
try {
  const page = await browser.newPage();
  await page.setContent(`<style>${css.text}</style>
    <div class="public-viewer" style="width:800px;height:600px">
      <div class="public-canvas"><div class="scene-labels">
        <div class="event-marker-icon" aria-hidden="true"><svg viewBox="0 0 24 24"></svg></div>
        <div class="event-marker-icon" aria-hidden="true"><svg viewBox="0 0 24 24"></svg></div>
      </div></div>
    </div>`);
  const styles = () => page.locator('.event-marker-icon').evaluateAll(elements => elements.map(element => {
    const style = getComputedStyle(element), svg = getComputedStyle(element.firstElementChild!);
    const box = element.getBoundingClientRect(), layer = element.parentElement!.getBoundingClientRect();
    return {
      position: style.position, opacity: style.opacity, pointerEvents: style.pointerEvents,
      width: style.width, height: style.height, svgWidth: svg.width, svgHeight: svg.height,
      x: box.x - layer.x, y: box.y - layer.y,
    };
  }));
  const hidden = {
    position: 'absolute', opacity: '0', pointerEvents: 'none', width: '12px', height: '12px',
    svgWidth: '12px', svgHeight: '12px', x: 0, y: 0,
  };
  assert.deepEqual(await styles(), [hidden, hidden], 'unprojected icons are hidden and never stack in normal flow');
  await page.locator('.event-marker-icon').first().evaluate(element => {
    element.classList.add('visible');
    (element as HTMLElement).style.transform = 'translate(180px, 140px)';
  });
  assert.deepEqual(await styles(), [{ ...hidden, opacity: '0.38', x: 180, y: 140 }, hidden],
    'visible icons use projected coordinates and keep their size despite public SVG defaults');
  await page.locator('.event-marker-icon').first().evaluate(element => {
    // The scene retains the previous transform when camera movement culls an icon.
    element.classList.remove('visible');
  });
  assert.deepEqual(await styles(), [{ ...hidden, x: 180, y: 140 }, hidden],
    'culled icons disappear instead of leaving stale icons behind during camera movement');
  console.log('Verified public marker positioning, SVG sizing, and visibility without desktop CSS.');

  const now = Date.now(), day = 86400_000;
  const created = [new Date(new Date(now).getFullYear() - 1, 0, 1).getTime(), ...[180, 60, 20, 3, 0].map(days => now - days * day)];
  const graph = publishableGraph(created.map((time, index) => ({
    ...blankSession('codex', `range-${index}`), created: time,
    activity: { firstMessageAt: time, lastMessageAt: now, userMessages: 1, untimedUserMessages: 0 },
  })), DEFAULT_PUBLISHING);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.setContent(`<style>${css.text}</style><div id="viewer" style="width:1400px;height:950px"></div>`);
  await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text });
  await page.evaluate(graph => {
    const scope = window as typeof window & {
      PublicViewer: typeof import('../../core/src/public-viewer');
      viewer: ReturnType<typeof import('../../core/src/public-viewer').createPublicViewer>;
    };
    scope.viewer = scope.PublicViewer.createPublicViewer(document.querySelector<HTMLElement>('#viewer')!, graph);
  }, graph);
  const diagnostics = () => page.evaluate(() => (window as typeof window & {
    viewer: ReturnType<typeof import('../../core/src/public-viewer').createPublicViewer>;
  }).viewer.diagnostics());
  assert.equal((await diagnostics()).nodes, created.filter(time => time >= new Date(new Date(now).getFullYear(), 0, 1).getTime()).length,
    'YTD excludes sessions created last year even if they were recently active');
  for (const [label, count] of [['7D', 2], ['30D', 3], ['90D', 4], ['All', 6], ['7D', 2]] as const) {
    await page.getByRole('button', { name: label, exact: true }).click();
    const state = await diagnostics();
    assert.equal(state.nodes, count, `${label} filters by creation date, not recent activity`);
    assert.deepEqual(state.timeRange, [created[created.length - count], now],
      `${label} fits the filtered date range instead of stretching back to an old session`);
    assert.deepEqual(state.timeFrame, { start: state.timeRange![0], end: now });
    assert.equal(await page.locator('[data-count]').textContent(), String(count));
    assert.equal(await page.getByRole('button', { name: label, exact: true }).getAttribute('aria-pressed'), 'true');
  }
  await page.evaluate(() => (window as typeof window & {
    viewer: ReturnType<typeof import('../../core/src/public-viewer').createPublicViewer>;
  }).viewer.dispose());
  console.log('Verified public date presets exclude old active sessions and refit when switching ranges.');
} finally {
  await browser.close();
}
