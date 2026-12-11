import type { ReactNode } from 'react';

/** Small inline line icons (16px grid, drawn in the text colour). Decoration only: they are hidden from screen readers and have no text of their own. */
const PATHS = {
  home: <path d="M2.5 7.5L8 3l5.5 4.5M4 6.7V13h8V6.7M6.7 13V9.5h2.6V13" />,
  inbox: <path d="M2 9h3.5l1 2h3l1-2H14M2 9l1.6-5.2a1 1 0 0 1 .9-.8h7a1 1 0 0 1 .9.8L14 9v3.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" />,
  library: <path d="M3 2.5h3v11H3zM7 2.5h3v11H7zM12 3l2.5 10" />,
  usage: <path d="M3 13V8M8 13V3M13 13V6" />,
  settings: <><path d="M2 5h6.5M12.5 5H14M2 11h2M7.5 11H14" /><circle cx="10.5" cy="5" r="1.7" /><circle cx="5.5" cy="11" r="1.7" /></>,
  calls: <path d="M3 5.5h9L9.5 3M13 10.5H4L6.5 13" />,
  graph: <><circle cx="4" cy="4" r="1.6" /><circle cx="12" cy="4" r="1.6" /><circle cx="8" cy="12" r="1.6" /><path d="M5.6 4h4.8M4.8 5.4l2.4 5.2M11.2 5.4l-2.4 5.2" /></>,
  board: <path d="M2.5 3h11v8h-4L7 13.5V11H2.5zM5 6h6M5 8.5h4" />,
  doc: <path d="M4 2h5l3 3v9H4zM9 2v3h3M6 8h4M6 11h4" />,
  activity: <path d="M1.5 8h3l2-5 3 10 2-5h3" />,
  changes: <path d="M8 3.5v5M5.5 6h5M5.5 12h5" />,
  memory: <><ellipse cx="8" cy="4" rx="5" ry="2" /><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2" /></>,
  permissions: <path d="M8 1.8l5 2v4c0 3-2.2 5-5 6-2.8-1-5-3-5-6v-4z" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }) {
  return <svg className="ico" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{PATHS[name]}</svg>;
}
