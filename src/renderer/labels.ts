import type { AccessMode, Capability, InstanceStatus, RunStatus } from '../shared/types';

/** Capabilities that do something today. The rest appear as their milestones land. */
export const AVAILABLE: { id: Capability; label: string; help: string }[] = [
  { id: 'read_files', label: 'Read files', help: 'In its own worktree' },
  { id: 'write_files', label: 'Write files', help: 'In its own worktree' },
  { id: 'run_commands', label: 'Run any command', help: 'Sandboxed to its worktree' },
  { id: 'network', label: 'Use the network', help: 'In commands it runs' },
  { id: 'git_commit', label: 'Commit', help: 'To its own branch' },
  { id: 'read_default_branch', label: 'Read git history', help: "Includes every branch and the repo's git config" },
];
export const MODE: Record<AccessMode, string> = { allow: 'Allow', ask: 'Ask me', deny: 'Never' };
export const STATUS: Record<InstanceStatus, string> = {
  idle: 'Idle', running: 'Working', 'waiting-for-approval': 'Needs you', paused: 'Paused',
};
export const RUN: Record<RunStatus, string> = { running: 'Working', succeeded: 'Done', failed: 'Failed', cancelled: 'Stopped' };
