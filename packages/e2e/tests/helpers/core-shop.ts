import type { StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import type { ScriptedNode } from './scripted-scene.ts';

export function shop(): ScriptedNode[] {
  const paid: ScriptedNode = { id: 'paid', role: 'status', name: 'Paid', states: { hidden: true } };
  const cart: ScriptedNode = {
    id: 'cart', role: 'region', name: 'Cart', states: { hidden: true },
    children: [
      { id: 'coupon', role: 'checkbox', name: 'Apply coupon SAVE10', states: { checked: false } },
      { id: 'pay', role: 'button', name: 'Pay now', on: () => { paid.states = { hidden: false }; } },
    ],
  };
  return [
    { id: 'add', role: 'button', name: 'Add to cart', on: () => { cart.states = { hidden: false }; } },
    { id: 'price', role: 'paragraph', name: '', text: '39,000', testId: 'sale-price' },
    cart,
    paid,
  ];
}

function idOf(text: string, role: string, name: string): string {
  const line = text.split('\n').find((candidate) => candidate.includes(` ${role} "${name}"`));
  const id = line?.match(/#(\S+)/)?.[1];
  if (id === undefined) throw new Error(`no ${role} "${name}" in:\n${text}`);
  return id;
}

export function scripted(): StepExecutor & { calls: number } {
  const brain = {
    name: 'scripted',
    version: '1',
    calls: 0,
    async runStep(context: StepExecutorContext) {
      brain.calls += 1;
      const tap = async (role: string, name: string): Promise<void> => {
        const { text } = await context.observe();
        await context.actions.tap({ id: idOf(text, role, name) });
      };
      await tap('button', 'Add to cart');
      const { text } = await context.observe();
      await context.actions.check({ id: idOf(text, 'checkbox', 'Apply coupon SAVE10') }, true);
      await tap('button', 'Pay now');
      return { status: 'passed' as const, summary: 'paid', verify: [{ role: 'status', name: 'Paid', check: 'visible' }] as const };
    },
  };
  return brain;
}
