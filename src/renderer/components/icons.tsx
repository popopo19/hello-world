import type { ReactNode } from 'react';

/** Small inline line icons (16px grid, drawn in the text colour). Decoration only: they are hidden from screen readers and have no text of their own. */
const PATHS = {
  home: <path d="M2.5 7.5L8 3l5.5 4.5M4 6.7V13h8V6.7M6.7 13V9.5h2.6V13" />,
  inbox: <path d="M2 9h3.5l1 2h3l1-2H14M2 9l1.6-5.2a1 1 0 0 1 .9-.8h7a1 1 0 0 1 .9.8L14 9v3.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" />,
  library: <path d="M3 2.5h3v11H3zM7 2.5h3v11H7zM12 3l2.5 10" />,
  usage: <path d="M3 13V8M8 13V3M13 13V6" />,
  settings: <><path d="M2 5h6.5M12.5 5H14M2 11h2M7.5 11H14" /><circle cx="10.5" cy="5" r="1.7" /><circle cx="5.5" cy="11" r="1.7" /></>,
  calls: <path d="M3 5.5h9L9.5 3M13 10.5H4L6.5 13" />,
  doc: <path d="M4 2h5l3 3v9H4zM9 2v3h3M6 8h4M6 11h4" />,
  todo: <path d="M2.5 4l1.2 1.2L5.8 3M2.5 9l1.2 1.2L5.8 8M8 4.5h5.5M8 9.5h5.5M2.5 13.5h.01M8 13.5h5.5" />,
  teams: <path d="M6 2.5h4v3H6zM1.8 10.5h4v3h-4zM10.2 10.5h4v3h-4zM8 5.5V8M3.8 10.5V8h8.4v2.5" />,
  terminal: <path d="M2 3h12v10H2zM4.5 6l2 2-2 2M8.5 10.5h3" />,
  files: <path d="M2 4.5V13h12V6H8L6.5 4.5z" />,
  activity:<path d="M1.5 8h3l2-5 3 10 2-5h3" />,
  changes: <path d="M8 3.5v5M5.5 6h5M5.5 12h5" />,
  memory: <><ellipse cx="8" cy="4" rx="5" ry="2" /><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2" /></>,
  permissions: <path d="M8 1.8l5 2v4c0 3-2.2 5-5 6-2.8-1-5-3-5-6v-4z" />,
  identity: <path d="M2.5 3.5h11v9h-11zM4.8 10.5c.3-1.6 3.1-1.6 3.4 0M6.5 5.8h.01M9.5 6h2M9.5 8.5h2" />,
  external: <path d="M9 2.5h4.5V7M13.5 2.5L7.5 8.5M12 9.5V13a.5.5 0 0 1-.5.5h-8A.5.5 0 0 1 3 13V5a.5.5 0 0 1 .5-.5H6.5" />,
  rename: <path d="M10.5 3l2.5 2.5L6 12.5l-3.2.7.7-3.2zM9 4.5L11.5 7" />,
  trash: <path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.6 8.5h6.8l.6-8.5M6.8 7v4M9.2 7v4" />,
  branch: <path d="M4.5 2.5v11M4.5 10c0-3 7-1 7-5.5M11.5 4.5h.01M4.5 2.5h.01M4.5 13.5h.01" />,
  lock: <path d="M4 7.5h8v6H4zM5.8 7.5V5.5a2.2 2.2 0 0 1 4.4 0v2" />,
  chevronDown: <path d="M4 6.5l4 4 4-4" />,
  chevronUp: <path d="M4 9.5l4-4 4 4" />,
  panel: <path d="M2.5 3h11v10h-11zM6.5 3v10" />,
  plus: <path d="M8 3v10M3 8h10" />,
  copy: <path d="M5.5 5.5h7v8h-7zM3.5 10.5v-8h7" />,
  check: <path d="M3 8.5l3.2 3L13 4.5" />,
  web: <><circle cx="8" cy="8" r="5.5" /><path d="M2.5 8h11M8 2.5c-2 2-2 9 0 11M8 2.5c2 2 2 9 0 11" /></>,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }) {
  return <svg className="ico" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{PATHS[name]}</svg>;
}
