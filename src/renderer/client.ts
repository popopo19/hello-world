import type { Api, AppEvent } from '../shared/api';

type Client = { [K in keyof Api]: (...args: Parameters<Api[K]>) => Promise<ReturnType<Api[K]>> };

export const api = new Proxy({} as Client, {
  get: (_t, method: string) => async (...args: unknown[]) => {
    const r = await window.friendship.invoke(method, args);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  },
});
export const onEvent = (fn: (e: AppEvent) => void) => window.friendship.onEvent(fn);
