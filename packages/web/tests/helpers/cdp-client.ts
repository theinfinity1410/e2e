import type { Protocol } from 'devtools-protocol';
import { connectChromium } from '../../src/chromium/launch.ts';

export interface HostTab {
  readonly targetId: string;
  goto(url: string): Promise<void>;
  evaluate<R>(expression: string): Promise<R>;
  uncaughtError(count?: number): Promise<void>;
  close(): Promise<void>;
}

export interface ChromeClient {
  tabs(): Promise<Protocol.Target.TargetInfo[]>;
  attach(targetId: string): Promise<HostTab>;
  newTab(): Promise<HostTab>;
  close(): Promise<void>;
}

export async function connectClient(endpoint: string, headers?: Readonly<Record<string, string>>): Promise<ChromeClient> {
  const { connection, close } = await connectChromium({ endpoint, ...(headers === undefined ? {} : { headers }) }, { timeoutMs: 10_000 });
  const { root } = connection;
  const tabs = async () => (await root.send('Target.getTargets')).targetInfos.filter(({ type }) => type === 'page');
  const attach = async (targetId: string): Promise<HostTab> => {
    const { sessionId } = await root.send('Target.attachToTarget', { targetId, flatten: true });
    const session = connection.session(sessionId);
    await session.send('Page.enable');
    return {
      targetId,
      goto: async (url) => {
        const loaded = session.once('Page.loadEventFired');
        const { errorText } = await session.send('Page.navigate', { url });
        if (errorText !== undefined) throw new Error(`${url} did not load: ${errorText}`);
        await loaded;
      },
      evaluate: async <R>(expression: string) => {
        const { result, exceptionDetails } = await session.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
        if (exceptionDetails !== undefined) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value as R;
      },
      uncaughtError: async (count = 1) => {
        let seen = 0;
        const thrown = session.once('Runtime.exceptionThrown', () => ++seen === count);
        await session.send('Runtime.enable');
        await thrown;
      },
      close: async () => {
        const gone = new Promise<void>((resolve) => { session.onDetach(resolve); });
        await root.send('Target.closeTarget', { targetId });
        await gone;
      },
    };
  };
  return {
    tabs,
    attach,
    newTab: async () => attach((await root.send('Target.createTarget', { url: 'about:blank' })).targetId),
    close,
  };
}
