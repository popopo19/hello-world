import type { OllamaInstallPlan, OllamaInstallState } from '../shared/types';

export interface OllamaInstallerDeps {
  dataDir: string;
  findBinary: (name: string) => string | null;
  fetch?: typeof fetch;
}

export interface OllamaInstaller {
  plan(): Promise<OllamaInstallPlan>;
  start(): Promise<void>;
  status(): OllamaInstallState;
  cancel(): void;
}

// Stub: the real installer follows.
export function createOllamaInstaller(_deps: OllamaInstallerDeps): OllamaInstaller {
  const state: OllamaInstallState = { phase: 'idle', receivedBytes: 0, totalBytes: 0 };
  return {
    async plan() { throw new Error('not implemented'); },
    async start() { throw new Error('not implemented'); },
    status: () => ({ ...state }),
    cancel() {},
  };
}
