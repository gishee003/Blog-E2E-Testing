// User-session data based tests at the HTTP level.
//
// Test cases are built from the recorded sessions with the three techniques of
// Elbaum et al.: (1) direct reuse, (2) mixing sessions, (3) replay with
// targeted modifications. Unauthorized access and form errors are covered by
// targeted modifications of the token and of the form values.
const { test, expect } = require('@playwright/test');
const { apiContext } = require('../../utils/api');
const { clearAll, db } = require('../../utils/db');
const { sessions, Replay, mixes, modifications, ruleBreaks, key } = require('../../utils/user-sessions');

const SEED = 731;
const two = (n) => String(n).padStart(2, '0');
let api;
let replay;

test.beforeEach(async () => {
  await clearAll();
  api = await apiContext();
  replay = new Replay(api);
});
test.afterEach(async () => api.dispose());

const check = (r, note = '') =>
  expect.soft(r.expected, `${note}${r.label}: got ${r.status}, correct is ${r.expected.join(' or ')}`).toContain(r.status);

// Everything stored, to prove that a rejected request changed nothing.
async function snapshot() {
  const d = await db();
  const out = {};
  for (const c of ['users', 'posts', 'comments']) out[c] = await d.collection(c).find().sort({ _id: 1 }).toArray();
  return JSON.stringify(out);
}

// What an accepted write must have left in the database.
async function checkStored(r, me) {
  if (r.status !== 201 && !(r.q.method === 'PUT' && r.status === 200)) return;
  const d = await db();
  const { ObjectId } = require('mongodb');
  const id = new ObjectId(r.body._id || r.body.id);
  if (r.q.url.endsWith('/register')) {
    const u = await d.collection('users').findOne({ _id: id });
    expect.soft(u.email).toBe(r.q.data.email);
    expect.soft(u.password, 'password is hashed').not.toBe(r.q.data.password);
  } else if (r.q.url.includes('/posts')) {
    const p = await d.collection('posts').findOne({ _id: id });
    expect.soft(p.title).toBe(r.q.data.title.trim());
    expect.soft(p.body).toBe(r.q.data.body);
    expect.soft(String(p.author)).toBe(me);
  } else if (r.q.url.includes('/comments')) {
    const c = await d.collection('comments').findOne({ _id: id });
    expect.soft(c.text).toBe(r.q.data.text);
    expect.soft(String(c.post)).toBe(r.q.data.postId);
    expect.soft(String(c.author)).toBe(me);
  }
}

test.describe('User sessions 1: direct reuse', () => {
  sessions.forEach((s, n) => {
    test(`TC-USR-${two(n + 1)} replay ${s.name} as recorded`, async () => {
      await replay.upTo(s.order);
      for (const r of s.requests) {
        const out = await replay.send(r);
        check(out);
        if (out.recorded < 500) expect.soft(out.status, `${out.label}: same as recorded`).toBe(out.recorded);
        await checkStored(out, replay.me);
      }
    });
  });
});

test.describe('User sessions 2: mixed sessions', () => {
  mixes(SEED).forEach((m, n) => {
    const name = m.b
      ? `${m.a.name} requests 1-${m.i}, then ${m.b.name} after request ${m.j}`
      : `${m.a.name} (no session shares the URL, reused directly)`;
    test(`TC-USX-${two(n + 1)} ${name}`, async () => {
      await replay.upTo(Infinity); // the site as it was after all sessions
      for (const r of m.requests) check(await replay.send(r));
    });
  });
});

test.describe('User sessions 3: one random character deleted', () => {
  modifications(SEED).forEach((m, n) => {
    test(`TC-USM-${two(n + 1)} ${m.s.name} request ${m.index + 1}, ${m.key}: ${m.what}`, async () => {
      await replay.upTo(m.s.order);
      for (const [i, r] of m.s.requests.entries()) {
        if (i === m.index) {
          const out = await replay.send({ ...r, data: m.data });
          check(out, 'modified request, ');
          await checkStored(out, replay.me);
        } else {
          // The rest of the session may answer differently now, but a request
          // that worked when recorded must not crash the server.
          const out = await replay.send(r);
          if (out.recorded < 500) expect.soft(out.status, `${out.label}: server error`).toBeLessThan(500);
        }
      }
    });
  });
});

test.describe('User sessions 3: form errors', () => {
  ruleBreaks().forEach((m, n) => {
    test(`TC-USF-${two(n + 1)} ${m.s.name}, ${m.key}: ${m.what}`, async () => {
      await replay.upTo(m.s.order);
      for (const r of m.s.requests.slice(0, m.index)) await replay.send(r);
      const before = await snapshot();
      check(await replay.send({ ...m.s.requests[m.index], data: m.data }));
      expect.soft(await snapshot(), 'nothing is saved').toBe(before);
    });
  });
});

test.describe('User sessions 3: unauthorized access', () => {
  const isProtected = (r) => r.auth && (r.method !== 'GET' || r.url.endsWith('/users/me'));
  const withProtected = sessions.filter((s) => s.requests.some(isProtected));

  withProtected.forEach((s, n) => {
    test(`TC-USU-${two(n + 1)} ${s.name}: protected requests without the token`, async () => {
      await replay.upTo(s.order + 1);
      const before = await snapshot();
      for (const r of s.requests.filter(isProtected)) {
        const out = await replay.send(r, { token: null, me: null });
        expect.soft(out.status, out.label).toBe(401);
      }
      expect(await snapshot(), 'nothing changed').toBe(before);
    });
  });

  const ownerOnly = (r) => r.auth && ['PUT', 'DELETE'].includes(r.method);
  sessions.filter((s) => s.requests.some(ownerOnly)).forEach((s, n) => {
    test(`TC-USU-${two(withProtected.length + n + 1)} ${s.name}: edit/delete with the other user's token`, async () => {
      await replay.upTo(s.order + 1);
      const mine = s.requests.find((r) => key(r).endsWith('/login') && r.response.status === 200).data.email;
      const other = [...replay.tokens].find(([email]) => email !== mine)[1];
      const before = await snapshot();
      for (const r of s.requests.filter(ownerOnly)) {
        const out = await replay.send(r, { token: other.token, me: other.id });
        expect.soft(out.status, out.label).toBe(403);
      }
      expect(await snapshot(), 'nothing changed').toBe(before);
    });
  });
});
