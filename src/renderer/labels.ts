import type { AccessMode, AgentInstance, CallStatus, Capability, InstanceStatus, RunStatus } from '../shared/types';

/** Capabilities that do something today. The rest appear as their milestones land. */
export const AVAILABLE: { id: Capability; label: string; help: string }[] = [
  { id: 'read_files', label: 'Read files', help: 'In its own worktree' },
  { id: 'write_files', label: 'Write files', help: 'In its own worktree' },
  { id: 'run_commands', label: 'Run any command', help: 'Sandboxed to its worktree' },
  { id: 'network', label: 'Use the network', help: 'In commands it runs' },
  { id: 'git_commit', label: 'Commit', help: 'To its own branch' },
  { id: 'read_default_branch', label: 'Read git history', help: "Includes every branch and the repo's git config" },
  { id: 'list_agents', label: 'See other agents', help: 'Who they are, and if they are busy' },
  { id: 'ask_agent', label: 'Message other agents', help: 'And wait for the reply' },
  { id: 'assign_task', label: 'Give other agents tasks', help: 'To do in the background' },
  { id: 'get_task_status', label: 'Check on tasks', help: 'That it gave other agents' },
];
export const MODE: Record<AccessMode, string> = { allow: 'Allow', ask: 'Ask me', deny: 'Never' };
export const STATUS: Record<InstanceStatus, string> = {
  idle: 'Idle', running: 'Working', 'waiting-for-approval': 'Needs you', paused: 'Paused',
};
export const RUN: Record<RunStatus, string> = { running: 'Working', succeeded: 'Done', failed: 'Failed', cancelled: 'Stopped' };
export const CALL: Record<CallStatus, string> = { waiting: 'Waiting', queued: 'Queued until free', running: 'Working', done: 'Answered', failed: 'Failed' };

export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
/** Paths in the agent's own worktree read better without it. Paths elsewhere stay whole. */
export const shorten = (text: string, agent?: AgentInstance) => (agent ? text.replaceAll(agent.worktreePath + '/', '') : text);
