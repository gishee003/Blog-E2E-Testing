// User-session data based tests in the browser.
//
// The recorded sessions are replayed through the pages, using the recorded
// form values: first as recorded, then with the network failing, the login
// token removed, or a form value removed at a chosen point.
const { test, expect } = require('@playwright/test');
const { apiContext } = require('../utils/api');
const { clearAll, db } = require('../utils/db');
const { clearToken, getToken } = require('../utils/session');
const { sessions, Replay, key } = require('../utils/user-sessions');

const NETWORK_MSG = 'Network error: could not reach the server. Please try again.';
const byName = (n) => sessions.find((s) => s.name === n);
const ACTIONS = new Set([
  'POST /api/auth/register', 'POST /api/auth/login', 'POST /api/posts', 'PUT /api/posts/:id',
  'POST /api/comments', 'DELETE /api/posts/:id', 'DELETE /api/comments/:id',
]);

let api;
let replay;
test.beforeEach(async () => {
  await clearAll();
  api = await apiContext();
  replay = new Replay(api);
});
test.afterEach(async () => api.dispose());

const count = async (c, q = {}) => (await db()).collection(c).countDocuments(q);

// Opens the right page, fills in the recorded values and returns the button.
async function prepare(page, r, change = {}) {
  const q = replay.resolve(r);
  const d = { ...q.data, ...change };
  const k = key(r);
  const id = (q.url.match(/[a-f0-9]{24}/) || [])[0];
  if (k.endsWith('/register') || k.endsWith('/login')) {
    const register = k.endsWith('/register');
    await page.goto(register ? '/register' : '/login');
    if (register) await page.getByPlaceholder('Username').fill(d.username);
    await page.getByPlaceholder('Email').fill(d.email);
    await page.getByPlaceholder('Password').fill(d.password);
    return page.getByRole('button', { name: register ? 'Register' : 'Login' });
  }
  if (k === 'POST /api/posts' || k === 'PUT /api/posts/:id') {
    const edit = k.startsWith('PUT');
    await page.goto(edit ? `/posts/${id}/edit` : '/posts/new');
    if (edit) await expect(page.getByLabel('Title')).not.toHaveValue('');
    await page.getByLabel('Title').fill(d.title);
    await page.getByLabel('Body').fill(d.body);
    return page.getByRole('button', { name: edit ? 'Save changes' : 'Publish' });
  }
  if (k === 'POST /api/comments') {
    await page.goto(`/posts/${d.postId}`);
    await page.getByLabel('Comment').fill(d.text);
    return page.getByRole('button', { name: 'Add comment' });
  }
  if (k === 'DELETE /api/posts/:id') {
    await page.goto(`/posts/${id}`);
    return page.getByTestId('post-delete');
  }
  // A comment is deleted on its post's page, which the user already has open.
  return page.getByTestId('comment-delete').first();
}

// Does one recorded action in the browser and waits for the server's answer.
async function act(page, r) {
  const button = await prepare(page, r);
  const q = replay.resolve(r);
  const expected = await replay.expected(q, r.auth ? replay.token : null, replay.me);
  const [res] = await Promise.all([
    page.waitForResponse((x) => x.url().endsWith(q.url) && x.request().method() === q.method),
    button.click(),
  ]);
  const ok = res.status() < 300;
  if (ok && key(r).endsWith('/login')) {
    // Same account through the API, so that the replay knows who is logged in.
    await replay.send(r);
    await page.waitForURL((u) => u.pathname === '/');
  } else if (ok && key(r).endsWith('/register')) {
    replay.passwords.set(q.data.email, q.data.password);
    await page.waitForURL('**/login');
  } else if (ok && key(r) === 'POST /api/posts') {
    await page.waitForURL(/\/posts\/[a-f0-9]{24}$/);
    replay.ids.set(r.response.ids[0], page.url().split('/').pop());
  } else if (ok && key(r).startsWith('PUT')) {
    await page.waitForURL(/\/posts\/[a-f0-9]{24}$/);
  } else if (ok && key(r) === 'POST /api/comments') {
    const saved = await (await db()).collection('comments').find().sort({ _id: -1 }).limit(1).next();
    replay.ids.set(r.response.ids[0], String(saved._id));
    await expect(page.getByTestId('comment').filter({ hasText: r.data.text })).toBeVisible();
  }
  return { status: res.status(), expected, label: `${q.method} ${q.url}` };
}

// Runs the earlier sessions through the API, then this session's actions up to
// (not including) the given one in the browser.
async function replayUntil(page, s, wanted) {
  page.on('dialog', (d) => d.accept());
  await replay.upTo(s.order);
  for (const r of s.requests) {
    if (key(r) === wanted && r.response.status < 400) return r;
    if (ACTIONS.has(key(r))) await act(page, r);
  }
  throw new Error(`${s.name} has no successful ${wanted}`);
}

test.describe('User sessions in the browser: direct reuse', () => {
  sessions.forEach((s, n) => {
    test(`TC-UIR-0${n + 1} replay ${s.name} through the pages`, async ({ page }) => {
      page.on('dialog', (d) => d.accept());
      await replay.upTo(s.order);
      await page.goto('/');
      await expect(page.getByRole('heading', { name: 'Blog Posts' })).toBeVisible();
      for (const r of s.requests) {
        if (ACTIONS.has(key(r))) {
          const out = await act(page, r);
          expect.soft(out.expected, `${out.label}: got ${out.status}, correct is ${out.expected.join(' or ')}`).toContain(out.status);
        } else if (key(r) === 'GET /api/posts/:id' && !page.url().includes(replay.real(r.url).split('/').pop())) {
          await page.goto(replay.real(r.url).replace('/api', ''));
          await expect(page.getByTestId('post-title')).toBeVisible();
        }
      }
    });
  });
});

test.describe('User sessions in the browser: network failures', () => {
  const only = (method, action) => (route) => (route.request().method() === method ? action(route) : route.continue());
  const broken = (route) => route.abort('connectionrefused');
  const unavailable = (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: '{"message":"Service unavailable"}',
    });

  test('TC-UIN-01 session-1: connection lost while registering', async ({ page }) => {
    const r = await replayUntil(page, byName('session-1'), 'POST /api/auth/register');
    const button = await prepare(page, r);
    await page.route('**/api/auth/register', only('POST', broken));
    const [dialog] = await Promise.all([page.waitForEvent('dialog'), button.click()]);
    expect(dialog.message()).toBe('Registration failed');
    await expect(page).toHaveURL(/\/register$/);
    expect(await count('users')).toBe(0);
  });

  test('TC-UIN-02 session-1: connection lost while publishing, then restored', async ({ page }) => {
    const r = await replayUntil(page, byName('session-1'), 'POST /api/posts');
    const button = await prepare(page, r);
    await page.route('**/api/posts', only('POST', broken));
    await button.click();
    await expect(page.getByTestId('form-error')).toHaveText(NETWORK_MSG);
    await expect(page.getByLabel('Title')).toHaveValue(r.data.title);
    expect(await count('posts')).toBe(0);
    await page.unroute('**/api/posts');
    await button.click();
    await expect(page.getByTestId('post-title')).toHaveText(r.data.title);
    expect(await count('posts')).toBe(1);
  });

  test('TC-UIN-03 session-2: server unavailable (503) while commenting, then restored', async ({ page }) => {
    const r = await replayUntil(page, byName('session-2'), 'POST /api/comments');
    const button = await prepare(page, r);
    await page.route('**/api/comments', only('POST', unavailable));
    await button.click();
    await expect(page.getByTestId('comment-error')).toHaveText('Service unavailable');
    await expect(page.getByLabel('Comment')).toHaveValue(r.data.text);
    expect(await count('comments')).toBe(0);
    await page.unroute('**/api/comments');
    await button.click();
    await expect(page.getByTestId('comment')).toHaveCount(1);
    expect(await count('comments')).toBe(1);
  });

  test('TC-UIN-04 session-3: browser offline while saving an edit, then online', async ({ page, context }) => {
    const r = await replayUntil(page, byName('session-3'), 'PUT /api/posts/:id');
    const button = await prepare(page, r);
    await context.setOffline(true);
    await button.click();
    await expect(page.getByTestId('form-error')).toHaveText(NETWORK_MSG);
    await expect(page.getByLabel('Body')).toHaveValue(r.data.body);
    expect(await count('posts', { body: r.data.body })).toBe(0);
    await context.setOffline(false);
    await button.click();
    await expect(page.getByTestId('post-body')).toHaveText(r.data.body);
    expect(await count('posts', { body: r.data.body })).toBe(1);
  });

  test('TC-UIN-05 session-4: the list of posts cannot be loaded', async ({ page }) => {
    await replay.upTo(byName('session-4').order);
    await page.route('**/api/posts', broken);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Blog Posts' })).toBeVisible();
    await expect(page.getByText(/error|could not|unable|failed|try again/i), 'a visible error message').toBeVisible();
  });

  test('TC-UIN-06 session-4: the opened post cannot be loaded', async ({ page }) => {
    const s = byName('session-4');
    await replay.upTo(s.order);
    const r = s.requests.find((x) => key(x) === 'GET /api/posts/:id');
    await page.route(`**${replay.real(r.url)}`, broken);
    await page.goto(replay.real(r.url).replace('/api', ''));
    await expect(page.getByTestId('post-error')).toHaveText(NETWORK_MSG);
  });

  test('TC-UIN-07 session-6: connection lost during login', async ({ page }) => {
    const r = await replayUntil(page, byName('session-6'), 'POST /api/auth/login');
    const button = await prepare(page, r);
    await page.route('**/api/auth/login', only('POST', broken));
    const [dialog] = await Promise.all([page.waitForEvent('dialog'), button.click()]);
    expect(dialog.message()).toBe('Login failed');
    expect(await getToken(page)).toBeNull();
  });

  test('TC-UIN-08 session-6: slow server while publishing saves one post', async ({ page }) => {
    const r = await replayUntil(page, byName('session-6'), 'POST /api/posts');
    const button = await prepare(page, r);
    await page.route('**/api/posts', only('POST', async (route) => {
      await new Promise((done) => setTimeout(done, 2000));
      await route.continue();
    }));
    await button.click();
    await expect(page.getByRole('button', { name: /Saving/ })).toBeDisabled();
    await expect(page.getByTestId('post-title')).toHaveText(r.data.title, { timeout: 10_000 });
    expect(await count('posts', { title: r.data.title })).toBe(1);
  });
});

test.describe('User sessions in the browser: unauthorized access', () => {
  const cases = [
    ['session-1', 'POST /api/posts', 'form-error'],
    ['session-2', 'POST /api/comments', 'comment-error'],
    ['session-3', 'PUT /api/posts/:id', 'form-error'],
  ];
  cases.forEach(([name, wanted, errorId], n) => {
    test(`TC-UIU-0${n + 1} ${name}: token removed just before ${wanted}`, async ({ page }) => {
      const r = await replayUntil(page, byName(name), wanted);
      const button = await prepare(page, r);
      const d = await db();
      const all = async () => JSON.stringify([await d.collection('posts').find().toArray(), await d.collection('comments').find().toArray()]);
      const before = await all();
      await clearToken(page);
      const [res] = await Promise.all([
        page.waitForResponse((x) => x.request().method() === r.method && x.url().includes('/api/')),
        button.click(),
      ]);
      expect(res.status()).toBe(401);
      await expect(page.getByTestId(errorId)).toHaveText('Not authorized, no token');
      expect(await all(), 'nothing changed').toBe(before);
    });
  });
});

test.describe('User sessions in the browser: form errors', () => {
  const cases = [
    ['session-1', 'POST /api/auth/register', 'email', 'Email'],
    ['session-1', 'POST /api/posts', 'title', 'Title'],
    ['session-2', 'POST /api/comments', 'text', 'Comment'],
    ['session-3', 'PUT /api/posts/:id', 'body', 'Body'],
  ];
  cases.forEach(([name, wanted, field, label], n) => {
    test(`TC-UIF-0${n + 1} ${name}: ${wanted} with ${field} removed is stopped by the form`, async ({ page }) => {
      const r = await replayUntil(page, byName(name), wanted);
      const button = await prepare(page, r, { [field]: '' });
      let sent = 0;
      page.on('request', (x) => { if (x.method() === r.method && x.url().includes('/api/')) sent += 1; });
      await button.click();
      const input = field === 'email' ? page.getByPlaceholder(label) : page.getByLabel(label);
      expect(await input.evaluate((el) => el.validity.valueMissing)).toBe(true);
      expect(sent).toBe(0);
    });
  });

  test('TC-UIF-05 session-5: the recorded title of only spaces is refused with a clear message', async ({ page }) => {
    page.on('dialog', (d) => d.accept());
    const s = byName('session-5');
    await replay.upTo(s.order);
    const posts = await count('posts');
    const bad = s.requests.find((x) => key(x) === 'POST /api/posts');
    for (const r of s.requests) {
      if (r === bad) break;
      if (ACTIONS.has(key(r))) await act(page, r);
    }
    const out = await act(page, bad);
    await expect(page.getByTestId('form-error')).toBeVisible();
    await expect(page.getByLabel('Title')).toHaveValue(bad.data.title);
    expect(await count('posts')).toBe(posts);
    expect(out.status, 'a user mistake is 400, not a server error').toBe(400);
  });
});
