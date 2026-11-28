import type { PDFDocumentProxy } from './render';

/** A link annotation on a source page. Geometry is in page points, like annotations. */
export interface PageLink {
  x: number;
  y: number;
  w: number;
  h: number;
  /** External URL (already checked by pdf.js to be http(s), ftp or mailto). */
  url?: string;
  /** Internal destination: a named destination or an explicit [pageRef, {name}, ...args] array. */
  dest?: string | unknown[];
  /** Named action, e.g. NextPage, PrevPage, FirstPage, LastPage. */
  action?: string;
}

const cache = new WeakMap<PDFDocumentProxy, Map<number, Promise<PageLink[]>>>();

/** The links on page `src` (0-based) of the original PDF. */
export function pageLinks(pdf: PDFDocumentProxy, src: number): Promise<PageLink[]> {
  let byPage = cache.get(pdf);
  if (!byPage) cache.set(pdf, (byPage = new Map()));
  let links = byPage.get(src);
  if (!links) {
    links = pdf.getPage(src + 1).then(async (p) => {
      const vp = p.getViewport({ scale: 1 });
      const anns = await p.getAnnotations({ intent: 'display' });
      return anns
        .filter((a) => a.subtype === 'Link' && (a.url || a.dest || a.action))
        .map((a) => {
          const [x1, y1] = vp.convertToViewportPoint(a.rect[0], a.rect[1]);
          const [x2, y2] = vp.convertToViewportPoint(a.rect[2], a.rect[3]);
          return {
            x: Math.min(x1, x2),
            y: Math.min(y1, y2),
            w: Math.abs(x2 - x1),
            h: Math.abs(y2 - y1),
            url: a.url || undefined,
            dest: a.dest || undefined,
            action: a.action || undefined,
          };
        });
    }).catch(() => []);
    byPage.set(src, links);
  }
  return links;
}

/** Topmost link at `pt` (page points), if any. */
export const linkAt = (links: PageLink[], pt: { x: number; y: number }) =>
  [...links].reverse().find((l) => pt.x >= l.x && pt.x <= l.x + l.w && pt.y >= l.y && pt.y <= l.y + l.h);

/** Where an internal link points: the source page index and, if the destination gives one, the y in page points. */
export async function resolveDest(pdf: PDFDocumentProxy, dest: string | unknown[]): Promise<{ src: number; y: number | null } | null> {
  const explicit = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
  if (!Array.isArray(explicit)) return null;
  const [ref, mode, ...args] = explicit as [unknown, { name?: string } | undefined, ...(number | null)[]];
  const src = typeof ref === 'number' ? ref : await pdf.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0]).catch(() => null);
  if (src === null || src < 0 || src >= pdf.numPages) return null;
  const top = mode?.name === 'XYZ' ? args[1] : mode?.name === 'FitH' || mode?.name === 'FitBH' ? args[0] : mode?.name === 'FitR' ? args[3] : null;
  if (typeof top !== 'number') return { src, y: null };
  const vp = (await pdf.getPage(src + 1)).getViewport({ scale: 1 });
  const [, y] = vp.convertToViewportPoint(0, top);
  return { src, y: Math.max(0, y) };
}
