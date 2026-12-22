import { describe, expect, it } from 'vitest';
import type { LocatorExpression } from '@e2e-dev/core/engine';
import type { Locator } from 'e2e';
import { createScreen, locatorInternals, type ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import { selectorQueries } from '../../src/page-members.ts';

function webScreen() {
  const screen = createScreen({ engine: { session: {}, screen: undefined } } as unknown as ScreenContext);
  const members = selectorQueries(screen);
  return { screen, members };
}

const expressionOf = (locator: Locator): LocatorExpression => {
  const internals = locatorInternals(locator);
  if (internals === undefined) throw new Error('not a locator e2e made');
  return internals.expression;
};

const role = (value: string): LocatorExpression => ({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value, exact: true } } });

describe('frame screen', () => {
  it('carries the queries and both selector scopes, and nothing that acts on the screen around it', () => {
    const { screen, members } = webScreen();
    const queries = ['getByDisplayValue', 'getByLabel', 'getByPlaceholder', 'getByRole', 'getByTestId', 'getByText'];
    for (const frame of [members.frameLocator('#pay'), members.frameLocator('#pay').frameLocator('#inner')]) {
      expect(Object.keys(frame).toSorted()).toEqual(['frameLocator', ...queries, 'locator'].toSorted());
      for (const member of ['tapAt', 'doubleTapAt', 'swipe', 'scrollTo', 'scrollUntilVisible', 'tree', 'debug', 'pause', 'keyboard', 'mouse']) {
        expect(member in frame, member).toBe(false);
      }
    }
    for (const member of ['tapAt', 'doubleTapAt', 'pause', 'tree', 'keyboard']) expect(member in screen, member).toBe(true);
  });

  it('rejects an empty selector at every level', () => {
    const { members } = webScreen();
    const frame = members.frameLocator('#result');
    expect(() => members.frameLocator('')).toThrow(/screen\.frameLocator\(\) requires a nonempty selector/);
    expect(() => members.locator('')).toThrow(/screen\.locator\(\) requires a nonempty selector/);
    expect(() => frame.locator('')).toThrow(/^locator\(\) requires a nonempty selector/);
    expect(() => frame.frameLocator('')).toThrow(/^frameLocator\(\) requires a nonempty selector/);
  });

  it("scopes screen.locator within another locator, keeping that locator's frame", () => {
    const { members } = webScreen();
    const row = members.frameLocator('#grid').getByRole('row');
    expect(expressionOf(members.locator('td.price', { within: row }))).toEqual({
      kind: 'custom', type: 'selector', value: 'td.price',
      scope: { kind: 'custom', type: 'frame', value: '#grid', source: role('row') },
    });
    expect(expressionOf(members.locator('td', { within: undefined } as never))).toEqual({ kind: 'custom', type: 'selector', value: 'td' });
  });

  it('refuses an unknown option and a locator passed as the options', () => {
    const { members } = webScreen();
    const row = members.locator('tr');
    expect(() => members.locator('td', { scope: row } as never)).toThrowError(expect.objectContaining({ code: 'INVALID_LOCATOR' }));
    expect(() => members.locator('td', row as never)).toThrowError(
      expect.objectContaining({ code: 'INVALID_LOCATOR', message: 'screen.locator options must be a plain object' }),
    );
  });

  it('refuses a within that is no locator e2e made', () => {
    const { members } = webScreen();
    expect(() => members.locator('td', { within: { tap: () => undefined } as never })).toThrowError(expect.objectContaining({ code: 'INVALID_LOCATOR' }));
    const foreign = webScreen().members.locator('tr');
    expect(() => members.locator('td', { within: foreign })).toThrowError(
      expect.objectContaining({ code: 'INVALID_LOCATOR', message: expect.stringContaining('screen.locator({ within }) requires a locator made by this screen') }),
    );
  });

  it("refuses a frame's locator() any options, rather than drop a within", () => {
    const { members } = webScreen();
    const frame = members.frameLocator('#grid');
    const call = frame.locator as (selector: string, options: unknown) => unknown;
    expect(() => call('td', { within: frame.getByRole('row') })).toThrowError(
      expect.objectContaining({ code: 'INVALID_LOCATOR', message: expect.stringContaining('screen.locator(selector, { within })') }),
    );
    expect(expressionOf(frame.locator('td'))).toEqual({ kind: 'custom', type: 'frame', value: '#grid', source: { kind: 'custom', type: 'selector', value: 'td' } });
  });
});
