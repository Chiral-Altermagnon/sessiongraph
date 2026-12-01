import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Use only the public viewer's bundled CSS, never the desktop app's stylesheet.
const bundle = await build({
  absWorkingDir: fileURLToPath(new URL('../../../', import.meta.url)),
  entryPoints: ['packages/core/src/public-viewer.ts'],
  bundle: true, write: false, outfile: 'public-viewer.js',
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
} finally {
  await browser.close();
}
