import { escapeHtml, type FixtureState, type PageRenderer } from './page.ts';

export function renderRecord(kind: string, id: string, variant: string | null): string {
  return `<!doctype html>
<html>
<head><title>Record</title></head>
<body>
  <h1>${escapeHtml(kind)} ${escapeHtml(id)}</h1>
  <button onclick="document.getElementById('state').textContent = 'archived'">${variant === 'renamed' ? 'Retire' : 'Archive'}</button>
  <output id="state" role="status" aria-label="Record state">open</output>
</body>
</html>`;
}

function renderCompanyForm(variant: string | null): string {
  const submit = variant === 'renamed' ? 'Save' : 'Create';
  return `<!doctype html>
<html>
<head><title>New company</title></head>
<body>
  <h1>New company</h1>
  <label for="company-name">Company name</label>
  <input id="company-name" />
  <button onclick="location.href = '/companies/' + encodeURIComponent(document.getElementById('company-name').value)">${submit}</button>
</body>
</html>`;
}

export function renderCompany(name: string): string {
  return `<!doctype html>
<html>
<head><title>Company</title></head>
<body>
  <h1>${escapeHtml(name)}</h1>
  <output id="state" role="status" aria-label="Company state">created</output>
  <a href="/companies/new">New company</a>
</body>
</html>`;
}

function renderSearch(query: string | null, searches: number): string {
  const results =
    query === null
      ? ''
      : `  <h2>Results for ${escapeHtml(query)}</h2>
  <p>${String(searches)} results in ${String(200 + ((searches * 137) % 700))}ms</p>
  <span role="status">${String(searches)}</span>
  <output role="status" aria-label="Search state">done</output>
`;
  return `<!doctype html>
<html>
<head><title>Search</title></head>
<body>
  <h1>Search</h1>
  <form action="/search" method="get">
    <label for="q">Query</label>
    <input id="q" name="q" />
    <button type="submit">Search</button>
  </form>
${results}</body>
</html>`;
}

function renderFeed(feedRequests: number): string {
  const items = [0, 1, 2].map(
    (offset) =>
      `<li><a href="/about">Offer ${String(((feedRequests + offset) % 97) + 1)} — ${String(
        1000 + ((feedRequests * 37 + offset * 13) % 9000),
      )} zl</a></li>`,
  );
  return `<!doctype html>
<html>
<head><title>Feed</title></head>
<body>
  <h1>Feed</h1>
  <button id="refresh" onclick="document.getElementById('mark').textContent = 'refreshed'">Refresh feed</button>
  <output id="mark" role="status" aria-label="Marker">idle</output>
  <ul>${items.join('')}</ul>
</body>
</html>`;
}

function renderTodos(todos: ReadonlySet<string>): string {
  const items = [...todos].map((todo) => `    <li>${todo}</li>`).join('\n');
  return `<!doctype html>
<html>
<head><title>Todos</title></head>
<body>
  <h1>Todos</h1>
  <label for="todo">New todo</label>
  <input id="todo" />
  <button id="add">Add</button>
  <output id="result" role="status" aria-label="Result"></output>
  <ul id="todos" aria-label="Todos">
${items}
  </ul>
  <script>
    document.getElementById('add').addEventListener('click', async () => {
      const response = await fetch('/api/todos', { method: 'POST', body: document.getElementById('todo').value });
      const todos = await response.json();
      document.getElementById('todos').replaceChildren(
        ...todos.map((todo) => Object.assign(document.createElement('li'), { textContent: todo })),
      );
      document.getElementById('result').textContent = 'added';
    });
  </script>
</body>
</html>`;
}

export const RECORD_PAGES: Record<string, PageRenderer> = {
  '/reminders': (_state, url) => `<!doctype html>
    <fieldset>
      <legend>Reminder</legend>
      <label>Name <input id="title"></label>
      <label>Frequency <select id="frequency"><option>Weekly</option><option>Daily</option></select></label>
      <button onclick="save()">Save</button>
    </fieldset>
    <output></output>
    <script>
      function save() {
        const result = document.querySelector('output');
        result.dataset.name = document.querySelector('#title').value;
        result.dataset.frequency = document.querySelector('#frequency').value;
        result.textContent = ${url.searchParams.has('receipt') ? "'Saved ' + result.dataset.name" : "'Saved'"};
      }
    </script>
    <ul><li data-testid="r1"><span>r1</span> <button onclick="document.querySelector('output').textContent='Deleted '+this.parentElement.dataset.testid; this.parentElement.remove()">Delete</button></li>
        <li data-testid="r2"><span>r2</span> <button onclick="document.querySelector('output').textContent='Deleted '+this.parentElement.dataset.testid; this.parentElement.remove()">Delete</button></li></ul>`,
  '/companies/new': (_state, url) => renderCompanyForm(url.searchParams.get('variant')),
  '/search': (state: FixtureState, url) => {
    const query = url.searchParams.get('q');
    if (query !== null) state.searches += 1;
    return renderSearch(query, state.searches);
  },
  '/feed': (state) => {
    state.feedRequests += 1;
    return renderFeed(state.feedRequests);
  },
  '/todos': (state) => renderTodos(state.todos),
};
