import type { CustomLocatorExpression, LocatorExpression, SemanticQuery } from '@e2e-dev/core/engine';

type TextQuery = SemanticQuery['value'];

function text(value: string | RegExp, exact: boolean): TextQuery {
  return typeof value === 'string' ? { kind: 'string', value, exact } : { kind: 'regexp', source: value.source, flags: value.flags };
}

export function selectorNode(selector: string, scope?: LocatorExpression): CustomLocatorExpression {
  return { kind: 'custom', type: 'selector', value: selector, ...(scope === undefined ? {} : { scope }) };
}

export function frameNode(selector: string, source: LocatorExpression): CustomLocatorExpression {
  return { kind: 'custom', type: 'frame', value: selector, source };
}

export function roleNode(role: string, name?: string | RegExp, options: Pick<SemanticQuery, 'states'> & { readonly exact?: boolean } = {}): LocatorExpression {
  const { exact = true, states } = options;
  return {
    kind: 'query',
    query: {
      kind: 'role',
      value: text(role, true),
      ...(name === undefined ? {} : { name: text(name, exact) }),
      ...(states === undefined ? {} : { states }),
    },
  };
}

export function labelNode(label: string, exact = true): LocatorExpression {
  return { kind: 'query', query: { kind: 'label', value: text(label, exact) } };
}

export function testIdNode(testId: string): LocatorExpression {
  return { kind: 'query', query: { kind: 'testId', value: text(testId, true) } };
}
