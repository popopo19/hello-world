// WCAG contrast ratios for the colour pairs in src/renderer/style.css (both themes). Run: node scripts/contrast.mjs
import fs from 'node:fs';

const css = fs.readFileSync(new URL('../src/renderer/style.css', import.meta.url), 'utf8');
const tokens = { light: {}, dark: {} };
for (const m of css.matchAll(/--([\w-]+):\s*(?:light-dark\(\s*(#[0-9a-f]{6})\s*,\s*(#[0-9a-f]{6})\s*\)|(#[0-9a-f]{6}))\s*;/gi)) {
  tokens.light[m[1]] = m[2] ?? m[4]; tokens.dark[m[1]] = m[3] ?? m[4];
}
const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
// [foreground, background, what, minimum]
const pairs = [
  ['ink', 'panel', 'main text on pane', 4.5], ['ink', 'bg', 'main text on sidebar', 4.5], ['ink', 'surface', 'text in inputs and cards', 4.5],
  ['ink', 'pick', 'text on selected row', 4.5], ['soft', 'panel', 'muted text on pane', 4.5], ['soft', 'bg', 'muted text on sidebar', 4.5],
  ['soft', 'surface', 'muted text on cards', 4.5], ['on-primary', 'primary', 'primary button text', 4.5], ['on-primary', 'primary-hover', 'primary button text (hover)', 4.5],
  ['accent', 'panel', 'accent text/links on pane', 4.5], ['accent', 'bg', 'accent text on sidebar', 4.5], ['accent', 'surface', 'accent text on cards', 4.5], ['soft', 'pick', 'muted text on selected row', 4.5], ['soft', 'hover', 'muted text on hover', 4.5], ['wait', 'bg', 'waiting text on sidebar', 4.5],
  ['bad', 'panel', 'danger text on pane', 4.5], ['bad', 'surface', 'danger button text', 4.5], ['bad', 'bad-bg', 'danger text on danger tint', 4.5],
  ['wait', 'wait-bg', 'waiting text on approval card', 4.5], ['wait', 'surface', 'waiting text on dashboard cards', 4.5], ['soft', 'hover', 'muted text on dashboard row hover', 4.5], ['wait', 'hover', 'waiting text on dashboard row hover', 4.5], ['ink', 'wait-bg', 'text in approval card', 4.5], ['wait', 'panel', 'waiting status text on pane', 4.5],
  ['panel', 'wait', 'count badge text', 4.5], ['accent', 'pick', 'accent on selected row', 4.5], ['bad', 'bg', 'danger text on sidebar', 4.5], ['bad', 'hover', 'danger text on hover', 4.5],
  ['accent', 'panel', 'focus ring / status dot (non-text, 3:1)', 3], ['soft', 'panel', 'graph arrowhead (non-text, 3:1)', 3], ['on-yolo', 'yolo', 'YOLO bar text', 4.5], ['soft', 'panel', 'switch off outline and knob (non-text, 3:1)', 3], ['yolo-edge', 'panel', 'switch on outline (non-text, 3:1)', 3], ['on-yolo', 'yolo', 'switch on knob on track (non-text, 3:1)', 3], ['yolo', '#ffffff', 'YOLO "Turn off" button text', 4.5],
  ['accent', 'hover', 'accent text on hover', 4.5], ['accent', 'bad-bg', 'accent on danger tint (non-text, 3:1)', 3], ['wait-line', 'panel', 'waiting card border (non-text, 3:1)', 1.5],
  ['ok', 'panel', 'working text on pane', 4.5], ['ok', 'bg', 'working text on sidebar', 4.5], ['ok', 'surface', 'working text on cards', 4.5], ['ok', 'hover', 'working text on row hover', 4.5], ['ok', 'pick', 'working text on selected row', 4.5],
  ['ok', 'panel', 'working dot on pane (non-text, 3:1)', 3], ['ok', 'bg', 'working dot on sidebar (non-text, 3:1)', 3], ['ok', 'pick', 'working dot on selected row (non-text, 3:1)', 3],
];
let bad = 0;
console.log('pair'.padEnd(34), 'light'.padStart(7), 'dark'.padStart(7));
for (const [f, b, what, min] of pairs) {
  const cells = ['light', 'dark'].map((t) => ratio(f.startsWith('#') ? f : tokens[t][f], b.startsWith('#') ? b : tokens[t][b]));
  const flag = cells.some((r) => r < min) ? '  FAIL' : '';
  if (flag) bad++;
  console.log(what.padEnd(34), cells[0].toFixed(2).padStart(7), cells[1].toFixed(2).padStart(7), flag);
}
process.exit(bad ? 1 : 0);
