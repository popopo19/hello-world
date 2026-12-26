import { groupState, groupWords } from '../shared/groups';
import type { AccessMode, AgentInstance, CallStatus, Capability, InstanceStatus, RunStatus } from '../shared/types';

export const AVAILABLE: { group: string; id: Capability; label: string; help: string }[] = [
  { group: 'Files and commands', id: 'read_files', label: 'Read files', help: 'In its own worktree' },
  { group: 'Files and commands', id: 'read_project', label: 'Read your project folder', help: 'Read-only, including files not in git yet' },
  { group: 'Files and commands', id: 'read_extra', label: 'Extra read access', help: 'Folders and files outside its own that you pick or approve. Never also stops it asking for any' },
  { group: 'Files and commands', id: 'read_worktrees', label: "Read other agents' worktrees", help: 'Read-only: the files in the worktrees of the agents it can reach in the same repository (not .git or secret-looking files). Never writes there' },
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
  { group: 'Approvals', id: 'approve_requests', label: "Approve other agents' requests", help: 'Decides permission requests of agents it can reach, following its instructions. When unsure, it asks you' },
];
export const MODE: Record<AccessMode, string> = { allow: 'Allow', ask: 'Ask me', deny: 'Never' };
export const STATUS: Record<InstanceStatus, string> = {
  idle: 'Idle', running: 'Working', 'waiting-for-approval': 'Needs you', paused: 'Paused',
};
type Waitable = Pick<AgentInstance, 'status' | 'waiting'>;
/** What a waiting agent is waiting for (short, for lists); a waiting agent with no reason says "Needs you". Other statuses keep their word. */
/** The reason counts for a working agent (blocked on a reply, or queued) as well as one waiting for approval; never for idle or paused. */
const reasonOf = (a: Waitable) => (a.status === 'running' || a.status === 'waiting-for-approval' ? a.waiting : undefined);
export const statusText = (a: Waitable): string => reasonOf(a)?.short ?? STATUS[a.status];
/** The full reason for a hover or header; undefined when not waiting or no reason is known. */
export const statusTitle = (a: Waitable): string | undefined => reasonOf(a)?.text;
/** Blocked on another agent's reply. */
export const replyWait = (a: Waitable): boolean => reasonOf(a)?.cause === 'call_reply';
/** The status a dot is coloured by: a reply wait looks like a wait for approval (it is not counted as one). */
export const shownStatus = (a: Waitable): InstanceStatus => (replyWait(a) ? 'waiting-for-approval' : a.status);
/** The agent column's words: a reply wait is just "Waiting" (the title and header say for whom). */
export const columnText = (a: Waitable): string => (replyWait(a) ? 'Waiting' : statusText(a));

/** Rail tooltip for a project that has waiting agents: one with a reason says it; several count; none waiting for approval (for example only paused) says "Waiting for you". */
export function waitWordsFor(agents: (Waitable & { name: string })[]): string {
  const w = agents.filter((a) => a.status === 'waiting-for-approval');
  if (w.length === 0) return 'Waiting for you';
  if (w.length > 1) return `${w.length} agents waiting`;
  return w[0]!.waiting ? `${w[0]!.name}: ${w[0]!.waiting.text}` : 'Waiting for you';
}

/** Rail tooltip for a project: how many work, then what is waited for. `waiting` = some agent waits for the user; without it, a single agent blocked on a reply or queued still says why. */
export function projectRailStatus(agents: (Waitable & { name: string })[], working: number, waiting: boolean): string {
  const blocked = agents.filter((a) => reasonOf(a));
  const one = blocked.length === 1 ? blocked[0]! : undefined;
  const words = waiting ? waitWordsFor(agents) : one ? `${one.name}: ${statusTitle(one)}` : undefined;
  const busy = working ? `${working} agent${working === 1 ? '' : 's'} working` : undefined;
  return [busy, words].filter(Boolean).join(', ') || 'Idle';
}

/** Rail tooltip for one standalone agent: the full reason when it has one, else its status word. */
export const soloRailStatus = (a: Waitable): string => statusTitle(a) ?? (a.status === 'waiting-for-approval' ? 'Waiting for you' : statusText(a));

/** A header's words: the full sentence where there is one (keeping a group's "Working, " in front), else the short words. */
export const headerText = (text: string, title?: string): string => (title ? `${text.startsWith('Working, ') ? 'Working, ' : ''}${title}` : text);

/** The one member with a reason, when exactly one has one and no other member waits for approval without one. */
function onlyReason(head: Pick<AgentInstance, 'groupStatus'>, members: Waitable[]): Waitable | undefined {
  const g = head.groupStatus;
  const withReason = members.filter((m) => reasonOf(m));
  const one = withReason[0];
  if (withReason.length !== 1 || !g || !one) return undefined;
  return g.waiting <= (one.status === 'waiting-for-approval' ? 1 : 0) ? one : undefined;
}

/** A group head's status words. `members` = the head and its clones. Exactly one clone has a reason: that reason ("Working, " in front if others work). Otherwise the counts. */
export function groupStatusText(head: Pick<AgentInstance, 'status' | 'waiting' | 'groupStatus'>, members: Waitable[]): string {
  const g = head.groupStatus;
  if (!g || g.total < 2) return statusText(head);
  const one = onlyReason(head, members);
  if (one) {
    const others = g.working - (one.status === 'running' ? 1 : 0);
    return others > 0 ? `Working, ${statusText(one)}` : statusText(one);
  }
  return groupWords(head);
}
export function groupStatusTitle(head: Pick<AgentInstance, 'groupStatus' | 'status' | 'waiting'>, members: Waitable[]): string | undefined {
  const g = head.groupStatus;
  if (!g || g.total < 2) return statusTitle(head);
  const one = onlyReason(head, members);
  return one ? statusTitle(one) : undefined;
}
/**
 * A head's status in the agent column and chat header: the dot's status, the words and the full sentence. `members` = the head and its clones.
 * It is green only if some member is really working, not just blocked on a reply. The Dashboard keeps groupStatusText for its words.
 */
export function shownAgent(head: Pick<AgentInstance, 'status' | 'waiting' | 'groupStatus'>, members: Waitable[]): { status: InstanceStatus; text: string; title?: string } {
  const g = head.groupStatus;
  if (!g || g.total < 2) return { status: shownStatus(head), text: columnText(head), title: statusTitle(head) };
  const replies = members.filter(replyWait);
  if (!replies.length) {
    const s = groupState(head);
    return { status: s === 'working' ? 'running' : s === 'waiting' ? 'waiting-for-approval' : 'idle', text: groupStatusText(head, members), title: groupStatusTitle(head, members) };
  }
  const working = g.working - replies.filter((m) => m.status === 'running').length;
  const asking = g.waiting - replies.filter((m) => m.status === 'waiting-for-approval').length;
  const status = working > 0 ? 'running' : 'waiting-for-approval';
  if (asking > 0) return { status, text: groupWords({ status: head.status, groupStatus: { ...g, working } }) };
  // One sentence for the header only when every reply wait says the same.
  const title = new Set(replies.map(statusTitle)).size === 1 ? statusTitle(replies[0]!) : undefined;
  if (working === 0) return { status, text: 'Waiting', title };
  return replies.length === 1 ? { status, text: 'Working, Waiting', title } : { status, text: 'Working' };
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
