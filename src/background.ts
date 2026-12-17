import { sourceName } from '@sessiongraph/core/sources';
import { requestLocal } from './local-api';
import type { backgroundStatus as readStatus } from '../server/background-cloud';

type Status = ReturnType<typeof readStatus>;
const route = '/api/sessiongraph/background';
export const backgroundStatus = () => requestLocal<Status>(route, 'Could not check background sync.', { signal: AbortSignal.timeout(10_000) });

export function createCloudSettings(dialog: HTMLDialogElement, signal: AbortSignal, enabledImport: () => void) {
  const message = dialog.querySelector<HTMLElement>('.settings-cloud-status')!;
  const action = dialog.querySelector<HTMLButtonElement>('.settings-cloud-action')!;
  const review = dialog.querySelector<HTMLElement>('.settings-cloud-review')!;
  const semantic = review.querySelector<HTMLInputElement>('input')!;
  const confirm = review.querySelector<HTMLButtonElement>('.settings-cloud-confirm')!;
  const cancel = review.querySelector<HTMLButtonElement>('.settings-cloud-cancel')!;
  let status: Status | undefined, timer = 0, busy = false;
  function render(next: Status) {
    status = next;
    const { cloud, autoImport, selected, tokenAvailable } = next;
    action.hidden = !cloud && (!tokenAvailable || !selected.length);
    action.textContent = cloud ? 'Turn off' : 'Set up';
    if (!cloud) {
      message.textContent = !selected.length ? 'Save an import selection first.' : tokenAvailable
        ? 'Off. Sync selected conversations with your workspace.'
        : 'Off. Set SESSIONGRAPH_CLOUD_TOKEN in your terminal, then run ssg cloud auto on --yes.';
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
    try {
      const next = await backgroundStatus();
      if (visible() && review.hidden && !busy) render(next);
    } catch { message.textContent = 'Could not check background sync.'; }
    if (visible()) timer = window.setTimeout(poll, 4000);
  }
  async function save(enabled: boolean) {
    if (busy || !status) return;
    busy = action.disabled = confirm.disabled = cancel.disabled = true;
    try {
      render(await requestLocal<Status>(route, 'Could not change Cloud sync.', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SessionGraph-Action': 'cloud' },
        body: JSON.stringify(enabled ? { enabled, confirmed: true, semantic: semantic.checked, sources: status.selected } : { enabled }),
      }));
      review.hidden = true;
      if (enabled) enabledImport();
    } catch (error) { message.textContent = error instanceof Error ? error.message : 'Could not change Cloud sync.'; }
    finally {
      busy = action.disabled = confirm.disabled = cancel.disabled = false;
      if (visible() && review.hidden) timer = window.setTimeout(poll, 4000);
    }
  }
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
