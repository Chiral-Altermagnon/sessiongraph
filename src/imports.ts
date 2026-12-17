import { icon } from '@sessiongraph/core/icons';
import type { ImportStatus, SourceStatus } from '@sessiongraph/core/types';
import { sourceName, sortSources } from '@sessiongraph/core/sources';
import { LocalApiError, requestLocal } from './local-api';
import { createSourceLocations } from './source-locations';

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export function createImports(onChange: (background: boolean) => Promise<void>, onVisibility: () => void, notice: (message: string) => void) {
  const dialog = document.createElement('dialog'); dialog.className = 'imports-dialog';
  dialog.setAttribute('aria-labelledby', 'imports-heading');
  dialog.innerHTML = `<button class="icon-button dialog-close" aria-label="Close sources">${icon('x')}</button><h2 id="imports-heading">Choose your session sources</h2><p class="imports-description">By default, Claude Code searches accessible folders across this computer, including other users’ readable histories. SessionGraph imports the sources you select. Custom history paths narrow the search.</p><div class="import-sources"></div><div class="imports-progress" role="status"></div><details class="imports-notes" hidden><summary>Import details</summary><div></div></details><footer><button class="primary-button import-start">Import sessions</button></footer>`;
  document.body.append(dialog);
  const $ = <T extends HTMLElement = HTMLElement>(s: string) => dialog.querySelector<T>(s)!;
  let running = false, timer = 0, disposed = false, returnFocus: HTMLElement | null = null;
  let starting = false, polling = false, background = false;
  const requests = new AbortController();
  let onboarding = false, view = 0, loadingSources = false, sourcesReady = false, setupImport = false;
  let locationSaving = false;
  const locations = createSourceLocations($('.import-sources'), { busy(value) { locationSaving = value; renderAction(); } });
  function renderAction() {
    const selected = dialog.querySelectorAll('input:checked').length;
    $<HTMLButtonElement>('.import-start').disabled = running || starting || loadingSources || locationSaving;
    $('.import-start').textContent = running || starting ? 'Importing…' : locationSaving ? 'Saving location…' : loadingSources ? 'Finding sources…' : !sourcesReady ? 'Try again' : onboarding ? selected ? 'Import & continue →' : 'Continue without importing →' : 'Import updates ↗';
    dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => { input.disabled = running || starting || locationSaving; });
    locations.setDisabled(running || starting || loadingSources);
  }
  async function request<T>(path: string, options?: RequestInit): Promise<T> {
    try {
      const fallback = path === 'sources' ? 'Could not load sources.' : options?.method === 'POST' ? 'Could not start the import.' : 'Could not load import status.';
      return await requestLocal<T>(`/api/sessiongraph/${path}`, fallback, {
        ...options, signal: AbortSignal.any([requests.signal, AbortSignal.timeout(30_000)]),
      });
    } catch (error) {
      // Joining a background pass is fine for Refresh, but it would silently
      // discard an explicit change to the user's source selection.
      if (error instanceof LocalApiError && error.code === 'IMPORT_RUNNING' && options?.method === 'POST' &&
        !JSON.parse(String(options.body)).sources) return request<T>('import');
      throw error;
    }
  }
  function renderProgress(status: ImportStatus) {
    running = status.running;
    renderAction();
    $('.imports-progress').textContent = running
      ? `${status.source ? sourceName(status.source) : 'Importing'} · ${status.imported.toLocaleString()} imported · ${status.unchanged.toLocaleString()} unchanged${status.discovered ? ` / ${status.discovered.toLocaleString()} found` : ' · discovering…'}`
      : `${status.imported.toLocaleString()} imported · ${status.unchanged.toLocaleString()} already up to date${status.failed ? ` · ${status.failed} unavailable` : ''}`;
    const diagnostics = [...status.errors, ...(status.warnings || [])];
    $('.imports-notes').hidden = !diagnostics.length;
    $('.imports-notes div').innerHTML = diagnostics.map(message => `<p>${escape(message)}</p>`).join('');
    document.dispatchEvent(new CustomEvent('sessiongraph-import-status', { detail: status }));
  }
  async function poll() {
    if (disposed || polling) return;
    timer = 0;
    polling = true;
    try {
      const status = await request<ImportStatus>('import'); if (disposed) return;
      if (status.running) {
        renderProgress(status);
        timer = window.setTimeout(poll, 1000);
      }
      else {
        const completedSetup = setupImport; setupImport = false;
        await onChange(background);
        if (disposed) return;
        renderProgress(status);
        if (!disposed && !background && !dialog.open && status.failed) notice(status.errors[0] || 'Import failed.');
        else if (!disposed && completedSetup && !status.failed) notice(status.imported + status.unchanged ? 'Your sessions are ready to explore.' : 'No conversations found. Choose other sources in Manage sources.');
      }
    } catch (error) { failure(error); }
    finally { polling = false; }
  }
  function failure(error: unknown) {
    if (disposed) return;
    setupImport = false;
    const message = error instanceof Error ? error.message : 'Import unavailable.';
    renderProgress({ running: false, discovered: 0, imported: 0, unchanged: 0, failed: 1, errors: [message] });
    $('.imports-progress').textContent = message;
    if (!dialog.open && !background) notice(message);
  }
  async function start(sources?: string[], automatic = false) {
    if (disposed || locationSaving || automatic && dialog.open) return;
    if (running || starting || polling || timer) { if (!automatic && !dialog.open) void open(); return; }
    starting = true; background = automatic;
    running = true; renderAction();
    const initialSetup = onboarding && dialog.open && sources !== undefined, startedView = view;
    try {
      const status = await request<ImportStatus>('import', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SessionGraph-Action': 'import' }, body: JSON.stringify(automatic ? { automatic: true } : { sources }) });
      if (disposed) return;
      renderProgress(status);
      if (initialSetup) {
        setupImport = Boolean(sources?.length);
        if (view === startedView && dialog.open) dialog.close();
      }
      if (disposed) return;
      window.clearTimeout(timer); timer = window.setTimeout(poll, 100);
    } catch (error) { failure(error); }
    finally { starting = false; if (!disposed) renderAction(); }
  }
  async function open(first = false) {
    if (locationSaving) return;
    onboarding = first; const openedView = ++view;
    loadingSources = true; sourcesReady = false;
    returnFocus = document.activeElement as HTMLElement;
    $('#imports-heading').textContent = first ? 'Choose your session sources' : 'Your session sources';
    if (first) { $('.imports-progress').textContent = ''; $('.imports-notes').hidden = true; }
    renderAction();
    if (!dialog.open) dialog.showModal(); onVisibility();
    $('.import-sources').textContent = 'Finding local session sources…';
    try {
      const result = await request<{ sources: SourceStatus[] }>('sources');
      if (disposed || openedView !== view) return;
      $('.import-sources').innerHTML = sortSources(result.sources).map(source => locations.option(source, source.selected || first && source.available && source.capabilities.history)).join('');
      sourcesReady = true;
      const status = await request<ImportStatus>('import');
      if (disposed || openedView !== view) return;
      if (status.running) { renderProgress(status); window.clearTimeout(timer); timer = window.setTimeout(poll, 1000); }
      else if (!first) renderProgress(status);
    } catch (error) { if (!disposed && openedView === view) { sourcesReady = false; $('.import-sources').textContent = error instanceof Error ? error.message : 'Could not detect sources.'; } }
    finally { if (!disposed && openedView === view) { loadingSources = false; renderAction(); } }
  }
  $('.import-sources').addEventListener('change', renderAction);
  $('.import-start').addEventListener('click', () => { if (!sourcesReady) void open(onboarding); else void start([...dialog.querySelectorAll<HTMLInputElement>('input:checked')].map((i) => i.value)); });
  $('.dialog-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { view++; loadingSources = false; onVisibility(); returnFocus?.focus(); });
  dialog.addEventListener('keydown', (event) => event.stopPropagation());
  return { open, sources: async () => (await request<{ sources: SourceStatus[] }>('sources')).sources, select: (sources: string[]) => start(sources), get busy() { return running || starting || polling || locationSaving || Boolean(timer); }, refresh: (automatic = false) => start(undefined, automatic), resume: () => { background = true; running = true; window.clearTimeout(timer); void poll(); }, dispose: () => { disposed = true; locations.dispose(); requests.abort(); window.clearTimeout(timer); dialog.remove(); } };
}
