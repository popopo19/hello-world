import { z } from 'zod';
import { CAPABILITIES, REACHES, type AccessMode, type Capability, type PermissionSet, type Reach, type TemplateConfig } from '../../shared/types';
export { reachOf } from '../../shared/types';
export type { Reach } from '../../shared/types';
import { commandAllowed } from './commands';

// strict + a closed capability list: a typo in a grant is an error, never a silent no-op.
// Capabilities that once existed (the message board, removed 2026-12-12). Old stored sets may still name them: they are dropped
// on parsing, so they grant nothing and never turn into another permission.
const REMOVED_CAPABILITIES = ['post_update', 'read_board'];
const dropRemoved = (v: unknown): unknown => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !REMOVED_CAPABILITIES.includes(k)));
};
const permissionSchema = z.strictObject({
  modes: z.preprocess(dropRemoved, z.partialRecord(z.enum(CAPABILITIES), z.enum(['allow', 'ask', 'deny']))) as z.ZodType<PermissionSet['modes']>,
  commands: z.array(z.string().trim().min(1)),
  reach: z.enum(REACHES as [Reach, ...Reach[]]).optional(),
});
const templateSchema = z.strictObject({
  name: z.string().trim().min(1),
  description: z.string(),
  systemPrompt: z.string(),
  runtime: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  permissions: permissionSchema,
  budget: z.strictObject({ perTaskUsd: z.number().positive().optional(), perProjectUsd: z.number().positive().optional() }),
  expectedDurationMs: z.number().positive(),
});

export const parsePermissions = (v: unknown): PermissionSet => permissionSchema.parse(v);
export const parseTemplate = (v: unknown): TemplateConfig => templateSchema.parse(v);

/** Instance modes win over template modes; instance commands add to template commands. */
export function effectivePermissions(template: PermissionSet, overrides: PermissionSet): PermissionSet {
  const reach = overrides.reach ?? template.reach;
  return {
    modes: { ...template.modes, ...overrides.modes },
    commands: [...template.commands, ...overrides.commands],
    ...(reach ? { reach } : {}),
  };
}

export function access(p: PermissionSet, capability: Capability): AccessMode {
  // Object.hasOwn: an unexpected name must not resolve through the prototype.
  return (Object.hasOwn(p.modes, capability) ? p.modes[capability] : undefined) ?? 'ask';
}

export function commandAccess(p: PermissionSet, command: string): AccessMode {
  const mode = access(p, 'run_commands');
  if (mode !== 'ask') return mode;
  return commandAllowed(p.commands, command) ? 'allow' : 'ask';
}
