import { readFileSync } from 'node:fs';
import path from 'node:path';

import sharp from 'sharp';

/** One page with a word on it, and a correct cross-reference table. */
function pdf(pages: number): string {
  const kids = Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (let page = 1; page <= pages; page++) {
    const content = `BT /F1 48 Tf 72 640 Td (Sheet ${page}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${objects.length + 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  }
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const at = out.length;
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const start = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets
    .map((at) => `${String(at).padStart(10, '0')} 00000 n \n`)
    .join('');
  return `${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
}

/** A 20 × 20 × 20 cube. */
function cubeStl(): string {
  const corner = (index: number) =>
    [index & 1, (index >> 1) & 1, (index >> 2) & 1].map((bit) => bit * 20);
  const sides = [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ];
  const facet = (points: number[]) =>
    `facet normal 0 0 0\nouter loop\n${points
      .map((point) => `vertex ${corner(point).join(' ')}`)
      .join('\n')}\nendloop\nendfacet`;
  const facets = sides.flatMap(([a, b, c, d]) => [
    facet([a, b, c]),
    facet([a, c, d]),
  ]);
  return `solid cube\n${facets.join('\n')}\nendsolid cube`;
}

const png = sharp({
  create: { width: 800, height: 600, channels: 3, background: '#6c8fe0' },
})
  .png()
  .toBuffer();

const csv = [
  'part,file.name,material,quantity,note',
  ...Array.from(
    { length: 300 },
    (_, i) =>
      `P${i + 1},part-${i + 1}.stl,PETG,${i % 7},${i === 0 ? '<img src=x onerror=alert(1)>' : 'fits the 1U rack post'}`,
  ),
].join('\n');

export const FILES = {
  'plate.png': png,
  'manual.pdf': pdf(3),
  'parts.csv': csv,
  'report.json': JSON.stringify({
    run: { id: 4182, state: 'passed' },
    jobs: [
      { name: 'build', seconds: 73, steps: [{ name: 'install' }] },
      { name: 'test', seconds: 211, steps: [] },
    ],
  }),
  'change.diff': [
    '--- a/plate.scad',
    '+++ b/plate.scad',
    '@@ -1,3 +1,3 @@',
    ' width = 120;',
    '-gap = 4;',
    '+gap = 2;',
  ].join('\n'),
  'cube.stl': cubeStl(),
  // A 10 × 20 × 30 box exported by Open CASCADE.
  'box.step': readFileSync(path.join(__dirname, 'files/box.step'), 'utf8'),
  'page.html':
    '<!doctype html><h1>Weekly report</h1><p>Rendered by its own script: <b id=x></b></p><script>document.getElementById("x").textContent = "yes"</script>',
  'bundle.zip': 'PK',
} satisfies Record<string, Promise<Buffer> | string>;

export type FixtureName = keyof typeof FILES;
