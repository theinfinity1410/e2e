import { describe } from './support.ts';

/** User preferences a page reads through `@media` rules and `matchMedia`. */
export interface WebMedia {
  /** `prefers-color-scheme`: `'light'`, `'dark'`, or `'no-preference'`. */
  readonly colorScheme?: 'light' | 'dark' | 'no-preference';
  /** `prefers-reduced-motion`: `'reduce'` or `'no-preference'`. */
  readonly reducedMotion?: 'reduce' | 'no-preference';
}

const MEDIA_VALUES = {
  colorScheme: ['light', 'dark', 'no-preference'],
  reducedMotion: ['reduce', 'no-preference'],
} as const satisfies { readonly [Key in keyof WebMedia]-?: readonly NonNullable<WebMedia[Key]>[] };

export const MEDIA_KEYS = Object.keys(MEDIA_VALUES) as readonly (keyof WebMedia)[];

export function mediaProblem(where: (key: keyof WebMedia) => string, key: keyof WebMedia, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const allowed: readonly string[] = MEDIA_VALUES[key];
  if (typeof value === 'string' && allowed.includes(value)) return undefined;
  const names = allowed.map((name) => JSON.stringify(name));
  return `${where(key)} must be ${names.slice(0, -1).join(', ')}${names.length > 2 ? ',' : ''} or ${names.at(-1)}, got ${describe(value)}`;
}

export function mediaLabel(media: unknown): string {
  if (typeof media !== 'object' || media === null) return '';
  return MEDIA_KEYS.flatMap((key) => {
    const value: unknown = Reflect.get(media, key);
    return typeof value === 'string' && mediaProblem(String, key, value) === undefined ? [`${key}: ${value}`] : [];
  }).join(', ');
}
