/**
 * Structures and surfaces made here have a temporary id until they are stored. Work that started
 * before that still knows them by it, so from then on both ids lead to the same thing.
 */
/** Replaces an id, also one behind a word and a colon, as in the key of a figure: "removed:<id>". */
function remapText(text: string, map: ReadonlyMap<string, string>): string {
  const whole = map.get(text);
  if (whole !== undefined) return whole;
  const start = text.indexOf(':') + 1;
  const part = start ? map.get(text.slice(start)) : undefined;
  return part === undefined ? text : text.slice(0, start) + part;
}
/** Replaces ids wherever they occur. Ids are unique strings, so a value can only match on purpose. */
export function remapIds<T>(value: T, map: ReadonlyMap<string, string>): T {
  if (typeof value === 'string') return remapText(value, map) as T;
  if (ArrayBuffer.isView(value)) return value;
  if (Array.isArray(value)) {
    if (typeof value[0] === 'number') return value;
    let changed = false;
    const next = value.map((item) => {
      const mapped = remapIds(item, map);
      changed ||= mapped !== item;
      return mapped;
    });
    return changed ? (next as T) : value;
  }
  if (value && typeof value === 'object') {
    let next: Record<string, unknown> | null = null;
    for (const [key, item] of Object.entries(value)) {
      const mapped = remapIds(item, map);
      if (mapped !== item) (next ??= { ...(value as Record<string, unknown>) })[key] = mapped;
    }
    return (next ?? value) as T;
  }
  return value;
}

const finals = new Map<string, string>();
export const noteFinalIds = (map: ReadonlyMap<string, string>): void => map.forEach((to, from) => finals.set(from, to));
export const finalId = (id: string): string => finals.get(id) ?? id;
export const withFinalIds = <T>(value: T): T => (finals.size ? remapIds(value, finals) : value);
