import { test } from '@e2e-dev/web';
import { expect, unique } from 'e2e';

test('act adds an address with a run-unique label', async ({ agent, screen }) => {
  const label = `Cabin ${Date.now().toString(36)}`;
  await screen.navigate('/e/saved-addresses');
  await agent.act('add address labelled {label} at {line}', {
    params: { label: unique(label), line: '7 Pine Way, Bend' },
  });
  await expect(screen.getByTestId('address-list')).toContainText(label);
  await expect(screen.getByTestId('toast')).toHaveText('Address saved');
});
