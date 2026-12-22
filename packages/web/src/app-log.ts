import type { EngineEvent } from '@e2e-dev/core/engine';

type PageLogKind = 'pageError' | 'errorOrWarning' | 'infoOrDebug';

export function pageLogSize(event: Extract<EngineEvent, { type: 'console' | 'pageError' }>): { kind: PageLogKind; chars: number } {
  if (event.type === 'pageError') {
    const { error } = event;
    const details = error === undefined ? 0 : error.name.length + error.message.length + error.stack.length;
    return { kind: 'pageError', chars: (event.text?.length ?? 0) + details };
  }
  const kind = event.level === 'error' || event.level === 'warning' ? 'errorOrWarning' : 'infoOrDebug';
  return { kind, chars: event.text.length + (event.location?.url.length ?? 0) };
}
