import { FIRST_SCREEN, TestError } from '@e2e-dev/core/engine';
import { invalidState } from './support.ts';
import { NO_PAGE_OPEN } from './tab-target.ts';

export type TabOrigin = 'attempt' | 'app' | 'first' | 'blank';

export function closedScreen(screen: string): TestError {
  return new TestError('ACTION_FAILED', `${screen === FIRST_SCREEN ? 'the first screen, the one `screen` stays on,' : 'the screen'} has closed; context.screens() lists the open ones`);
}

interface SetTab {
  readonly page: { isClosed(): boolean };
  readonly refs: { clear(): void };
}

export class TabSet<Tab extends SetTab> {
  private list: Tab[] = [];
  private readonly ids = new Map<Tab, string>();
  private readonly byId = new Map<string, Tab>();
  private ordinal = 0;
  private first: Tab | undefined;

  get open(): readonly Tab[] {
    return this.list;
  }

  get anyOpen(): boolean {
    return this.list.some((tab) => !tab.page.isClosed());
  }

  add(tab: Tab, origin: TabOrigin): void {
    if (origin === 'first' || (origin === 'attempt' && (this.first === undefined || !this.anyOpen))) this.first = tab;
    this.ordinal += 1;
    const id = `tab-${String(this.ordinal)}`;
    this.ids.set(tab, id);
    this.byId.set(id, tab);
    this.list.push(tab);
  }

  get firstOpen(): boolean {
    return this.first !== undefined && this.ids.has(this.first) && !this.first.page.isClosed();
  }

  drop(tab: Tab): void {
    tab.refs.clear();
    const id = this.ids.get(tab);
    if (id === undefined) return;
    this.ids.delete(tab);
    this.byId.delete(id);
    this.list.splice(this.list.indexOf(tab), 1);
  }

  dropAll(): void {
    for (const tab of this.list) tab.refs.clear();
    this.list = [];
    this.ids.clear();
    this.byId.clear();
    this.first = undefined;
  }

  named(screen: string): Tab {
    if (screen === FIRST_SCREEN && (this.first === undefined || !this.anyOpen)) throw invalidState(NO_PAGE_OPEN);
    const tab = screen === FIRST_SCREEN ? this.first : this.byId.get(screen);
    if (tab === undefined || !this.ids.has(tab)) throw closedScreen(screen);
    return tab;
  }

  has(tab: Tab): boolean {
    return this.ids.has(tab);
  }

  idOf(tab: Tab): string {
    const id = this.ids.get(tab);
    if (id === undefined) throw new TestError('ACTION_FAILED', 'the tab has closed');
    return id;
  }

  isFirst(tab: Tab): boolean {
    return this.first === tab;
  }
}
