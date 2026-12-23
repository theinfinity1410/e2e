import type { SemanticNode } from '@e2e-dev/core/engine';
import { REGISTRY_KEY } from '@e2e-dev/dom';
import { openDomPage, type DomPage } from '../helpers/dom-page.ts';

export interface Disagreement {
  readonly oracle: 'chrome' | 'axe';
  readonly field: string;
  readonly ours: string;
  readonly theirs: string;
  readonly node: string;
}

export interface CrossCheckResult {
  readonly compared: number;
  readonly disagreements: readonly Disagreement[];
}

const STRUCTURAL_ROLES = new Set(['document', 'text', 'generic', 'none', 'presentation']);

const ENGINE_NAMED_ROLES = new Set(['listitem', 'status', 'alert']);

const CHROME_UNNAMED_ROLES = new Set(['row', 'figure']);

const CHROME_ROLES: Readonly<Record<string, readonly string[]>> = {
  image: ['image'],
  iframe: ['Iframe'],
  textbox: ['textbox', 'Date', 'DateTime', 'InputTime', 'ColorWell'],
};

const CHROME_IGNORES = new Set(['rowgroup']);

const ENGINE_ONLY_ROLES = new Set(['box']);

function isUnnamedSvg(node: SemanticNode, facts: ElementFacts): boolean {
  return facts.svgRoot && node.role === 'image' && (node.name ?? '') === '';
}

const INTERACTIVE_CHROME_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'combobox', 'listbox', 'option',
  'slider', 'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem',
]);

const ICON_GLYPHS = /\p{Co}/gu;

const STATES = ['checked', 'disabled', 'expanded', 'selected', 'pressed'] as const;

export const MARKER = 'data-e2e-crosscheck';

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function describe(role: string, name: string): string {
  return `${role} ${JSON.stringify(name)}`;
}

export async function openCheckPage(): Promise<DomPage> {
  const page = await openDomPage();
  const now = Date.now();
  await page.handle.clock({ method: 'install', ms: now });
  await page.handle.clock({ method: 'pauseAt', ms: now + 60_000 });
  return page;
}

interface ElementFacts {
  readonly inChildFrame: boolean;
  readonly editingHost: boolean;
  readonly svgRoot: boolean;
}

function tagListed({ ids, marker, registryKey }: { ids: readonly string[]; marker: string; registryKey: string }): [string, ElementFacts][] {
  const registry = (globalThis as unknown as Record<symbol, Map<string, WeakRef<Element>> | undefined>)[Symbol.for(registryKey)];
  return ids.flatMap((id): [string, ElementFacts][] => {
    const el = registry?.get(id)?.deref();
    if (el === undefined) return [];
    el.setAttribute(marker, id);
    return [[id, { inChildFrame: window !== window.top, editingHost: el instanceof HTMLElement && el.isContentEditable, svgRoot: el instanceof SVGSVGElement }]];
  });
}

export async function captureTagged(page: DomPage): Promise<{ nodes: SemanticNode[]; facts: Map<string, ElementFacts> }> {
  const nodes = await page.nodes();
  const listed = { ids: nodes.map((node) => node.ref.id), marker: MARKER, registryKey: REGISTRY_KEY };
  const cdp = page.handle.target(undefined).page;
  const tagged = await Promise.all(
    cdp.frames().map(({ frameId }) =>
      cdp.callFunction(frameId, tagListed.toString(), [{ value: listed }]).then((answer) => (answer.value ?? []) as [string, ElementFacts][]),
    ),
  );
  return { nodes, facts: new Map(tagged.flat()) };
}

interface AXNode {
  readonly ignored: boolean;
  readonly role?: { readonly value?: unknown };
  readonly name?: { readonly value?: unknown };
  readonly properties?: readonly { readonly name: string; readonly value: { readonly value?: unknown } }[];
  readonly backendDOMNodeId?: number;
}

async function chromeTree(page: DomPage): Promise<{ byId: Map<string, AXNode>; untagged: AXNode[] }> {
  const { session } = page.handle.target(undefined).page;
  const objectGroup = 'crosscheck';
  try {
    await session.send('DOM.enable');
    await session.send('Accessibility.enable');
    const { nodes } = await session.send('Accessibility.getFullAXTree');
    const byId = new Map<string, AXNode>();
    const untagged: AXNode[] = [];
    for (const node of nodes as readonly AXNode[]) {
      if (node.backendDOMNodeId === undefined) continue;
      const { object } = await session.send('DOM.resolveNode', { backendNodeId: node.backendDOMNodeId, objectGroup });
      if (object.objectId === undefined) continue;
      const { result } = await session.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: `function () {
          let node = this;
          while (node !== null && !(node instanceof ShadowRoot)) node = node.parentNode;
          if (node !== null && node.host.matches('input, select, textarea, video, audio')) return '';
          return this.nodeType === 1 ? this.getAttribute(${JSON.stringify(MARKER)}) : null;
        }`,
        returnByValue: true,
      });
      if (typeof result.value !== 'string') untagged.push(node);
      else if (result.value !== '') byId.set(result.value, node);
    }
    return { byId, untagged };
  } finally {
    await session.send('Runtime.releaseObjectGroup', { objectGroup });
    await session.send('Accessibility.disable');
    await session.send('DOM.disable');
  }
}

function property(node: AXNode, name: string): unknown {
  return node.properties?.find((entry) => entry.name === name)?.value.value;
}

function chromeState(node: AXNode, state: (typeof STATES)[number]): string {
  const value = property(node, state);
  return value === undefined ? 'false' : String(value);
}

function compareWithChrome(node: SemanticNode, ax: AXNode, facts: ElementFacts, into: Disagreement[]): void {
  const role = node.role!;
  const ours = node.name ?? '';
  const label = describe(role, ours);
  const chromeRole = String(ax.role?.value ?? '');
  if (ENGINE_ONLY_ROLES.has(role) || (role === 'textbox' && facts.editingHost)) return;
  if (ax.ignored) {
    if (!CHROME_IGNORES.has(role)) into.push({ oracle: 'chrome', field: 'role', ours: role, theirs: `ignored (${chromeRole})`, node: label });
    return;
  }
  const accepted = CHROME_ROLES[role] ?? [role];
  if (!accepted.includes(chromeRole)) into.push({ oracle: 'chrome', field: 'role', ours: role, theirs: chromeRole, node: label });
  const theirs = normalize(String(ax.name?.value ?? '').replace(ICON_GLYPHS, ' '));
  const cut = ours.length >= 250 && theirs.startsWith(ours.slice(0, 200));
  const unnamedByChrome = theirs === '' && (ENGINE_NAMED_ROLES.has(role) || CHROME_UNNAMED_ROLES.has(role));
  if (normalize(ours) !== theirs && !cut && !unnamedByChrome) into.push({ oracle: 'chrome', field: 'name', ours, theirs, node: label });
  for (const state of STATES) {
    const chrome = chromeState(ax, state);
    const engine = String(node.states?.[state] === true);
    if ((chrome === 'mixed' ? 'false' : chrome) !== engine) into.push({ oracle: 'chrome', field: state, ours: engine, theirs: chrome, node: label });
  }
  const level = property(ax, 'level');
  if (role === 'heading' && level !== undefined && Number(level) !== node.level) {
    into.push({ oracle: 'chrome', field: 'level', ours: String(node.level), theirs: String(level), node: label });
  }
}

export async function crossCheck(page: DomPage): Promise<CrossCheckResult> {
  const { nodes, facts } = await captureTagged(page);
  const chrome = await chromeTree(page);
  const disagreements: Disagreement[] = [];
  let compared = 0;
  for (const node of nodes) {
    const fact = facts.get(node.ref.id);
    if (node.role === undefined || STRUCTURAL_ROLES.has(node.role) || fact === undefined || fact.inChildFrame) continue;
    if (isUnnamedSvg(node, fact)) continue;
    compared += 1;
    const ax = chrome.byId.get(node.ref.id);
    if (ax === undefined) disagreements.push({ oracle: 'chrome', field: 'unknown', ours: node.role, theirs: 'no AX node', node: describe(node.role, node.name ?? '') });
    else compareWithChrome(node, ax, fact, disagreements);
  }
  for (const ax of chrome.untagged) {
    const role = String(ax.role?.value ?? '');
    if (ax.ignored || !INTERACTIVE_CHROME_ROLES.has(role)) continue;
    disagreements.push({ oracle: 'chrome', field: 'missing', ours: 'no node', theirs: role, node: describe(role, normalize(String(ax.name?.value ?? ''))) });
  }
  return { compared, disagreements };
}
