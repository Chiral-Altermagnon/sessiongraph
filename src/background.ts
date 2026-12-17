import { sourceName } from '@sessiongraph/core/sources';
import { requestLocal } from './local-api';
import type { backgroundStatus as readStatus } from '../server/background-cloud';
import type { Inventory, ProjectPolicy } from '../server/cloud-projects';

type Status = ReturnType<typeof readStatus>;
const route = '/api/sessiongraph/background';
export const backgroundStatus = (slug?: string) => requestLocal<Status>(slug ? `${route}?workspace=${encodeURIComponent(slug)}` : route, 'Could not check background sync.', { signal: AbortSignal.timeout(10_000) });

export function createCloudSettings(dialog: HTMLDialogElement, signal: AbortSignal, enabledImport: () => void) {
  const message = dialog.querySelector<HTMLElement>('.settings-cloud-status')!;
  const action = dialog.querySelector<HTMLButtonElement>('.settings-cloud-action')!;
  const review = dialog.querySelector<HTMLElement>('.settings-auto-review')!;
  const picker = dialog.querySelector<HTMLSelectElement>('.settings-workspace')!;
  const projects = projectPicker(dialog, signal, () => status?.workspace);
  const semantic = review.querySelector<HTMLInputElement>('input')!;
  const confirm = review.querySelector<HTMLButtonElement>('.settings-cloud-confirm')!;
  const cancel = review.querySelector<HTMLButtonElement>('.settings-cloud-cancel')!;
  let status: Status | undefined, timer = 0, busy = false;
  function render(next: Status) {
    if (status?.workspace !== next.workspace) projects.reset();
    status = next;
    picker.parentElement!.hidden = !next.workspaces.length;
    const options = JSON.stringify(next.workspaces.map(w => [w.slug, w.label]));
    if (picker.dataset.options !== options) {
      picker.replaceChildren(...next.workspaces.map(w => new Option(`${w.label} · /${w.slug}`, w.slug)));
      picker.dataset.options = options;
    }
    picker.value = next.workspace ?? '';
    const { cloud, autoImport, selected, tokenAvailable } = next;
    projects.row.hidden = !cloud && !tokenAvailable;
    action.hidden = !cloud && (!tokenAvailable || !selected.length);
    action.textContent = cloud ? 'Turn off' : 'Set up';
    if (!cloud) {
      message.textContent = !selected.length ? 'Save an import selection first.' : tokenAvailable
        ? 'Off. Sync selected conversations with your workspace.'
        : 'Off. Run ssg login in your terminal to connect a workspace.';
      return;
    }
    const sources = selected.filter(id => cloud.sources.includes(id));
    const state = !autoImport ? 'Paused. Turn on auto-import to resume.' : !sources.length ? 'Paused. No approved sources selected.'
      : cloud.error ? `${cloud.error} Retrying automatically.` : cloud.uploading ? 'Syncing…'
      : cloud.syncedAt ? `Last synced ${new Date(cloud.syncedAt).toLocaleString()}.` : 'Waiting for sessions.';
    message.textContent = [state, cloud.blocked ? `${cloud.blocked} blocked by workspace policy.` : '',
      `Approved: ${cloud.sources.map(sourceName).join(', ')}.${cloud.semantic ? ' Includes prompt vectors.' : ''}`].filter(Boolean).join(' ');
  }
  function visible() { return dialog.open && !dialog.querySelector<HTMLElement>('#settings-sources')!.hidden && !signal.aborted; }
  async function poll() {
    clearTimeout(timer);
    if (!visible() || !review.hidden || busy) return;
    const slug = picker.value;
    try {
      const next = await backgroundStatus(slug || undefined);
      if (visible() && review.hidden && !busy && picker.value === slug) render(next);
    } catch {
      if (!visible() || busy || picker.value !== slug || !review.hidden) return;
      status = undefined;
      projects.reset();
      action.hidden = projects.row.hidden = true;
      picker.value = '';
      message.textContent = 'Could not check background sync.';
    }
    if (visible()) timer = window.setTimeout(poll, 4000);
  }
  async function save(enabled: boolean) {
    if (busy || !status) return;
    busy = picker.disabled = action.disabled = confirm.disabled = cancel.disabled = true;
    try {
      render(await requestLocal<Status>(route, 'Could not change Cloud sync.', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SessionGraph-Action': 'cloud' },
        body: JSON.stringify({ workspace: status.workspace, enabled,
          ...(enabled ? { confirmed: true, semantic: semantic.checked, sources: status.selected } : {}) }),
      }));
      review.hidden = true;
      if (enabled) enabledImport();
    } catch (error) { message.textContent = error instanceof Error ? error.message : 'Could not change Cloud sync.'; }
    finally {
      busy = picker.disabled = action.disabled = confirm.disabled = cancel.disabled = false;
      if (visible() && review.hidden) timer = window.setTimeout(poll, 4000);
    }
  }
  picker.addEventListener('change', () => {
    status = undefined;
    review.hidden = action.hidden = projects.row.hidden = true;
    projects.reset();
    message.textContent = 'Checking…';
    void poll();
  }, { signal });
  action.addEventListener('click', () => {
    if (!status) return;
    if (status.cloud) { void save(false); return; }
    action.hidden = true;
    review.hidden = false;
    semantic.checked = false;
    review.querySelector('strong')!.textContent = status.selected.map(sourceName).join(', ');
  }, { signal });
  cancel.addEventListener('click', () => { review.hidden = true; void poll(); }, { signal });
  const reset = () => { clearTimeout(timer); review.hidden = action.hidden = true; };
  confirm.addEventListener('click', () => void save(true), { signal });
  dialog.addEventListener('close', reset, { signal });
  signal.addEventListener('abort', reset, { once: true });
  return { poll };
}

function projectPicker(dialog: HTMLDialogElement, signal: AbortSignal, workspace: () => string | undefined) {
  const row = dialog.querySelector<HTMLElement>('.settings-projects-row')!;
  const status = row.querySelector('small')!, open = row.querySelector('button')!;
  const panel = dialog.querySelector<HTMLElement>('.settings-projects')!;
  const all = panel.querySelector<HTMLInputElement>('.settings-projects-all')!;
  const warning = panel.querySelector<HTMLElement>('.settings-projects-warning')!;
  const confirm = warning.querySelector('input')!;
  const selection = panel.querySelector<HTMLElement>('.settings-projects-selection')!;
  const list = selection.querySelector<HTMLElement>('.settings-projects-list')!;
  const search = selection.querySelector('input')!;
  const save = panel.querySelector<HTMLButtonElement>('.settings-projects-save')!;
  const cancel = panel.querySelector<HTMLButtonElement>('.settings-projects-cancel')!;
  const request = <T>(body: object) => requestLocal<T>(`${route}/projects`, 'Could not load Cloud projects.', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SessionGraph-Action': 'cloud' },
    body: JSON.stringify({ ...body, workspace: workspace() }), signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  let version = '', generation = 0;
  const selected = new Set<string>();
  function close() {
    generation++;
    panel.hidden = true; open.disabled = panel.inert;
    list.replaceChildren(); selected.clear();
  }
  function mode() {
    selection.hidden = all.checked;
    warning.hidden = !all.checked;
    save.disabled = all.checked && !confirm.checked;
    save.textContent = all.checked ? 'Share all sessions' : selected.size ? `Save ${selected.size} selected` : 'Make all private';
  }
  function describe(policy: ProjectPolicy) {
    status.textContent = policy.mode === 'all' ? 'Sharing all sessions, including personal projects.' :
      policy.mode === 'selected' ? `${policy.ids.length} project${policy.ids.length === 1 ? '' : 's'} approved.` : 'Choose projects to enable uploads.';
  }
  open.addEventListener('click', async () => {
    const current = ++generation;
    open.disabled = true;
    status.textContent = 'Loading projects…';
    try {
      const { projects, policy } = await request<Inventory & { policy: ProjectPolicy }>({});
      if (!dialog.open || signal.aborted || current !== generation) return;
      describe(policy);
      version = policy.version;
      for (const id of policy.ids) selected.add(id);
      const local = new Set(projects.map(p => p.id));
      for (const id of selected) if (!local.has(id)) projects.push({ id, label: 'Previously selected', directories: [], sessions: 0 });
      for (const p of projects) {
        const label = document.createElement('label'), name = document.createElement('span');
        const title = document.createElement('strong'), detail = document.createElement('small');
        const box = document.createElement('input');
        label.className = 'setting-row';
        title.textContent = `${p.label} · ${p.sessions}`;
        detail.textContent = `${p.id.slice(0, 12)} · ${p.directories.join(', ')}`;
        box.type = 'checkbox'; box.value = p.id; box.checked = selected.has(p.id);
        name.append(title, detail); label.append(name, box); list.append(label);
      }
      if (!projects.length) list.textContent = 'Import sessions with a project directory first.';
      search.value = ''; confirm.checked = false; all.checked = policy.mode === 'all';
      mode(); panel.hidden = false;
    } catch (error) {
      if (current !== generation) return;
      status.textContent = (error as Error).message;
      close();
    }
  }, { signal });
  list.addEventListener('change', e => {
    const box = e.target as HTMLInputElement;
    if (box.checked) selected.add(box.value); else selected.delete(box.value);
    mode();
  }, { signal });
  search.addEventListener('input', () => {
    for (const label of list.querySelectorAll('label'))
      label.style.display = label.textContent.toLowerCase().includes(search.value.trim().toLowerCase()) ? '' : 'none';
  }, { signal });
  all.addEventListener('change', () => { confirm.checked = false; mode(); }, { signal });
  confirm.addEventListener('change', mode, { signal });
  cancel.addEventListener('click', close, { signal });
  dialog.addEventListener('close', close, { signal });
  save.addEventListener('click', async () => {
    const current = generation;
    panel.inert = true;
    status.textContent = 'Saving projects…';
    try {
      const policy = await request<ProjectPolicy>(all.checked ? { version, mode: 'all', confirmed: confirm.checked }
        : { version, mode: 'selected', ids: [...selected] });
      if (current !== generation) return;
      describe(policy);
      close();
    } catch (error) { if (current === generation) status.textContent = (error as Error).message; }
    finally { panel.inert = false; open.disabled = !panel.hidden; }
  }, { signal });
  return { row, reset() { close(); status.textContent = 'Choose projects and repositories for this device.'; } };
}
