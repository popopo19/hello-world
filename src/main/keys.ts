import type { Store } from '../core/store';

/** Encryption by the operating system. */
export interface Cipher {
  /** Why it cannot be used, or null. */
  problem(): string | null;
  encrypt(text: string): Buffer;
  decrypt(data: Buffer): string;
}

/** API keys, stored only in encrypted form. */
export class ApiKeys {
  constructor(private store: Store, private cipher: Cipher) {}

  problem(): string | null { return this.cipher.problem(); }
  private saved(): Record<string, string> { return (this.store.getSetting('apiKeys') as Record<string, string> | undefined) ?? {}; }
  providers(): string[] { return Object.keys(this.saved()); }

  get(provider: string): string | undefined {
    const saved = this.saved();
    if (!Object.hasOwn(saved, provider)) return undefined;
    try {
      return this.cipher.decrypt(Buffer.from(saved[provider]!, 'base64'));
    } catch {
      throw new Error(`Could not unlock the saved ${provider} API key. Unlock your system's password manager, or enter the key again in Settings.`);
    }
  }

  set(provider: string, key: string | null): void {
    const { [provider]: _, ...rest } = this.saved();
    if (key !== null) {
      const problem = this.problem();
      if (problem) throw new Error(problem);
      rest[provider] = this.cipher.encrypt(key).toString('base64');
    }
    this.store.setSetting('apiKeys', rest);
  }
}
