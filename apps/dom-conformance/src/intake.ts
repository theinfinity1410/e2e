import type { LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';

export type RawNode = Readonly<Record<string, unknown>>;

export interface Observation {
  readonly documents: readonly (readonly RawNode[])[];
  readonly tree: SemanticNode;
}

export interface IntakeSession {
  read(url: string): Promise<Observation>;
  locate(url: string, expressions: readonly LocatorExpression[]): Promise<(readonly SemanticNode[])[]>;
  close(): Promise<void>;
}

export interface Intake {
  readonly name: string;
  open(site: string): Promise<IntakeSession>;
}

export const VIEWPORT = { width: 1280, height: 720 } as const;
export const TEST_ID_ATTRIBUTE = 'data-testid';
export const READ_TIMEOUT_MS = 30_000;
