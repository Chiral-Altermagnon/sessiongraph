import { basename, isAbsolute, resolve } from 'node:path';
import type { Session } from '@sessiongraph/core/types';
import { annotateGitCheckouts } from './git-checkouts';
import { fingerprint, invalid, LibraryError, localPath } from './library-query';
import type { SessionGraphStore } from './store';

export type ProjectPolicy = { version: string; mode: 'unconfigured' | 'selected' | 'all'; ids: string[] };
type Project = { id: string; label: string };
export type ProjectChange = { version: string } & (
  { catalog: Project[] } |
  { selection: { mode: 'all'; confirmed: true } | { mode: 'selected'; projects: { id: string; label?: string }[] } }
);
export type ProjectRequest = (change?: ProjectChange) => Promise<ProjectPolicy>;
export const allWarning = 'Warning: Sharing all sessions includes personal projects, future projects and sessions without a known project.';
export const chooseProjects = 'Choose projects in Cloud → Sources or run ssg cloud projects --include . --yes.';

export function validateProjects(value: ProjectPolicy) {
  if (!/^[\w-]{43}$/.test(value?.version) || !['unconfigured', 'selected', 'all'].includes(value.mode) ||
      !Array.isArray(value.ids) || value.ids.some(id => !/^[a-f0-9]{64}$/.test(id)))
    throw new LibraryError('CLOUD_SYNC', 'Could not verify the Cloud project selection.');
  return value;
}

// A native project can be a global bucket spanning unrelated directories.
// Use Git identity across worktrees, otherwise only an exact saved directory.
export function projectKey(session: Session) {
  if (session.checkout) return session.checkout.repository;
  if (!isAbsolute(session.directory) || /^[\\/]{2}/.test(session.directory) || session.directory.includes('\0')) return;
  const directory = resolve(session.directory);
  if (basename(directory)) return fingerprint(['directory', directory]);
}

export async function projectInventory(store: SessionGraphStore) {
  const found = new Map<string, Project & { directories: Set<string>; sessions: number }>();
  let unassigned = 0;
  for (const s of await annotateGitCheckouts(store.allSessions(), { fresh: true })) {
    const id = projectKey(s);
    if (!id) { unassigned++; continue; }
    const label = (s.checkout?.repositoryLabel || basename(resolve(s.directory)))
      .replace(/[/\\\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 128) || 'Project';
    const project = found.get(id) ?? { id, label, directories: new Set<string>(), sessions: 0 };
    project.directories.add(resolve(s.directory));
    if (s.checkout) project.directories.add(resolve(s.checkout.worktree));
    project.sessions++;
    found.set(id, project);
  }
  const projects = Array.from(found.values(), p => ({ ...p, directories: [...p.directories].sort() }));
  return { projects: projects.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id)), unassigned };
}

export type Inventory = Awaited<ReturnType<typeof projectInventory>>;
export function selectProjects(inventory: Inventory, values: string[]) {
  const selected = new Map<string, Project>();
  for (const value of values) {
    const path = localPath(value);
    const matches = inventory.projects.filter(p => /^[a-f0-9]{12,64}$/.test(value)
      ? p.id.startsWith(value) : p.directories.includes(path));
    if (matches.length !== 1) invalid('Choose an exact directory or unique ID from ssg cloud projects.');
    const { id, label } = matches[0];
    selected.set(id, { id, label });
  }
  return [...selected.values()];
}

// Serialize only explicitly chosen labels and opaque keys. Working paths,
// counts, titles and prompts are local even when publishing the entire picker.
export async function changeProjects(request: ProjectRequest, change: ProjectChange) {
  const items = 'catalog' in change ? change.catalog : change.selection.mode === 'selected' ? change.selection.projects : [];
  if (items.length > 1000 || Buffer.byteLength(JSON.stringify(change)) > 96000)
    invalid('Project selection too large. Choose fewer projects with --include.');
  return request(change);
}
