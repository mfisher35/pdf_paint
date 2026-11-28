import type { EditState } from './types';
import type { PDFDocumentProxy } from './render';

/** A box in page points, relative to the top-left of the page like annotations. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One occurrence of the search text: the page it's on and the boxes to highlight (one per line it spans). */
export interface SearchHit {
  page: string;
  rects: Rect[];
}

/** A source page's text as one string, with where each piece of it sits on the page. */
interface PageText {
  text: string;
  items: { start: number; end: number; at: (from: number, to: number) => Rect }[];
}

let measureCtx: CanvasRenderingContext2D | null = null;

/** Where each character boundary of `str` falls, as a fraction of its width, in the given CSS font family. */
function charStops(str: string, family: string) {
  measureCtx ??= document.createElement('canvas').getContext('2d')!;
  measureCtx.font = `100px ${family}`;
  const total = measureCtx.measureText(str).width;
  // Fall back to even spacing if the font can't be measured.
  if (!total) return (i: number) => i / str.length;
  const memo = new Map<number, number>();
  return (i: number) => {
    let v = memo.get(i);
    if (v === undefined) memo.set(i, (v = measureCtx!.measureText(str.slice(0, i)).width / total));
    return v;
  };
}

const cache = new WeakMap<PDFDocumentProxy, Map<number, Promise<PageText>>>();

function pageText(pdf: PDFDocumentProxy, src: number): Promise<PageText> {
  let byPage = cache.get(pdf);
  if (!byPage) cache.set(pdf, (byPage = new Map()));
  let found = byPage.get(src);
  if (!found) {
    found = pdf.getPage(src + 1).then(async (p) => {
      const vp = p.getViewport({ scale: 1 });
      const content = await p.getTextContent();
      let text = '';
      const items: PageText['items'] = [];
      for (const it of content.items) {
        if (!('str' in it)) continue;
        if (it.str) {
          const [a, b, c, d, e, f] = it.transform as number[];
          const len = it.str.length;
          // Unit vectors along and across the text run, in PDF space, so rotated text and pages work too.
          const along = Math.hypot(a, b) || 1;
          const across = Math.hypot(c, d) || 1;
          const [ux, uy] = [a / along, b / along];
          const [vx, vy] = [c / across, d / across];
          const h = it.height || across;
          let stops: ((i: number) => number) | null = null;
          const family = content.styles[it.fontName]?.fontFamily ?? 'sans-serif';
          items.push({
            start: text.length,
            end: text.length + len,
            at: (from, to) => {
              // The PDF only gives the run's total width, so split it the way a similar browser font would.
              stops ??= charStops(it.str, family);
              const s0 = it.width * stops(from);
              const s1 = it.width * stops(to);
              const pts = [[s0, -0.2 * h], [s1, -0.2 * h], [s0, 0.9 * h], [s1, 0.9 * h]].map(([s, t]) =>
                vp.convertToViewportPoint(e + ux * s + vx * t, f + uy * s + vy * t),
              );
              const xs = pts.map((q) => q[0]);
              const ys = pts.map((q) => q[1]);
              const x = Math.min(...xs);
              const y = Math.min(...ys);
              return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
            },
          });
          text += it.str;
        }
        if (it.hasEOL) text += ' ';
      }
      return { text, items };
    }).catch(() => ({ text: '', items: [] }));
    byPage.set(src, found);
  }
  return found;
}

/** Lowercase (unless matching case) and turn odd spaces into plain ones, keeping every offset in place. */
const fold = (s: string, matchCase: boolean) =>
  s.replace(/[^]/g, (ch) => {
    if (/\s/.test(ch)) return ' ';
    if (matchCase) return ch;
    const l = ch.toLowerCase();
    return l.length === 1 ? l : ch;
  });

function indexesOf(hay: string, needle: string) {
  const out: number[] = [];
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) out.push(i);
  return out;
}

/** Every occurrence of `query` in the document, in page order: the PDF's own text, then text boxes added on top. */
export async function findAll(pdf: PDFDocumentProxy, edits: EditState, query: string, matchCase: boolean): Promise<SearchHit[]> {
  const needle = fold(query, matchCase);
  if (!needle.trim()) return [];
  const texts = await Promise.all(edits.pages.map((p) => (p.src === null ? null : pageText(pdf, p.src))));
  const hits: SearchHit[] = [];
  edits.pages.forEach((p, i) => {
    const pt = texts[i];
    if (pt) {
      for (const s of indexesOf(fold(pt.text, matchCase), needle)) {
        const e = s + needle.length;
        const rects = pt.items
          .filter((it) => it.start < e && it.end > s)
          .map((it) => it.at(Math.max(s, it.start) - it.start, Math.min(e, it.end) - it.start));
        if (rects.length) hits.push({ page: p.id, rects });
      }
    }
    for (const a of edits.annotations) {
      if (a.page !== p.id || a.type !== 'text') continue;
      const n = indexesOf(fold(a.text, matchCase), needle).length;
      for (let k = 0; k < n; k++) hits.push({ page: p.id, rects: [{ x: a.x, y: a.y, w: a.w, h: a.h }] });
    }
  });
  return hits;
}
