import { TestError } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import { DialogRouter } from '../../src/dialogs.ts';
import { BackgroundHandlers } from '../../src/support.ts';

type NativeDialog = Parameters<DialogRouter['dispatch']>[0];

function reporting(): { readonly router: DialogRouter; readonly reported: unknown[] } {
  const reported: unknown[] = [];
  return { router: new DialogRouter(new BackgroundHandlers((error) => reported.push(error))), reported };
}

function fakeDialog(text = 'are you sure?') {
  const accept = vi.fn(async (_text?: string) => undefined);
  const dismiss = vi.fn(async () => undefined);
  const dialog = { type: () => 'confirm', message: () => text, accept, dismiss } satisfies NativeDialog as NativeDialog;
  return { dialog, accept, dismiss };
}

describe('DialogRouter', () => {
  it('routes to the newest handler and falls back once it unsubscribes', async () => {
    const router = new DialogRouter();
    const first = vi.fn();
    const second = vi.fn();
    router.add(first);
    const unsubscribe = router.add(second);

    await router.dispatch(fakeDialog().dialog);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();

    unsubscribe();
    await router.dispatch(fakeDialog().dialog);
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('tracks registrations by identity: the same handler twice, unsubscribed once, stays', async () => {
    const { router, reported } = reporting();
    const handler = vi.fn((dialog: { accept(): Promise<void> }) => dialog.accept());
    const unsubscribeFirst = router.add(handler);
    router.add(handler);
    unsubscribeFirst();
    unsubscribeFirst();

    const { dialog } = fakeDialog();
    await router.dispatch(dialog);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(reported).toEqual([]);
  });

  it('dismisses a dialog its handler left undecided and reports INVALID_STATE naming the handler', async () => {
    const { router, reported } = reporting();
    router.add(() => {
    });
    const { dialog, dismiss } = fakeDialog('are you sure?');
    await router.dispatch(dialog);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(reported).toEqual([
      expect.objectContaining({
        code: 'INVALID_STATE',
        message: expect.stringContaining('returned without calling accept or dismiss'),
      }),
    ]);
  });

  it('dismisses an unhandled dialog and reports INVALID_STATE, once', async () => {
    const { router, reported } = reporting();
    const { dialog, dismiss } = fakeDialog('unexpected');
    await router.dispatch(dialog);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(reported).toEqual([expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringContaining('unexpected') })]);
  });

  it('dismisses a dialog when accepting rejects and leaves it unanswered', async () => {
    const { router, reported } = reporting();
    const { dialog, accept, dismiss } = fakeDialog();
    accept.mockRejectedValueOnce(new Error('accept failed'));
    router.add((native) => native.accept());
    await router.dispatch(dialog);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(reported).toEqual([expect.objectContaining({ code: 'ENGINE_FAILURE' })]);
  });

  it('accepts a void handler that starts an answer without awaiting it', async () => {
    const { router, reported } = reporting();
    const { dialog, accept, dismiss } = fakeDialog();
    router.add((native) => { void native.accept(); });
    await router.dispatch(dialog);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(dismiss).not.toHaveBeenCalled();
    expect(reported).toEqual([]);
  });

  it('reports a classified handler failure as it was: an assertion stays ASSERTION_FAILED', async () => {
    const { router, reported } = reporting();
    const failure = new TestError('ASSERTION_FAILED', 'expected the other message');
    router.add(async (dialog) => {
      await dialog.accept();
      throw failure;
    });
    await router.dispatch(fakeDialog().dialog);
    expect(reported).toEqual([failure]);
  });
});

describe('BackgroundHandlers', () => {
  const budget = () => ({ timeoutMs: 1_000, signal: new AbortController().signal });

  it('waits for a tracked handler still running, whose failure goes out once it finishes', async () => {
    const reported: unknown[] = [];
    const handlers = new BackgroundHandlers((error) => reported.push(error));
    const router = new DialogRouter(handlers);
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    router.add(async (dialog) => {
      await dialog.accept();
      await waiting;
      throw new TestError('ASSERTION_FAILED', 'late');
    });
    void router.dispatch(fakeDialog().dialog);
    const flushing = handlers.flush(budget());
    release();
    await expect(flushing).resolves.toBeUndefined();
    expect(reported).toEqual([expect.objectContaining({ code: 'ASSERTION_FAILED' })]);
    await handlers.flush(budget());
    expect(reported).toHaveLength(1);
  });

  it('fails closed with CLEANUP_TIMEOUT naming a handler that outlives the budget, and drops what it throws later', async () => {
    const reported: unknown[] = [];
    const handlers = new BackgroundHandlers((error) => reported.push(error));
    const router = new DialogRouter(handlers);
    router.add(async (dialog) => {
      await dialog.accept();
      await new Promise((resolve) => setTimeout(resolve, 100));
      throw new TestError('ASSERTION_FAILED', 'too late to count');
    });
    const dispatched = router.dispatch(fakeDialog().dialog);
    await expect(handlers.flush({ timeoutMs: 20, signal: new AbortController().signal })).resolves.toBeUndefined();
    expect(reported).toEqual([
      expect.objectContaining({
        code: 'CLEANUP_TIMEOUT',
        category: 'infrastructure',
        message: expect.stringContaining('a dialog handler was still running'),
      }),
    ]);
    await dispatched;
    await handlers.flush(budget());
    expect(reported).toHaveLength(1);
  });

  it('waits only for the paths running when it was called, so one starting during the wait is no timeout', async () => {
    const reported: unknown[] = [];
    const handlers = new BackgroundHandlers((error) => reported.push(error));
    let startNext!: () => void;
    const first = new Promise<void>((resolve) => {
      startNext = resolve;
    });
    handlers.track('route', first);
    void first.then(() => handlers.track('route', new Promise<void>((resolve) => setTimeout(resolve, 50))));
    const flushing = handlers.flush(budget());
    startNext();
    await expect(flushing).resolves.toBeUndefined();
    expect(reported).toEqual([]);
  });

  it('reports a failure at once, ahead of handlers still running, and names every kind still running at the timeout', async () => {
    const reported: unknown[] = [];
    const handlers = new BackgroundHandlers((error) => reported.push(error));
    handlers.fail(new TestError('ASSERTION_FAILED', 'landed in time'));
    handlers.track('route', new Promise<void>(() => undefined));
    expect(reported).toEqual([expect.objectContaining({ code: 'ASSERTION_FAILED' })]);
    const bareReported: unknown[] = [];
    const bare = new BackgroundHandlers((error) => bareReported.push(error));
    bare.track('route', new Promise<void>(() => undefined));
    bare.track('dialog', new Promise<void>(() => undefined));
    await bare.flush({ timeoutMs: 20, signal: new AbortController().signal });
    expect(bareReported).toEqual([expect.objectContaining({ message: expect.stringContaining('a dialog and route handler was still running') })]);
  });

  it('waits for a handler running beside one that failed, which may still fail or hang', async () => {
    const reported: unknown[] = [];
    const handlers = new BackgroundHandlers((error) => reported.push(error));
    let release!: () => void;
    handlers.track('dialog', new Promise<void>((resolve) => {
      release = resolve;
    }));
    handlers.fail(new TestError('ASSERTION_FAILED', 'the route handler threw'));
    const flushing = handlers.flush(budget());
    let flushed = false;
    void flushing.then(() => (flushed = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(flushed).toBe(false);
    release();
    await flushing;
    expect(reported).toEqual([expect.objectContaining({ code: 'ASSERTION_FAILED' })]);
  });

  it('never fails the engine when its report listener throws', async () => {
    const handlers = new BackgroundHandlers(() => {
      throw new Error('listener failed');
    });
    expect(() => handlers.fail(new TestError('ASSERTION_FAILED', 'reported'))).not.toThrow();
    await expect(handlers.flush(budget())).resolves.toBeUndefined();
  });
});

describe('native dialog kind', () => {
  it('exposes beforeunload independently of identical messages', async () => {
    const { router, reported } = reporting();
    const native = fakeDialog('same message');
    native.dialog.type = () => 'beforeunload';
    const seen: string[] = [];
    router.add(async dialog => { seen.push(dialog.type); await dialog.dismiss(); });
    await router.dispatch(native.dialog);
    expect(seen).toEqual(['beforeunload']);
    expect(native.dismiss).toHaveBeenCalledOnce();
    expect(reported).toEqual([]);
  });
});
