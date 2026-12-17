import { DEFAULT_PREFERENCES, type Preferences } from '@sessiongraph/core/preferences';
import { icon, type IconName } from '@sessiongraph/core/icons';
import { refreshSelects } from './controls';
import type { SaveState } from './library-settings';
import type { ImportStatus, SourceStatus } from '@sessiongraph/core/types';
import { sortSources } from '@sessiongraph/core/sources';
import { createSourceLocations } from './source-locations';
import { createCloudSettings } from './background';
import { describeSemantic, semanticApi } from './semantic';
import type { SemanticStatus } from './search/types';

type Section = 'interface' | 'sources' | 'search' | 'audio' | 'graphics' | 'trails' | 'privacy';
const tabs: [Section, string, IconName][] = [['interface', 'Interface', 'panels'], ['sources', 'Sources', 'database'], ['search', 'Search', 'search'], ['audio', 'Sound', 'volume-2'], ['graphics', 'Graphics', 'sparkles'], ['trails', 'Trails & playback', 'orbit'], ['privacy', 'Privacy', 'lock']];
const toggle = (key: keyof Preferences, label: string, hint: string) => `<label class="setting-row"><span><strong>${label}</strong><small>${hint}</small></span><input type="checkbox" role="switch" data-pref="${key}" aria-label="${label}"/></label>`;
const range = (key: keyof Preferences, label: string, hint: string, min: number, max: number, unit = '%', step = 1) => `<label class="setting-row setting-range"><span><strong>${label}</strong><small>${hint}</small></span><span class="setting-slider"><input type="range" data-pref="${key}" aria-label="${label}" min="${min}" max="${max}" step="${step}"/><output data-output="${key}" data-unit="${unit}"></output></span></label>`;
const select = (key: keyof Preferences, label: string, hint: string, options: [string, string][]) => `<label class="setting-row"><span><strong>${label}</strong><small>${hint}</small></span><select data-pref="${key}" aria-label="${label}">${options.map(([value, title]) => `<option value="${value}">${title}</option>`).join('')}</select></label>`;

export function createSettings(callbacks: { publishing: () => void; change: (patch: Partial<Preferences>) => void; getArchived: () => boolean; changeArchived: (value: boolean) => void; visibility: () => void; previewSound: () => void; getSources: () => Promise<SourceStatus[]>; importSources: (ids: string[]) => Promise<void>; semanticChanged: (status: SemanticStatus) => void }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'settings-dialog'; dialog.setAttribute('aria-labelledby', 'settings-title');
  dialog.innerHTML = `<header class="settings-heading"><div><h2 id="settings-title">Settings</h2><p>Import, appearance, and playback preferences.</p></div><button class="icon-button settings-close" aria-label="Close settings">${icon('x')}</button></header>
    <div class="settings-layout"><nav class="settings-tabs" role="tablist" aria-label="Settings categories">${tabs.map(([id, name, glyph], i) => `<button role="tab" id="settings-tab-${id}" aria-controls="settings-${id}" aria-selected="${!i}" tabindex="${i ? -1 : 0}" data-tab="${id}">${icon(glyph)}${name}</button>`).join('')}</nav>
    <div class="settings-content">
      <section id="settings-interface" role="tabpanel" aria-labelledby="settings-tab-interface"><h3>Interface</h3><p class="settings-description">View preferences and filters are saved with your library.</p>
        ${select('grouping', 'Cluster sessions by', 'Worktree keeps checkouts separate. Repository combines them. Both use the session directory when Git metadata is unavailable. Topic groups similar prompts and needs semantic search (Settings → Search).', [['worktree', 'Worktree / Directory'], ['repository', 'Repository'], ['topic', 'Topic (semantic)']])}
        ${select('motion', 'Motion', 'Camera transitions, reveals, and ambient movement.', [['system', 'Follow system'], ['on', 'On'], ['off', 'Off']])}
        ${select('density', 'Session list', 'Adjust spacing between sessions.', [['comfortable', 'Comfortable'], ['compact', 'Compact']])}
        <label class="setting-row"><span><strong>Show archived sessions</strong><small>Include archived history in the graph and session list.</small></span><input class="settings-archived" type="checkbox" role="switch" aria-label="Show archived sessions"/></label>
        ${range('panelOpacity', 'Panel opacity', 'Adjust panel background transparency.', 55, 100)}
      </section>
      <section id="settings-sources" role="tabpanel" aria-labelledby="settings-tab-sources" hidden><h3>Sources</h3><p class="settings-description">Choose the local apps to import. Expand History location under any harness to override its automatic discovery. Importing is read-only.</p>
        ${toggle('autoImport', 'Auto-import sessions', 'Refresh in the background while SessionGraph is running. Check T3 Code and OpenCode for changes every few seconds and all selected sources every minute.')}
        <label class="setting-row settings-workspace-row" hidden><span><strong>Cloud workspace</strong><small>Connect workspaces with ssg login.</small></span><select class="settings-workspace"></select></label>
        <div class="setting-row settings-projects-row" hidden><span><strong>Cloud projects</strong><small class="settings-projects-status" role="status">Choose projects and repositories for this device.</small></span><button class="secondary-button settings-projects-open">Choose projects</button></div>
        <div class="settings-cloud-review settings-projects" hidden>
          <label class="setting-row"><span><strong>Share all sessions</strong><small>Includes future projects and sessions without a known project.</small></span><input type="checkbox" role="switch" class="settings-projects-all"/></label>
          <label class="settings-projects-warning" hidden><input type="checkbox"/>Warning: Automatic sync can upload personal projects as soon as you save. I want to include all sessions.</label>
          <div class="settings-projects-selection">
            <input type="search" placeholder="Find a project or repository…" aria-label="Filter Cloud projects"/>
            <div class="settings-projects-list"></div>
            <p class="settings-description">Saving sends selected names and IDs to your workspace. Unchecked projects stay local. Their previous uploads become private and public links are revoked. Reselecting restores access under your sharing settings.</p>
          </div>
          <div class="settings-note"><button class="primary-button settings-projects-save">Save projects</button><button class="text-button settings-projects-cancel">Cancel</button></div>
        </div>
        <div class="setting-row"><span><strong>Automatic Cloud sync</strong><small class="settings-cloud-status" role="status">Checking…</small></span><button class="secondary-button settings-cloud-action" hidden>Set up</button></div>
        <div class="settings-cloud-review settings-auto-review" hidden>
          <p class="settings-description">Enable auto-import and sync existing and future prompts, replies and session metadata from <strong></strong> for approved projects. Check Cloud projects first: Share all sessions includes personal projects. Conversations can contain code and secrets. This saves the sync token on this device.</p>
          <label class="setting-row"><span><strong>Include semantic search data</strong><small>Share saved prompt vectors and short excerpts.</small></span><input type="checkbox" role="switch" aria-label="Include semantic search data"/></label>
          <div class="settings-note"><button class="primary-button settings-cloud-confirm">Enable Cloud sync</button><button class="text-button settings-cloud-cancel">Cancel</button></div>
        </div>
        <div class="settings-sources-list import-sources"></div>
        <div class="settings-import-progress" role="status"></div>
        <div class="settings-note"><span>Selections apply when you import. History locations save separately. Previously saved history is kept.</span><button class="secondary-button settings-import" disabled>Import selected sources</button></div>
      </section>
      <section id="settings-search" role="tabpanel" aria-labelledby="settings-tab-search" hidden><h3>Search</h3><p class="settings-description">Keyword search is always on. Semantic search also finds sessions by meaning, across languages, and enables Similar sessions and Topic grouping.</p>
        <label class="setting-row"><span><strong>Semantic search</strong><small>Runs a local embedding model (EmbeddingGemma 300M, about 331 MB, Gemma Terms of Use) on your saved prompts and titles. The model downloads once from Hugging Face.</small></span><input class="settings-semantic" type="checkbox" role="switch" aria-label="Semantic search"/></label>
        <progress class="settings-semantic-progress" max="1" value="0" hidden></progress>
        <div class="settings-note"><span class="settings-semantic-status" role="status">Checking…</span><button class="secondary-button settings-semantic-pause" hidden>Pause</button><button class="text-button settings-semantic-delete" hidden>Delete semantic data</button></div>
        <p class="settings-footnote">Indexing runs in the background while SessionGraph is open, newest sessions first, and resumes after restarts. Large libraries take a while on the first pass (roughly an hour for 5,000 sessions on a recent laptop); later updates take seconds. Deleting semantic data removes the model and vectors; imported history stays.</p>
      </section>
      <section id="settings-audio" role="tabpanel" aria-labelledby="settings-tab-audio" hidden><h3>Sound</h3><p class="settings-description">Interaction sounds are synthesized locally.</p>
        ${toggle('muted', 'Mute all sound', 'Silence everything. Your volume levels are kept.')}
        ${toggle('clickSounds', 'Interaction sounds', 'A soft tick for controls; a chime for sessions.')}
        ${range('clickVolume', 'Interaction volume', 'Adjust interaction sound volume.', 0, 100)}
        <div class="settings-note"><span class="settings-audio-status" role="status">Sound starts after your first interaction.</span><button class="secondary-button settings-preview" data-sound="none">Preview chime</button></div>
        <p class="settings-footnote">Audio pauses while this tab is hidden. The speaker button on the graph is a quick mute.</p>
      </section>
      <section id="settings-graphics" role="tabpanel" aria-labelledby="settings-tab-graphics" hidden><h3>Graphics</h3><p class="settings-description">Adjust rendering quality and graph appearance.</p>
        ${select('quality', 'Render quality', 'Performance uses 1× resolution and skips post-process effects.', [['performance', 'Performance'], ['balanced', 'Balanced'], ['high', 'High fidelity']])}
        ${range('bloom', 'Glow strength', 'Soft light around bright nodes; disabled in Performance.', 0, 75)}
        ${range('nodeScale', 'Node size', 'Scale the lights in place.', 60, 180)}
        ${toggle('stars', 'Starfield', 'A faint field of stars behind the timeline.')}
        ${toggle('labels', 'Graph labels', 'Month labels, cluster names, and the selected session title.')}
        ${toggle('focusDimming', 'Focus dimming', 'Dim surrounding nodes when a session is selected.')}
      </section>
      <section id="settings-trails" role="tabpanel" aria-labelledby="settings-tab-trails" hidden><h3>Trails &amp; playback</h3><p class="settings-description">Trails start at creation and end at the latest recorded message.</p>
        ${select('trails', 'Session trails', 'Choose how much history to draw on the graph.', [['all', 'All sessions'], ['selected', 'Selected session'], ['off', 'Hidden']])}
        ${range('trailOpacity', 'Trail brightness', 'Fade lifetime trails into the background.', 0, 100)}
        ${toggle('trailFlow', 'Flowing trails', 'A decorative pulse along each lifetime; respects Motion.')}
        ${range('trailSpeed', 'Flow speed', 'How quickly the light travels along the trails.', 10, 100)}
        ${toggle('relationships', 'Relationship links', 'Show recorded fork and child connections.')}
        ${select('constellations', 'Similarity constellations', 'Arcs between sessions with similar prompts; brighter means more similar. Highlights shows a few of the strongest when nothing is selected, then the selected session’s matches. Requires semantic search.', [['selected', 'Highlights'], ['all', 'All strong links'], ['off', 'Off']])}
        ${toggle('messageDots', 'Message dots', 'User and assistant messages, colored to match the selected session.')}
        ${range('playbackSpeed', 'Playback speed', '1× plays the full timeline in 15 seconds.', .25, 3, '×', .25)}
        <p class="settings-footnote">Message dots sit at their saved times. Flow is a visual effect.</p>
      </section>
      <section id="settings-privacy" role="tabpanel" aria-labelledby="settings-tab-privacy" hidden><h3>Privacy</h3><p class="settings-description">Local storage and network access.</p>
        <div class="settings-note"><span><strong>Public profile</strong><br>Choose which usage fields to share. Nothing uploads until you review a preview and publish.</span><button class="secondary-button settings-publishing">Publishing settings</button></div>
        <div class="setting-row"><span><strong>Processed on this computer</strong><small>Importing, indexing, search, and visualization run locally. Imports only read your selected sources.</small></span></div>
        <div class="setting-row"><span><strong>Optional workspace sync</strong><small>Manage automatic uploads in Sources. Your workspace’s sharing rules determine who can read synced conversations.</small></span></div>
        <div class="setting-row"><span><strong>Semantic search is opt-in</strong><small>When enabled, SessionGraph downloads its embedding model from Hugging Face once. Embedding and semantic search run on this computer.</small></span></div>
        <div class="setting-row"><span><strong>Update checks use the internet</strong><small>Desktop update checks and downloads contact GitHub, and npm installation contacts its registry. These services receive ordinary connection metadata, including your public IP address.</small></span></div>
        <div class="setting-row"><span><strong>Continuing a session is your choice</strong><small>Explicitly launching another harness lets it read the selected context. It may contact its model provider under its own privacy settings.</small></span></div>
        <div class="setting-row"><span><strong>Protected by your device's security</strong><small>Saved conversations, search text, and handoff files are stored as plain local files, protected by your device's access controls. Disk encryption and backup or sync settings affect confidentiality. Deselecting a source keeps previously imported history.</small></span></div>
      </section>
    </div></div><footer class="settings-footer"><span class="settings-save-status" role="status">Changes save automatically on this device.</span><button class="text-button settings-reset">Restore defaults</button><button class="primary-button settings-done">Done</button></footer>`;
  document.body.append(dialog);
  const events = new AbortController(), options = { signal: events.signal };
  const cloud = createCloudSettings(dialog, events.signal, () => callbacks.change({ autoImport: true }));
  const archived = dialog.querySelector<HTMLInputElement>('.settings-archived')!;
  archived.addEventListener('change', () => callbacks.changeArchived(archived.checked), options);
  let focus: HTMLElement | null = null;
  let sourceRequest = 0, sourcesLoading = false, sourcesRunning = false, active: Section = 'interface';
  let locationSaving = false;
  const sourceControls = () => {
    dialog.querySelectorAll<HTMLInputElement | HTMLButtonElement>('.settings-source, .settings-import').forEach((control) => { control.disabled = sourcesLoading || sourcesRunning || locationSaving; });
    locations.setDisabled(sourcesLoading || sourcesRunning);
    if (!dialog.querySelector('.settings-source')) (dialog.querySelector('.settings-import') as HTMLButtonElement).disabled = true;
  };
  const locations = createSourceLocations(dialog.querySelector('.settings-sources-list')!, { settings: true, busy(value) { locationSaving = value; sourceControls(); } });
  async function loadSources() {
    if (locationSaving) return;
    void cloud.poll();
    const request = ++sourceRequest; sourcesLoading = true; sourceControls();
    const list = dialog.querySelector('.settings-sources-list')!;
    list.textContent = 'Finding local session sources…';
    try {
      const sources = await callbacks.getSources();
      if (events.signal.aborted || request !== sourceRequest) return;
      list.innerHTML = sortSources(sources).map(source => locations.option(source)).join('');
    } catch (error) {
      if (events.signal.aborted || request !== sourceRequest) return;
      list.textContent = error instanceof Error ? error.message : 'Could not detect sources.';
      const retry = document.createElement('button'); retry.className = 'secondary-button'; retry.textContent = 'Retry'; retry.addEventListener('click', () => void loadSources(), options); list.append(retry);
    } finally {
      if (request === sourceRequest && !events.signal.aborted) { sourcesLoading = false; sourceControls(); (dialog.querySelector('.settings-import') as HTMLButtonElement).disabled ||= !list.querySelector('.settings-source'); }
    }
  }
  dialog.querySelector('.settings-import')!.addEventListener('click', async () => {
    const ids = [...dialog.querySelectorAll<HTMLInputElement>('.settings-source:checked')].map((input) => input.value);
    sourcesRunning = true; sourceControls();
    dialog.querySelector('.settings-import-progress')!.textContent = 'Starting import…';
    try { await callbacks.importSources(ids); }
    catch (error) { sourcesRunning = false; sourceControls(); dialog.querySelector('.settings-import-progress')!.textContent = error instanceof Error ? error.message : 'Import unavailable.'; }
  }, options);
  const semanticToggle = dialog.querySelector<HTMLInputElement>('.settings-semantic')!, semanticPause = dialog.querySelector<HTMLButtonElement>('.settings-semantic-pause')!;
  const semanticDelete = dialog.querySelector<HTMLButtonElement>('.settings-semantic-delete')!, semanticProgress = dialog.querySelector<HTMLProgressElement>('.settings-semantic-progress')!;
  let semanticTimer = 0, semanticStatus: SemanticStatus | undefined, deleteArmed = 0;
  function renderSemantic(status?: SemanticStatus, error?: string) {
    semanticStatus = status ?? semanticStatus;
    const current = semanticStatus, described = current && describeSemantic(current);
    dialog.querySelector('.settings-semantic-status')!.textContent = error || described?.text || 'Semantic search is unavailable.';
    semanticToggle.checked = Boolean(current?.enabled);
    semanticPause.hidden = !current?.enabled || current.state === 'ready';
    semanticPause.textContent = current?.paused ? 'Resume' : 'Pause';
    semanticDelete.hidden = !current || (!current.indexed && !current.model.downloaded);
    semanticProgress.hidden = described?.progress === undefined;
    semanticProgress.value = described?.progress ?? 0;
  }
  async function pollSemantic() {
    window.clearTimeout(semanticTimer);
    if (!dialog.open || active !== 'search') return;
    try { const status = await semanticApi.status(); renderSemantic(status); callbacks.semanticChanged(status); }
    catch (error) { renderSemantic(undefined, error instanceof Error ? error.message : undefined); }
    const busy = semanticStatus && ['downloading', 'indexing'].includes(semanticStatus.state);
    semanticTimer = window.setTimeout(() => void pollSemantic(), busy ? 1500 : 8000);
  }
  async function changeSemantic(action: () => Promise<SemanticStatus>) {
    semanticToggle.disabled = semanticPause.disabled = semanticDelete.disabled = true;
    try { const status = await action(); renderSemantic(status); callbacks.semanticChanged(status); }
    catch (error) { renderSemantic(undefined, error instanceof Error ? error.message : 'Could not change semantic search.'); }
    finally { semanticToggle.disabled = semanticPause.disabled = semanticDelete.disabled = false; void pollSemantic(); }
  }
  semanticToggle.addEventListener('change', () => void changeSemantic(() => semanticApi.configure({ enabled: semanticToggle.checked, paused: false })), options);
  semanticPause.addEventListener('click', () => void changeSemantic(() => semanticApi.configure({ paused: !semanticStatus?.paused })), options);
  semanticDelete.addEventListener('click', () => {
    // Two clicks: the first arms deletion for a few seconds.
    if (!deleteArmed) { semanticDelete.textContent = 'Click again to delete'; deleteArmed = window.setTimeout(() => { deleteArmed = 0; semanticDelete.textContent = 'Delete semantic data'; }, 4000); return; }
    window.clearTimeout(deleteArmed); deleteArmed = 0; semanticDelete.textContent = 'Delete semantic data';
    void changeSemantic(() => semanticApi.clear());
  }, options);
  const close = () => dialog.close();
  dialog.querySelector('.settings-publishing')!.addEventListener('click', () => { dialog.close(); callbacks.publishing(); }, options);
  for (const selector of ['.settings-close', '.settings-done']) dialog.querySelector(selector)!.addEventListener('click', close, options);
  dialog.addEventListener('close', () => { callbacks.visibility(); focus?.focus({ preventScroll: true }); }, options);
  dialog.addEventListener('keydown', (event) => { event.stopPropagation(); }, options);
  dialog.addEventListener('close', () => window.clearTimeout(semanticTimer), options);
  function activate(id: Section) {
    active = id;
    for (const [section] of tabs) {
      const tab = dialog.querySelector<HTMLButtonElement>(`[data-tab="${section}"]`)!;
      tab.setAttribute('aria-selected', String(section === id)); tab.tabIndex = section === id ? 0 : -1;
      dialog.querySelector<HTMLElement>(`#settings-${section}`)!.hidden = section !== id;
    }
    dialog.querySelector('.settings-content')!.scrollTop = 0;
    if (dialog.open && active === 'sources') void loadSources();
    if (dialog.open && active === 'search') void pollSemantic();
  }
  for (const tab of dialog.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
    tab.addEventListener('click', () => activate(tab.dataset.tab as Section), options);
    tab.addEventListener('keydown', (event) => {
      const index = tabs.findIndex(([id]) => id === tab.dataset.tab);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : ['ArrowRight', 'ArrowDown'].includes(event.key) ? (index + 1) % tabs.length : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? (index + tabs.length - 1) % tabs.length : -1;
      if (next < 0) return;
      event.preventDefault(); activate(tabs[next][0]); dialog.querySelector<HTMLButtonElement>(`[data-tab="${tabs[next][0]}"]`)!.focus();
    }, options);
  }
  dialog.addEventListener('input', (event) => {
    const control = event.target as HTMLInputElement | HTMLSelectElement, key = control.dataset.pref;
    if (!key) return;
    const value = control.type === 'checkbox' ? (control as HTMLInputElement).checked : control.type === 'range' ? Number(control.value) : control.value;
    callbacks.change({ [key]: value });
  }, options);
  dialog.querySelector('.settings-preview')!.addEventListener('click', callbacks.previewSound, options);
  dialog.querySelector('.settings-reset')!.addEventListener('click', () => { callbacks.changeArchived(false); callbacks.change({ ...DEFAULT_PREFERENCES }); }, options);
  return {
    open(section?: Section) {
      if (dialog.open && !section) return;
      if (section) activate(section);
      if (!dialog.open) {
        archived.checked = callbacks.getArchived();
        focus = document.activeElement as HTMLElement;
        dialog.showModal();
        callbacks.visibility();
        if (active === 'sources') void loadSources();
        if (active === 'search') void pollSemantic();
      }
      dialog.querySelector<HTMLButtonElement>('[aria-selected="true"]')!.focus();
    },
    importStatus(status: ImportStatus) {
      const wasRunning = sourcesRunning; sourcesRunning = status.running; sourceControls();
      dialog.querySelector('.settings-import-progress')!.textContent = status.running ? `Importing · ${status.imported.toLocaleString()} saved` : `${status.imported.toLocaleString()} imported · ${status.unchanged.toLocaleString()} unchanged${status.failed ? ` · ${status.failed} unavailable` : ''}${status.errors.length ? ` · ${status.errors[0]}` : ''}`;
      if (wasRunning && !status.running && dialog.open && active === 'sources') void loadSources();
    },
    render(values: Preferences, saved: boolean, saving: SaveState = 'saved', error?: string) {
      archived.checked = callbacks.getArchived();
      for (const control of dialog.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-pref]')) {
        const key = control.dataset.pref as keyof Preferences;
        if (control.type === 'checkbox') (control as HTMLInputElement).checked = Boolean(values[key]);
        else control.value = String(values[key]);
        const output = dialog.querySelector<HTMLOutputElement>(`[data-output="${key}"]`);
        if (output) output.value = `${values[key]}${output.dataset.unit}`;
        control.disabled = (key === 'bloom' && values.quality === 'performance') || (key === 'trailSpeed' && (!values.trailFlow || values.trails === 'off' || values.motion === 'off'));
      }
      dialog.querySelector('.settings-save-status')!.textContent = saving === 'saving' ? 'Saving preferences…' : saving === 'error' ? error || 'Could not save preferences.' : saved ? 'Saved on this device.' : 'Preferences storage is unavailable.';
      (dialog.querySelector('.settings-preview') as HTMLButtonElement).disabled = values.muted || !values.clickSounds || !values.clickVolume;
      refreshSelects(dialog);
    },
    audioStatus(text: string) { dialog.querySelector('.settings-audio-status')!.textContent = text; },
    dispose() { events.abort(); locations.dispose(); window.clearTimeout(semanticTimer); window.clearTimeout(deleteArmed); dialog.remove(); },
  };
}
