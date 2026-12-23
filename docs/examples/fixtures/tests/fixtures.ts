import { test as base } from '@e2e-dev/web';
import { expect, unique } from 'e2e';

export const test = base.extend<{ project: string; task: string }>({
  /** A fresh project, created and deleted through the app. */
  project: async ({ agent, screen }, use) => {
    const name = `Launch plan ${Date.now()}`;
    await screen.navigate('/projects');
    await agent.act('Enter {name} and tap Create project', { params: { name: unique(name) } });
    await expect(screen.getByRole('heading', name)).toBeVisible();
    await use(name);
    await screen.navigate('/projects');
    const row = screen.getByRole('listitem').filter({ hasText: name });
    await row.getByRole('button', 'Delete').tap();
    await expect(screen.getByRole('link', name)).toBeHidden();
  },
  /** One task in that project. Deleting the project deletes it too. */
  task: async ({ project, agent, screen }, use) => {
    const title = 'Write the announcement';
    await screen.getByRole('heading', project).waitFor();
    await agent.act('Add a task named {title}', { params: { title } });
    await expect(screen.getByRole('checkbox', title)).toBeVisible();
    await use(title);
  },
});
