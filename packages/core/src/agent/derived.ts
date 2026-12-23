import type { DerivedReason } from '../cache/trace.ts';
import type { SemanticNode } from '../engine/surface.ts';
import { CLOCK_TIME, DAY_MONTH_DATE, ISO_DATE, MONTH_DAY_DATE } from '../internal/dates.ts';
import { isReadonlyArray } from '../internal/objects.ts';
import type { JsonValue } from '../types.ts';

export interface StepEvidence {
  readonly shown?: Iterable<string>;
  readonly pixels?: boolean;
  readonly inputPurpose?: SemanticNode['inputPurpose'] | undefined;
}

export function derivedReason(
  value: string,
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
  evidence: StepEvidence = {},
): DerivedReason | undefined {
  const needle = normalize(value);
  if (needle === '') return undefined;
  if (evidence.inputPurpose === 'one-time-code') {
    return [...needle].length > 1 && spellsOutWhole(needle, instruction, params) ? undefined : 'minted-token';
  }
  if (isLiteral(needle, instruction, params)) return undefined;
  if (evidence.pixels === true) return 'pixels';
  return (
    shownReason(needle, evidence.shown ?? []) ??
    (DATE_OR_TIME.test(value) ? 'date' : undefined)
  );
}

export function derivedJoinReason(
  joined: string,
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
  evidence: Pick<StepEvidence, 'shown'> = {},
): 'whole-node' | 'minted-token' | undefined {
  const needle = normalize(joined);
  if (needle === '' || isLiteral(needle, instruction, params)) return undefined;
  return shownReason(needle, evidence.shown ?? []);
}

function shownReason(needle: string, shown: Iterable<string>): 'whole-node' | 'minted-token' | undefined {
  const dataShaped = isDataShaped(needle);
  let mintedToken = false;
  for (const text of shown) {
    const normalized = normalize(text);
    if (normalized === needle) return 'whole-node';
    if (dataShaped && hasWord(normalized, needle)) mintedToken = true;
  }
  return mintedToken ? 'minted-token' : undefined;
}

export function isLiteral(value: string, instruction: string, params: Readonly<Record<string, JsonValue>> | undefined): boolean {
  const needle = normalize(value);
  return normalize(instruction).includes(needle) || paramStrings(params).some((text) => normalize(text).includes(needle));
}

function spellsOutWhole(needle: string, instruction: string, params: Readonly<Record<string, JsonValue>> | undefined): boolean {
  return hasWord(normalize(instruction), needle) || paramStrings(params).some((text) => normalize(text) === needle);
}

function isDataShaped(needle: string): boolean {
  return !/\s/u.test(needle) && /\p{N}/u.test(needle);
}

export function hasWord(text: string, needle: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at === -1) return false;
    const before = at === 0 ? ' ' : text[at - 1]!;
    const after = at + needle.length >= text.length ? ' ' : text[at + needle.length]!;
    if (!WORD_CHAR.test(before) && !WORD_CHAR.test(after)) return true;
    from = at + 1;
  }
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

const DATE_OR_TIME = new RegExp(
  [
    ISO_DATE.source,
    String.raw`\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b`,
    CLOCK_TIME.source,
    MONTH_DAY_DATE.source,
    DAY_MONTH_DATE.source,
  ].join('|'),
  'i',
);

function paramStrings(params: Readonly<Record<string, JsonValue>> | undefined): string[] {
  const out: string[] = [];
  const visit = (value: JsonValue): void => {
    if (typeof value === 'string') out.push(value);
    else if (typeof value === 'number' || typeof value === 'boolean') out.push(String(value));
    else if (isReadonlyArray(value)) for (const item of value) visit(item);
    else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) visit(item);
  };
  if (params !== undefined) visit(params);
  return out;
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}
