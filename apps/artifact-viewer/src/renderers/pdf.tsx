import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { use, useEffect, useRef, useState } from 'react';

import { makeAnchor } from '../anchors';
import type { AttachmentFile } from '../outline-api';
import type { RendererProps } from '../renderer-props';
import { SpotLayer } from './spot-layer';
import { useSize } from './use-size';

GlobalWorkerOptions.workerSrc = workerUrl;
const support = (folder: string) =>
  new URL(`./pdfjs/${folder}/`, document.baseURI).href;

const opened = new WeakMap<AttachmentFile, Promise<PDFDocumentProxy>>();
function openPdf(file: AttachmentFile): Promise<PDFDocumentProxy> {
  let pdf = opened.get(file);
  if (!pdf) {
    pdf = file.bytes().then(
      (data) =>
        getDocument({
          data,
          cMapUrl: support('cmaps'),
          cMapPacked: true,
          standardFontDataUrl: support('standard_fonts'),
          wasmUrl: support('wasm'),
          iccUrl: support('iccs'),
        }).promise,
    );
    opened.set(file, pdf);
  }
  return pdf;
}

const ZOOMS = [1, 1.5, 2, 3, 4];
const GUTTER = 16;

export default function PdfRenderer({
  file,
  mark,
  pinning,
  onPin,
}: RendererProps) {
  const pdf = use(openPdf(file));
  const [pageNumber, setPageNumber] = useState(1);
  // The page on the canvas, which trails the chosen one while it is drawn.
  const [painted, setPainted] = useState<number | null>(null);
  const [zoom, setZoom] = useState(0);
  const [size, stage] = useSize<HTMLDivElement>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failure, setFailure] = useState<Error | null>(null);
  if (failure) throw failure;

  const details =
    mark?.anchor.kind === 'viewport' ? mark.anchor.details : undefined;
  const markPage = typeof details?.page === 'number' ? details.page : 1;
  const [revealed, setRevealed] = useState<typeof mark>(null);
  if (mark !== revealed) {
    setRevealed(mark);
    if (mark?.reveal && markPage >= 1 && markPage <= pdf.numPages) {
      setPageNumber(markPage);
    }
  }

  // Each page fits the width at first, so a phone never starts scrolled.
  const width = size ? Math.max(1, size.width - 2 * GUTTER) * ZOOMS[zoom] : 0;
  useEffect(() => {
    const element = canvas.current;
    if (!width || !element) return;
    let cancelled = false;
    let stop: (() => void) | undefined;
    const draw = async () => {
      const page = await pdf.getPage(pageNumber);
      if (cancelled) return;
      const scale = width / page.getViewport({ scale: 1 }).width;
      const viewport = page.getViewport({
        scale: scale * Math.min(devicePixelRatio || 1, 2),
      });
      // Draw off-screen first: the old page stays until the new one is ready.
      const sheet = document.createElement('canvas');
      sheet.width = Math.floor(viewport.width);
      sheet.height = Math.floor(viewport.height);
      const task = page.render({ canvas: sheet, viewport });
      stop = () => task.cancel();
      await task.promise;
      if (cancelled) return;
      element.width = sheet.width;
      element.height = sheet.height;
      element.style.width = `${width}px`;
      element.getContext('2d')?.drawImage(sheet, 0, 0);
      setPainted(pageNumber);
    };
    draw().catch((cause: unknown) => {
      if (!cancelled) {
        setFailure(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [pdf, pageNumber, width]);

  const spot =
    markPage === painted &&
    typeof details?.x === 'number' &&
    typeof details.y === 'number'
      ? { x: details.x, y: details.y }
      : null;

  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="toolbar">
        <button
          type="button"
          className="button"
          disabled={pageNumber <= 1}
          onClick={() => setPageNumber(pageNumber - 1)}
        >
          Previous
        </button>
        <span
          className="tabular-nums"
          role="status"
          aria-label={`Page ${pageNumber} of ${pdf.numPages}`}
        >
          {pageNumber} of {pdf.numPages}
        </span>
        <button
          type="button"
          className="button"
          disabled={pageNumber >= pdf.numPages}
          onClick={() => setPageNumber(pageNumber + 1)}
        >
          Next
        </button>
        <span className="flex-1" />
        <button
          type="button"
          className="button"
          aria-label="Zoom out"
          disabled={zoom === 0}
          onClick={() => setZoom(zoom - 1)}
        >
          −
        </button>
        <button
          type="button"
          className="button"
          aria-label="Zoom in"
          disabled={zoom === ZOOMS.length - 1}
          onClick={() => setZoom(zoom + 1)}
        >
          +
        </button>
      </div>
      <div ref={stage} className="min-h-0 flex-1 overflow-auto p-4">
        <div className="relative mx-auto w-fit">
          <canvas
            ref={canvas}
            role="img"
            data-page={painted ?? undefined}
            aria-label={`${file.name}, page ${painted ?? pageNumber}`}
            className="block bg-white"
          />
          <SpotLayer
            pinning={pinning && painted === pageNumber}
            spot={spot}
            mark={mark}
            onSpot={(at) => {
              const x = Number(at.x.toFixed(4));
              const y = Number(at.y.toFixed(4));
              onPin(
                makeAnchor(
                  'viewport',
                  `page ${pageNumber} (${(100 * x).toFixed(1)}%, ${(100 * y).toFixed(1)}%)`,
                  { x, y, page: pageNumber },
                ),
              );
            }}
          />
        </div>
      </div>
    </div>
  );
}
