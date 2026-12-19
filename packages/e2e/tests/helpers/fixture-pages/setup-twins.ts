import type { PageRenderer } from './page.ts';

function renderSetupTwins(withIds: boolean, variant: string | null, done: boolean): string {
  const label = withIds && variant === 'renamed' ? 'Connect' : 'Set up';
  const button = (key: string) => `<button${withIds ? ` data-testid="setup-${key}"` : ''} onclick="press()">${label}</button>`;
  const buttons = variant === 'b' ? [button('secondary')] : [button('primary'), button('secondary')];
  return `<!doctype html>
<html>
<head><title>Integrations</title></head>
<body>
  <div>${buttons.join(' ')}${done ? ' <button onclick="press()">Done</button>' : ''}</div>
  <output role="status" aria-label="Setup">Not started</output>
  <script>
    let presses = 0;
    function press() {
      presses += 1;
      document.querySelector('output').textContent = ${variant === 'count' ? "presses + ' opened'" : "'Setup opened'"};
    }
  </script>
</body>
</html>`;
}

const REMOVE_TWINS_PAGE = `<!doctype html>
<html>
<head><title>Drafts</title></head>
<body>
  <div><button onclick="removeOne(this)">Remove</button> <button onclick="removeOne(this)">Remove</button></div>
  <output role="status" aria-label="Removed">0 removed</output>
  <script>
    let removed = 0;
    function removeOne(button) {
      button.remove();
      removed += 1;
      document.querySelector('output').textContent = removed + ' removed';
    }
  </script>
</body>
</html>`;

export const SETUP_TWIN_PAGES: Record<string, PageRenderer> = {
  '/setup-twins': (_state, url) => renderSetupTwins(url.searchParams.get('ids') === '1', url.searchParams.get('variant'), url.searchParams.get('done') === '1'),
  '/remove-twins': () => REMOVE_TWINS_PAGE,
};
