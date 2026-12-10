import { z } from 'zod';
import { CAPABILITIES, type Capability, type PermissionSet, type TemplateConfig } from '../../shared/types';
import { commandMatches } from './commands';

// strict + a closed capability list: a typo in a grant is an error, never a silent no-op.
const permissionSchema = z.strictObject({
  modes: z.partialRecord(z.enum(CAPABILITIES), z.enum(['allow', 'deny'])),
  commands: z.array(z.string().trim().min(1)),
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
  return {
    modes: { ...template.modes, ...overrides.modes },
    commands: [...template.commands, ...overrides.commands],
  };
}

export type Access = 'allow' | 'ask' | 'deny';

export function access(p: PermissionSet, capability: Capability): Access {
  // Object.hasOwn: an unexpected name must not resolve through the prototype.
  return (Object.hasOwn(p.modes, capability) ? p.modes[capability] : undefined) ?? 'ask';
}

export function commandAccess(p: PermissionSet, command: string): Access {
  const mode = access(p, 'run_commands');
  if (mode !== 'ask') return mode;
  return p.commands.some((entry) => commandMatches(entry, command)) ? 'allow' : 'ask';
}
