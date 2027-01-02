import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { Slider } from './slider';

// The elements are kept as they are made, to do with them what Radix does when a key is pressed or the pointer is moved.
const stand = vi.hoisted(() => ({ made: [] as unknown[] }));
vi.mock('react/jsx-dev-runtime', async (original) => {
  const real = await original<{ jsxDEV: (...given: unknown[]) => unknown }>();
  return { ...real, jsxDEV: (...given: unknown[]) => {
    const element = real.jsxDEV(...given);
    stand.made.push(element);
    return element;
  } };
});

interface Root { onValueChange: (values: number[]) => void; onValueCommit: (values: number[]) => void; onLostPointerCapture: () => void }
const told: [string, number][] = [];
/** The slider as it is drawn with a value */
function draw(value: number): Root {
  stand.made.length = 0;
  renderToStaticMarkup(createElement(Slider, { label: 'Turned back by', value, min: 0, max: 180, onChange: (next) => told.push(['change', next]), onCommit: (next) => told.push(['commit', next]) }));
  return (stand.made as ReactElement<Partial<Root>>[]).find(({ props }) => props.onValueCommit)!.props as Root;
}
beforeEach(() => void (told.length = 0));

it('commits the value of every key press', () => {
  // Radix reports the value and commits it at once, before anything is drawn.
  const first = draw(30);
  first.onValueChange([31]);
  first.onValueCommit([31]);
  const second = draw(31);
  second.onValueChange([32]);
  second.onValueCommit([32]);
  expect(told).toEqual([['change', 31], ['commit', 31], ['change', 32], ['commit', 32]]);
});

it('commits where a drag ended, once, also when that is not drawn yet or is where it began', () => {
  const drawn = draw(30);
  // Two moves of the pointer between two pictures: Radix commits the value that is drawn.
  drawn.onValueChange([50]);
  drawn.onValueChange([54]);
  drawn.onValueCommit([50]);
  drawn.onLostPointerCapture();
  expect(told).toEqual([['change', 50], ['change', 54], ['commit', 54]]);
  // Back at the start, and where the browser takes the pointer away, Radix commits nothing.
  told.length = 0;
  drawn.onValueChange([60]);
  drawn.onValueChange([30]);
  drawn.onLostPointerCapture();
  expect(told).toEqual([['change', 60], ['change', 30], ['commit', 30]]);
  // A press that changed nothing has nothing to commit.
  told.length = 0;
  drawn.onLostPointerCapture();
  expect(told).toEqual([]);
});
