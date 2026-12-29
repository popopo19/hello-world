import { describe, expect, it } from 'vitest';
import { shownFileName } from '../src/renderer/components/markdown';

describe('shownFileName', () => {
  it('shows a right-to-left override as U+FFFD', () => {
    expect(shownFileName('report\u202Egnp.exe')).toBe('report\uFFFDgnp.exe');
  });
});
