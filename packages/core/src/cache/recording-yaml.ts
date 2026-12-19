/**
 * The on-disk form of one replay recording: a flat, reviewable YAML file.
 *
 * Only the prompt, steps, checks and their scope belong in the reviewable
 * part. Lookup and diagnostic keys live in the footer. Its last line is a
 * checksum of everything above it. A mismatch protects hand edits, comments and
 * whitespace included. The file still replays but is never replaced automatically.
 *
 * Parsing is fail-closed: aliases, custom tags, duplicate keys, more than
 * one document, or any parser warning make the file unreadable rather than
 * leniently interpreted. Validation of the entry itself stays with
 * `readTraceEntry`.
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Document, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { callDigest, contextFingerprint } from './identity.ts';
import { readRecordedModel } from './trace-fields.ts';
import { MAX_TRACE_DESCRIPTOR_CHARS, type ActionTrace, type TraceEntry } from './trace.ts';

/** File name suffix of a recording. */
export const RECORDING_SUFFIX = '.replay.yaml';

/** Hex characters of the key digest a file name carries; the full digest is inside the file. */
export const RECORDING_NAME_HASH_CHARS = 16;

const MAX_SLUG_CHARS = 60;

const HEADER = '# Edit checks and steps here. Delete this file to record again.';
const CHECKSUM_PREFIX = '# e2e-checksum: ';
const CHECKSUM_LINE = /\n# e2e-checksum: ([a-f0-9]{64})\n$/u;

const SECTION_STARTS = new Set(['prompt', 'startPath', 'verify', 'steps', 'metadata']);
const FIELDS = new Set(['format', 'test', 'target', 'actor', 'prompt', 'summary', 'startPath', 'endPath', 'truncated', 'steps', 'verify', 'metadata']);
const METADATA = new Set(['key', 'recordedAt', 'evidence', 'call', 'context', 'repeat', 'recordedBy']);

/** One parsed recording file, before `readTraceEntry` validates the entry. */
export interface ParsedRecording {
  /** The full key digest the file says it was recorded under. */
  readonly keyHash: unknown;
  /** The stored entry shape, for `readTraceEntry`. */
  readonly entry: unknown;
  /** True when the file is not byte-for-byte what e2e wrote. */
  readonly edited: boolean;
}

/** Write only the reviewable fields and compact metadata. Refuse a lossy YAML round trip. */
export function serializeRecording(keyHash: string, entry: TraceEntry, prompt?: string): string | undefined {
  const { recordedFor, recordedBy, keyedBy, assertionDigest, summary, actions, startPath, endPath, truncated, verify, executor: _executor, ...unknown } = entry.payload;
  if (Object.keys(unknown).length) return undefined;
  const assertion = assertionDigest !== undefined;
  if (assertion && (actions.length || truncated !== undefined)) return undefined;
  const document = {
    format: entry.schemaVersion,
    test: recordingTitle(recordedFor),
    target: recordedFor?.targetId,
    actor: recordedFor?.actor,
    prompt,
    summary: assertion ? undefined : summary,
    startPath,
    endPath,
    truncated,
    verify,
    steps: assertion ? undefined : actions,
    metadata: {
      key: keyHash,
      recordedAt: entry.createdAt,
      evidence: assertionDigest,
      call: assertion ? undefined : callDigest(recordedFor),
      repeat: assertion ? undefined : recordedFor?.callIndex || undefined,
      context: assertion ? undefined : contextFingerprint(keyedBy),
      recordedBy,
    },
  };
  // Drops undefined fields the way the JSON store did, so the round trip below compares like with like.
  const plain: unknown = JSON.parse(JSON.stringify(document));

  const yaml = new Document(plain, { aliasDuplicateObjects: false, version: '1.2' });
  if (!isMap(yaml.contents)) return undefined;
  for (const { key, value } of yaml.contents.items) {
    if (!isScalar(key) || !SECTION_STARTS.has(key.toString())) continue;
    key.spaceBefore = true;
    if (isSeq(value)) {
      for (const item of value.items.slice(1)) {
        if (isMap(item)) item.spaceBefore = true;
      }
    }
  }
  const body = `${HEADER}\n\n${yaml.toString({ lineWidth: 0, minContentWidth: 0 })}\n`;
  const text = `${body}${CHECKSUM_PREFIX}${checksum(body)}\n`;
  if (isEdited(text) || !isDeepStrictEqual(parseYaml(text), plain)) return undefined;
  return text;
}

/**
 * Parses one recording file, or returns undefined when it is not a single
 * plain YAML mapping. Line endings are normalized first, so a checkout that
 * converts them does not count as an edit.
 */
export function parseRecording(source: string): ParsedRecording | undefined {
  const text = normalizeLineEndings(source);
  const data = parseYaml(text);
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  return readDocument(data as Record<string, unknown>, isEdited(text));
}

/** The prompt is display-only. A recording cannot change the instruction the agent receives. */
function readDocument(data: Record<string, unknown>, edited: boolean): ParsedRecording | undefined {
  if (Object.keys(data).some((field) => !FIELDS.has(field))) return undefined;
  const { format, test, target, actor, prompt, summary, steps, metadata, ...checks } = data;
  if (prompt !== undefined && typeof prompt !== 'string') return undefined;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  if (Object.keys(metadata).some((field) => !METADATA.has(field))) return undefined;
  const { key, recordedAt, evidence, call, repeat, context, recordedBy } = metadata as Record<string, unknown>;
  const assertion = evidence !== undefined;
  const actionFields = [steps, summary, call, context, repeat];
  if (assertion && actionFields.some((value) => value !== undefined)) return undefined;
  const model = readRecordedModel(recordedBy, MAX_TRACE_DESCRIPTOR_CHARS);
  const source = [test, target, actor, call, repeat].every((value) => value === undefined)
    ? undefined
    : {
        testId: test, targetId: target, callDigest: call ?? null,
        ...(actor === undefined ? {} : { actor }),
        ...(repeat === undefined && call === undefined ? {} : { callIndex: repeat ?? 0 }),
      };
  return {
    keyHash: key,
    entry: {
      schemaVersion: format,
      createdAt: recordedAt,
      payload: {
        ...checks,
        actions: assertion ? [] : steps,
        summary: assertion ? 'Verify the assertion on the current screen' : summary,
        executor: { name: assertion ? 'agent.assert' : 'agent.act' },
        ...(source && { recordedFor: source }),
        ...(model && { recordedBy: model }),
        ...(assertion && { assertionDigest: evidence }),
        ...(context === undefined ? {} : { keyedBy: context }),
      },
    },
    edited,
  };
}

/**
 * A readable, path-safe file name stem for a test id: the test file's base
 * name without extensions, then the title path, as lowercase ASCII words
 * joined by `-`. Never empty, never longer than 60 characters.
 */
export function recordingSlug(source: ActionTrace['recordedFor']): string {
  const [file = '', ...titles] = recordingTitle(source)?.split('::') ?? [];
  const base = file.slice(file.lastIndexOf('/') + 1).split('.')[0] ?? '';
  const words = [base, ...titles]
    .join(' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word !== '');
  let slug = '';
  for (const word of words) {
    const next = slug === '' ? word : `${slug}-${word}`;
    if (next.length > MAX_SLUG_CHARS) break;
    slug = next;
  }
  return slug === '' ? 'step' : slug;
}

function parseYaml(text: string): unknown {
  const document = parseDocument(text, { version: '1.2', schema: 'core', merge: false, uniqueKeys: true, strict: true, prettyErrors: false });
  if (document.errors.length > 0 || document.warnings.length > 0) return undefined;
  try {
    // Zero aliases: e2e never writes one, and refusing them rules out expansion bombs.
    return document.toJS({ maxAliasCount: 0 });
  } catch {
    return undefined;
  }
}

function isEdited(text: string): boolean {
  const match = CHECKSUM_LINE.exec(text);
  if (match === null) return true;
  return checksum(text.slice(0, match.index + 1)) !== match[1];
}

function checksum(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

function normalizeLineEndings(text: string): string {
  return text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
}

/** Only title segments are percent-encoded. Keep decoded control characters out of terminal output. */
export function recordingTitle(source: ActionTrace['recordedFor']): string | undefined {
  if (!source) return undefined;
  if ('callDigest' in source) return source.testId.replace(/\p{Cc}/gu, ' ');
  return source.testId.split('::').map((part, index) => {
    try {
      return (index === 0 ? part : decodeURIComponent(part)).replace(/\p{Cc}/gu, ' ');
    } catch {
      return part.replace(/\p{Cc}/gu, ' ');
    }
  }).join('::');
}
