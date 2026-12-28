import { beforeAll, describe, expect, it } from 'vitest';
import { subtractTools } from './cut';
import { CarveSessions } from './carve';
import { loadManifold } from './manifold';
import { box, icosphere } from './testing/shapes';

/** The memory of the solid modeling kernel, caught while it is loaded */
let memory: WebAssembly.Memory;

beforeAll(async () => {
  const instantiate = WebAssembly.instantiate;
  const watched = async (...args: Parameters<typeof instantiate>): Promise<unknown> => {
    const result = (await instantiate(...args)) as unknown as { instance?: WebAssembly.Instance };
    const { exports } = result.instance ?? (result as unknown as WebAssembly.Instance);
    for (const value of Object.values(exports)) if (value instanceof WebAssembly.Memory) memory = value;
    return result;
  };
  WebAssembly.instantiate = watched as typeof instantiate;
  await loadManifold();
  WebAssembly.instantiate = instantiate;
});

describe('memory of the solid modeling kernel', () => {
  it('does not grow over thousands of drill steps', async () => {
    const sessions = new CarveSessions();
    // around on a skull-like plate, in short sessions, since every step takes longer the more is drilled away
    const drill = async (steps: number): Promise<void> => {
      const id = await sessions.begin(box([30, 30, 6], 2));
      for (let i = 0; i < steps; i++) {
        const [x, y] = [10 * Math.cos(i / 3), 10 * Math.sin(i / 3)];
        await sessions.carve(id, [{ kind: 'capsule', a: [x, y, 3.6], b: [x, y, 3.2], radius: 1 }]);
      }
      sessions.end(id);
    };
    await drill(20);
    await drill(20);
    const settled = memory.buffer.byteLength;
    for (let round = 0; round < 100; round++) await drill(20);
    expect(memory.buffer.byteLength).toBeLessThanOrEqual(settled + 2 * 65536);
  });
  it('does not grow when operations fail', async () => {
    const ball = icosphere(10, 12);
    const attempt = (): Promise<unknown> => subtractTools(ball, [{ kind: 'capsule', a: [50, 0, 0], b: [50, 0, 0], radius: 1 }]).catch((error: Error) => error);
    for (let i = 0; i < 40; i++) await attempt();
    const settled = memory.buffer.byteLength;
    for (let i = 0; i < 200; i++) await attempt();
    expect(memory.buffer.byteLength).toBe(settled);
  });
});
