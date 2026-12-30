import type { Page } from '@playwright/test';

interface Failure {
  text: string;
  ratio: number;
  required: number;
  fontSize: number;
  foreground: string;
  background: string;
  selector: string;
}

export async function contrastFailures(
  page: Page,
  selector = 'body',
): Promise<Failure[]> {
  return page.evaluate((selector) => {
    // Let Chromium convert every supported CSS colour space to sRGB,
    // including oklab() emitted by nested color-mix() expressions.
    const context = document.createElement('canvas').getContext('2d', {
      willReadFrequently: true,
    });
    if (!context)
      throw new Error('Canvas unavailable for contrast measurement');
    const pixels = new Map<string, number[]>();
    const rgba = (value: string): number[] => {
      const cached = pixels.get(value);
      if (cached) return cached;
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const converted = [...context.getImageData(0, 0, 1, 1).data];
      pixels.set(value, converted);
      return converted;
    };
    const parse = (value: string): number[] => rgba(value).slice(0, 3);
    const alphaOf = (value: string): number => rgba(value)[3] / 255;
    const over = (fg: number[], alpha: number, bg: number[]): number[] =>
      fg.map((channel, i) => Math.round(channel * alpha + bg[i] * (1 - alpha)));

    // Composite every translucent layer down to an opaque colour. A
    // blockquote tinted `rgba(96,112,138,0.07)` is 7% grey over what is under
    // it; treating any non-zero alpha as opaque compares text against solid
    // grey-6 and invents failures.
    const backgroundBehind = (element: Element): number[] => {
      const layers: Array<[number[], number]> = [];
      let node: Element | null = element;
      while (node && node !== document.documentElement) {
        const colour = getComputedStyle(node).backgroundColor;
        const alpha = colour ? alphaOf(colour) : 0;
        if (colour && alpha > 0) {
          if (alpha >= 0.999) {
            return layers.reduceRight(
              (bg, [fg, a]) => over(fg, a, bg),
              parse(colour),
            );
          }
          layers.push([parse(colour), alpha]);
        }
        node = node.parentElement;
      }
      return layers.reduceRight(
        (bg, [fg, a]) => over(fg, a, bg),
        parse(getComputedStyle(document.body).backgroundColor),
      );
    };

    const luminance = (rgb: number[]): number => {
      const [r, g, b] = rgb.map((channel) => {
        const c = channel / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratioOf = (a: number[], b: number[]): number => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };

    const failures = [];
    for (const element of document
      .querySelector(selector)
      ?.querySelectorAll('*') ?? []) {
      const text = [...element.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent?.trim() ?? '')
        .join(' ')
        .trim();
      if (text.length < 2) continue;

      const style = getComputedStyle(element);
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      if (Number.parseFloat(style.opacity) < 0.5) continue;
      const box = element.getBoundingClientRect();
      if (box.width < 4 || box.height < 4) continue;

      const fontSize = Number.parseFloat(style.fontSize);
      const weight = Number.parseInt(style.fontWeight, 10) || 400;
      // WCAG "large text": >= 24px, or >= 18.66px bold.
      const large = fontSize >= 24 || (fontSize >= 18.66 && weight >= 700);
      const required = large ? 3 : 4.5;
      const ratio = ratioOf(parse(style.color), backgroundBehind(element));

      if (ratio < required) {
        failures.push({
          text: text.slice(0, 40),
          ratio: Number(ratio.toFixed(2)),
          required,
          fontSize: Math.round(fontSize),
          foreground: style.color,
          background: `rgb(${backgroundBehind(element).join(', ')})`,
          selector: element.className.toString().slice(0, 40),
        });
      }
    }
    return failures;
  }, selector);
}
