/** Files whose names say they hold secrets. They are never put in a snapshot (so never restored either), and never read through a read-only grant. */
export const SECRET_NAMES = [
  '.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', '.netrc', '.npmrc', '.pypirc', '.git-credentials',
];

const SECRET_PATTERNS = SECRET_NAMES.map((n) => new RegExp(`^${n.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`, 'i'));

/** Does this one file or folder name look like it holds a secret? (A name, not a path.) */
export const isSecretName = (name: string): boolean => SECRET_PATTERNS.some((re) => re.test(name));
