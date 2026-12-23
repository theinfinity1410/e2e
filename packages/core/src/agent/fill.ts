import { hasCause } from '../internal/errors.ts';
import { isRuntimeHardStop, type ExecutorActions, type ExecutorTarget } from './executor.ts';

export async function fillWithKeyboardRecovery(
  fill: () => Promise<void>,
  actions: ExecutorActions,
  target: ExecutorTarget,
  value: string,
  keyboard: boolean,
): Promise<'filled' | 'keyboard'> {
  try {
    await fill();
    return 'filled';
  } catch (cause) {
    if (!keyboard || isRuntimeHardStop(cause) || !isNotFillable(cause)) throw cause;
  }
  await actions.tap(target);
  await actions.typeText(value, { replace: false });
  return 'keyboard';
}

function isNotFillable(cause: unknown): boolean {
  return hasCause(
    cause,
    ({ code, message }) => code === 'NOT_ACTIONABLE' && typeof message === 'string' && /not an? <?(input|textarea)|not editable/i.test(message),
  );
}
