import type { Settings } from '../shared/types';

/** "system" removes the override, so the computer's light/dark setting decides. */
export function applyTheme(theme: Settings['theme']): void {
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}
