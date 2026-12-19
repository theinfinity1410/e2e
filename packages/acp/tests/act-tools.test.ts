import { defineTool } from 'e2e/agent';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { StepExecutorContext } from 'e2e';
import { activeStep, stepTools, verdictOf } from '../src/tools.ts';
import { cleanups, context, pass, scripted, withTools } from './scripted.ts';

function callsOf(log: () => Record<string, unknown>[], name: string): string[] {
  return log().filter((entry) => entry['call'] === name).map((entry) => JSON.stringify(entry['result']));
}

describe('acp tools', () => {
  it('sends the image of a toModelOutput content result beside its text', async () => {
    const chart = defineTool({
      description: 'Charts',
      inputSchema: z.object({}),
      execute: async () => 'drawn',
      toModelOutput: () => ({ type: 'content', value: [{ type: 'text', text: 'the chart' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: new Uint8Array([137, 80, 78, 71]) } }] }),
    }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'chart', args: {} }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(withTools(step.ctx, { chart }))).resolves.toMatchObject({ status: 'passed' });
    const [result] = callsOf(log, 'chart');
    expect(result).toContain('the chart');
    expect(result).toContain('"mimeType":"image/png"');
  });

  it('lists a callable Standard Schema, with an instance in its JSON Schema sent as its toJSON', async () => {
    class Site {
      toJSON() {
        return { type: 'string', format: 'uri' };
      }
    }
    const inputSchema = Object.assign((value: unknown) => value, {
      '~standard': {
        version: 1 as const,
        vendor: 'arktype',
        validate: (value: unknown) => ({ value: value as { site?: string } }),
        jsonSchema: { input: () => ({ type: 'object', properties: { site: new Site() } }), output: () => ({ type: 'object' }) },
      },
    });
    const visit = defineTool({ description: 'Visits', inputSchema: inputSchema as never, execute: async () => 'visited' }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'visit', args: {} }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(withTools(step.ctx, { visit }))).resolves.toMatchObject({ status: 'passed' });
    const session = log().find((entry) => 'session' in entry)?.['session'] as { schemas: Record<string, { properties: Record<string, Record<string, unknown>> }> };
    expect(session.schemas['visit']?.properties['site']).toEqual({ type: 'string', format: 'uri' });
    expect(callsOf(log, 'visit')[0]).toContain('visited');
  });

  it('answers a malformed complete_step with what is wrong with it, and concludes nothing', async () => {
    const { executor, log } = scripted([[{ call: 'complete_step', args: { status: 'maybe', summary: 'unsure' } }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).resolves.toEqual({ status: 'passed', summary: 'added' });
    const [refused] = callsOf(log, 'complete_step');
    expect(refused).toContain('invalid input: status');
    expect(refused).toContain('"isError":true');
  });

  it('lists every action and a complete_step with verify from a verify-only first step, refusing the actions while a step only verifies', async () => {
    const step = context();
    cleanups.push(step.end);
    const verifying = { ...step.ctx, verifyOnly: true } as StepExecutorContext;
    const slot = { active: activeStep(verifying, {}), halt: () => undefined };
    const listed = stepTools(slot, verifying, {});
    const run = (name: string, args: Record<string, unknown>) => listed.find((tool) => tool.name === name)!.run(args);
    expect(listed.map((tool) => tool.name)).toEqual(expect.arrayContaining(['tap', 'type', 'navigate', 'complete_step']));
    expect(await run('tap', { target: 'n2' })).toMatchObject({ isError: true, text: expect.stringContaining('only verifies') });
    expect(step.tap).not.toHaveBeenCalled();
    // A later step of the session that records takes the checks the listed complete_step carries.
    const verify = [{ role: 'button', name: 'Add', check: 'visible' }] as const;
    slot.active = activeStep({ ...step.ctx, recordChecks: () => verify } as StepExecutorContext, {});
    await run('complete_step', { status: 'passed', summary: 'added', verify });
    expect(verdictOf(slot.active)).toEqual({ status: 'passed', summary: 'added', verify });
  });
});
