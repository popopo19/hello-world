const toPatterns = (names: string[]) => names.map((n) => new RegExp(`^${n.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`, 'is'));

/** Files whose names say they hold secrets. They are never put in a snapshot (so never restored either), and never read through a read-only grant. */
export const SECRET_NAMES = [
  '.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', '.netrc', '.npmrc', '.pypirc', '.git-credentials',
];

/**
 * More names that are hidden only inside read-only grants (not from snapshots: a file called credentials.ts in a worktree must still be
 * restorable). Broader on purpose: a false alarm hides a file from the agent, a miss leaks one.
 */
export const GRANT_SECRET_NAMES = [
  '*.kdbx', '*.gpg', '*.ovpn', 'credentials*', '*.tfstate', '*.tfstate.*', '.vault-token', '.gitconfig', '.terraform.d',
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.password-store',
];

const SECRET_PATTERNS = toPatterns(SECRET_NAMES);
const GRANT_PATTERNS = toPatterns(GRANT_SECRET_NAMES);

/** Does this one file or folder name look like it holds a secret? (A name, not a path.) */
export const isSecretName = (name: string): boolean => SECRET_PATTERNS.some((re) => re.test(name));

/** The same, for what a read-only grant may expose: also the broader names. */
export const isGrantSecretName = (name: string): boolean => isSecretName(name) || GRANT_PATTERNS.some((re) => re.test(name));
