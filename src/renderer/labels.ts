import { groupWords } from '../shared/groups';
import type { AccessMode, AgentInstance, CallStatus, Capability, InstanceStatus, RunStatus } from '../shared/types';

export const AVAILABLE: { group: string; id: Capability; label: string; help: string }[] = [
  { group: 'Files and commands', id: 'read_files', label: 'Read files', help: 'In its own worktree' },
  { group: 'Files and commands', id: 'read_project', label: 'Read your project folder', help: 'Read-only, including files not in git yet' },
  { group: 'Files and commands', id: 'read_extra', label: 'Extra read access', help: 'Folders and files outside its own that you pick or approve. Never also stops it asking for any' },
  { group: 'Files and commands', id: 'write_files', label: 'Write files', help: 'In its own worktree' },
  { group: 'Files and commands', id: 'run_commands', label: 'Run any command', help: 'Sandboxed to its worktree' },
  { group: 'Files and commands', id: 'network', label: 'Use the network', help: 'In commands it runs, and for web search and fetching pages' },
  { group: 'Git', id: 'git_commit', label: 'Commit', help: 'To its own branch' },
  { group: 'Git', id: 'read_default_branch', label: 'Read git history', help: "Every branch, including other agents' work, and the repo's git config" },
  { group: 'Git', id: 'merge', label: 'Merge', help: "Any agent's work, into the project's main branch" },
  { group: 'Other agents', id: 'list_agents', label: 'See other agents', help: 'Who they are, and if they are busy' },
  { group: 'Other agents', id: 'ask_agent', label: 'Message other agents', help: 'And wait for the reply' },
  { group: 'Other agents', id: 'assign_task', label: 'Give other agents tasks', help: 'To do in the background' },
  { group: 'Other agents', id: 'get_task_status', label: 'Check on tasks', help: 'That it gave other agents' },
  { group: 'Memory', id: 'remember', label: 'Remember', help: 'Save facts for later tasks' },
  { group: 'Memory', id: 'recall', label: 'Recall', help: 'Search its own memory' },
  { group: 'Memory', id: 'edit_memory', label: 'Edit memory', help: 'Change and delete its own' },
  { group: 'Project', id: 'read_todos', label: 'Read tasks', help: "This project's task list" },
  { group: 'Project', id: 'edit_todos', label: 'Edit tasks', help: 'Add, edit, move and reorder tasks (not delete)' },
  { group: 'Project', id: 'read_project_files', label: 'Read project files', help: "List and read the files on this project's Files tab" },
  { group: 'Project', id: 'write_project_files', label: 'Write project files', help: 'Add or replace files on the Files tab (text only)' },
  { group: 'Project', id: 'update_project_doc', label: 'Edit the project doc', help: 'Every agent is given it' },
];
export const MODE: Record<AccessMode, string> = { allow: 'Allow', ask: 'Ask me', deny: 'Never' };
export const STATUS: Record<InstanceStatus, string> = {
  idle: 'Idle', running: 'Working', 'waiting-for-approval': 'Needs you', paused: 'Paused',
};
type Waitable = Pick<AgentInstance, 'status' | 'waiting'>;
/** What a waiting agent is waiting for (short, for lists); a waiting agent with no reason says "Needs you". Other statuses keep their word. */
export const statusText = (a: Waitable): string => (a.status === 'waiting-for-approval' ? a.waiting?.short ?? STATUS[a.status] : STATUS[a.status]);
/** The full reason for a hover or header; undefined when not waiting or no reason is known. */
export const statusTitle = (a: Waitable): string | undefined => (a.status === 'waiting-for-approval' ? a.waiting?.text : undefined);

/** A group head's status words. `members` = the head and its clones. Exactly one waiting: its reason ("Working, " in front if others work). Otherwise the counts. */
export function groupStatusText(head: Pick<AgentInstance, 'status' | 'waiting' | 'groupStatus'>, members: Waitable[]): string {
  const g = head.groupStatus;
  if (!g || g.total < 2) return statusText(head);
  const one = g.waiting === 1 ? members.filter((m) => m.status === 'waiting-for-approval') : [];
  if (one.length === 1) return g.working > 0 ? `Working, ${statusText(one[0]!)}` : statusText(one[0]!);
  return groupWords(head);
}
export function groupStatusTitle(head: Pick<AgentInstance, 'groupStatus' | 'status' | 'waiting'>, members: Waitable[]): string | undefined {
  const g = head.groupStatus;
  if (!g || g.total < 2) return statusTitle(head);
  const one = members.filter((m) => m.status === 'waiting-for-approval');
  return g.waiting === 1 && one.length === 1 ? statusTitle(one[0]!) : undefined;
}
export const RUN: Record<RunStatus, string> = { running: 'Working', succeeded: 'Done', failed: 'Failed', cancelled: 'Stopped' };
export const CALL: Record<CallStatus, string> = { waiting: 'Waiting', queued: 'Queued until free', running: 'Working', done: 'Answered', failed: 'Failed' };

export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
/** Paths in the agent's own worktree read better without it. Paths elsewhere stay whole. */
export const shorten = (text: string, agent?: AgentInstance) => (agent ? text.replaceAll(agent.worktreePath + '/', '') : text);

export const count = (n: number) => n.toLocaleString();
export const money = (n: number) => (n > 0 && n < 0.01 ? 'under $0.01' : `$${n.toFixed(2)}`);
export const when = (at: number) => new Date(at).toLocaleString();
