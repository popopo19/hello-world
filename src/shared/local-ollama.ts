export const LOCAL_OLLAMA = 'ollama';

type Servers = { id: string; baseUrl: string }[];

/** True when the provider is the local Ollama server: the built-in `ollama` id, or a custom server on a loopback address. */
export function isLocalOllama(provider: string, servers: Servers = []): boolean {
  if (provider === LOCAL_OLLAMA) return true;
  const s = servers.find((x) => x.id === provider);
  if (!s) return false;
  try {
    const u = new URL(s.baseUrl.includes('://') ? s.baseUrl : 'http://' + s.baseUrl);
    const h = u.hostname.replace(/^\[|\]$/g, '');
    return (h === 'localhost' || h === '127.0.0.1' || h === '::1') && (u.port || '11434') === '11434';
  } catch { return false; }
}
