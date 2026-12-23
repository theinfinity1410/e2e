import { test as base } from '@e2e-dev/web';
import { credentials, describe, expect, unique } from 'e2e';

const test = base.extend<{ signedIn: { runId: string } }>({
  signedIn: async ({ app, context, request, screen }, use) => {
    const runId = String(Date.now());
    await app.open();
    await screen.getByLabel('Email').fill(credentials.user('demo').username);
    await screen.getByLabel('Password').fill(credentials.user('demo').password);
    await screen.getByRole('button', 'Sign in').tap();
    await screen.getByRole('heading', 'Tasks').waitFor();
    try {
      await use({ runId });
    } finally {
      const cookie = (await context.cookies('/api/tasks')).map((c) => `${c.name}=${c.value}`).join('; ');
      const cleaned = await request.delete(`/api/tasks?prefix=${runId}`, {
        ...(cookie ? { headers: { cookie } } : {}),
        redirect: 'manual',
      });
      expect(cleaned).toBeOK();
    }
  },
});

describe('Tasks', () => {
  test('deletes the second task without affecting the first', async ({ signedIn, agent, screen }) => {
    const first = `${signedIn.runId} First task`;
    const second = `${signedIn.runId} Second task`;

    for (const title of [first, second]) {
      await agent.act('Enter {title} and tap Add task', { params: { title: unique(title) } });
      await screen.getByText(title).waitFor();
    }

    const row = screen.getByRole('listitem').filter({ hasText: second });
    await row.getByRole('button', 'Delete').tap();

    await expect(screen.getByText(second)).toBeHidden();
    await expect(screen.getByText(first)).toBeVisible();
  });
});
