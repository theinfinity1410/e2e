import { FIRST_SCREEN } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import { TabSet } from '../../src/tab-set.ts';

function tab() {
  let closed = false;
  const clear = vi.fn();
  const made = { page: { isClosed: () => closed }, refs: { clear } };
  return { tab: made, clear, close: () => { closed = true; } };
}

describe('TabSet', () => {
  it('makes a tab of the attempt the first when there has been none or none is open, and a tab of the app never', () => {
    const tabs = new TabSet<ReturnType<typeof tab>['tab']>();
    const [app, own, later, last] = [tab(), tab(), tab(), tab()];
    tabs.add(app.tab, 'app');
    expect(tabs.isFirst(app.tab)).toBe(false);
    tabs.add(own.tab, 'attempt');
    expect(tabs.named(FIRST_SCREEN)).toBe(own.tab);
    tabs.add(later.tab, 'attempt');
    expect(tabs.isFirst(later.tab)).toBe(false);
    for (const each of [app, own, later]) tabs.drop(each.tab);
    expect(() => tabs.named(FIRST_SCREEN)).toThrow(expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringContaining('no app page is open') }));
    tabs.add(last.tab, 'attempt');
    expect(tabs.named(FIRST_SCREEN)).toBe(last.tab);
  });

  it('counts a tab whose page closed as not open before it is dropped', () => {
    const tabs = new TabSet<ReturnType<typeof tab>['tab']>();
    const [own, next] = [tab(), tab()];
    tabs.add(own.tab, 'attempt');
    own.close();
    expect(tabs.anyOpen).toBe(false);
    expect(() => tabs.named(FIRST_SCREEN)).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    tabs.add(next.tab, 'attempt');
    expect(tabs.named(FIRST_SCREEN)).toBe(next.tab);
  });

  it('gives each tab one id for the attempt, and none to a tab it does not hold', () => {
    const tabs = new TabSet<ReturnType<typeof tab>['tab']>();
    const [first, second, third] = [tab(), tab(), tab()];
    tabs.add(first.tab, 'attempt');
    tabs.add(second.tab, 'app');
    expect([tabs.idOf(first.tab), tabs.idOf(second.tab)]).toEqual(['tab-1', 'tab-2']);
    expect(tabs.named('tab-2')).toBe(second.tab);
    tabs.drop(second.tab);
    tabs.drop(second.tab);
    expect(second.clear).toHaveBeenCalled();
    expect(tabs.has(second.tab)).toBe(false);
    expect(() => tabs.idOf(second.tab)).toThrow(expect.objectContaining({ code: 'ACTION_FAILED' }));
    for (const id of ['tab-2', 'tab-99']) {
      expect(() => tabs.named(id)).toThrow(expect.objectContaining({ code: 'ACTION_FAILED', message: 'the screen has closed; context.screens() lists the open ones' }));
    }
    tabs.add(third.tab, 'attempt');
    expect(tabs.idOf(third.tab)).toBe('tab-3');
    expect(tabs.open).toEqual([first.tab, third.tab]);
  });

  it('forgets every tab and the first with them', () => {
    const tabs = new TabSet<ReturnType<typeof tab>['tab']>();
    const [own, app, next] = [tab(), tab(), tab()];
    tabs.add(own.tab, 'attempt');
    tabs.dropAll();
    expect(own.clear).toHaveBeenCalled();
    expect(tabs.open).toEqual([]);
    tabs.add(app.tab, 'app');
    tabs.add(next.tab, 'attempt');
    expect(tabs.named(FIRST_SCREEN)).toBe(next.tab);
  });
});
