/** What each project page showed when the user left it. Kept in memory only, so nothing is restored after a restart. */
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';

const memory = new Map<string, unknown>();

/**
 * useState that starts from what this key last held. `jump`, when given, wins over that.
 * The key must not change while the component is mounted: give the component a React key that changes with it.
 */
export function useRemembered<T>(key: string, initial: T, jump?: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => jump ?? (memory.has(key) ? (memory.get(key) as T) : initial));
  useEffect(() => { memory.set(key, value); }, [key, value]);
  return [value, setValue];
}
