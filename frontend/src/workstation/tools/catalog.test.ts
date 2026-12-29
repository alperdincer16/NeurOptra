import { describe, expect, it } from 'vitest';
import { SHORTCUTS } from '../shortcuts';
import { TOOLS } from './catalog';

describe('the keys of the tools', () => {
  it.each(['review', 'segment', 'edit', 'surgery'] as const)('mean one thing in the mode %s', (mode) => {
    const keys = TOOLS.filter((tool) => tool.modes.includes(mode)).flatMap((tool) => tool.shortcut ?? []);
    expect(new Set(keys).size).toBe(keys.length);
    const event = (key: string) => ({ key: key.toLowerCase(), code: `Key${key}`, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }) as KeyboardEvent;
    expect(keys.filter((key) => SHORTCUTS.some((shortcut) => shortcut.match(event(key))))).toEqual([]);
  });

  it('are there for the steps of a craniotomy', () => {
    for (const id of ['incision', 'muscle', 'craniotomy', 'drill', 'dura', 'corridor', 'resect', 'trajectory', 'electrode']) expect(TOOLS.find((tool) => tool.id === id)?.shortcut, id).toBeTruthy();
  });
});
