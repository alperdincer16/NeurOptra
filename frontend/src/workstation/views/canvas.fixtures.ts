/** Drawing without a browser, for tests. */

/** A drawing context that records the texts and the paths that are stroked. */
export function recordingContext() {
  const texts: string[] = [];
  const stroked: unknown[] = [];
  const ctx = new Proxy({}, {
    get: (_target, key) => (key === 'fillText' ? (text: string) => texts.push(text) : key === 'stroke' ? (path?: unknown) => stroked.push(path) : key === 'measureText' ? (text: string) => ({ width: text.length * 6 }) : () => undefined),
    set: () => true,
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, texts, stroked };
}
