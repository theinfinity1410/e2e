import { uniqueBrand } from './internal/brands.ts';
import { TestError } from './internal/errors.ts';

/** A string param that differs on every run; the model sees `value`, the replay cache a slot. */
export interface Unique {
  readonly value: string;
  readonly [uniqueBrand]: true;
}

/**
 * Marks a fresh string for a field. Use a plain param for a choice or
 * a target so changing it changes the cache key.
 */
export function unique(value: string): Unique {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TestError('INVALID_ARGUMENT', 'unique() takes a non-empty string');
  }
  if (value.includes('{{param:')) {
    throw new TestError('INVALID_ARGUMENT', 'a unique() value cannot contain the placeholder text "{{param:"');
  }
  return Object.freeze({ value, [uniqueBrand]: true as const });
}

export function isUnique(value: unknown): value is Unique {
  return typeof value === 'object' && value !== null && (value as Record<PropertyKey, unknown>)[uniqueBrand] === true;
}
