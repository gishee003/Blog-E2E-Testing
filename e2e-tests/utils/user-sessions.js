// User-session data based testing: loads the recorded sessions and replays them.
//
// A session u is a list of requests r1..rn; a request is a method, a URL and
// name-value pairs. Ids created during recording do not exist in a fresh
// database, so a Replay maps each recorded id to the id created on replay.
const fs = require('fs');
const path = require('path');
const { db, oid } = require('./db');

const DIR = path.join(__dirname, '../recorded-sessions');
const sessions = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')))
  .sort((a, b) => a.order - b.order)
  .map((s) => ({ name: s.session, order: s.order, requests: s.requests }));

const ID = /[a-f0-9]{24}/g;
const key = (r) => `${r.method} ${r.url.replace(ID, ':id')}`;
const blank = (v) => typeof v !== 'string' || v.trim() === '';
const copy = (x) => JSON.parse(JSON.stringify(x));

// Fixed seed: the "random" choices are the same on every run.
function random(seed) {
  let a = seed;
  return (n) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

class Replay {
  constructor(api) {
    this.api = api;
    this.ids = new Map(); // recorded id -> id in this replay
    this.token = null; // like the website, only login stores a token
    this.me = null; // id of the logged-in user
    this.tokens = new Map(); // e-mail -> token of that user
    this.passwords = new Map(); // e-mail -> password used at registration
  }

  // A new visitor: nobody is logged in, but known ids stay known.
  newVisit() {
    this.token = null;
    this.me = null;
  }

  real(text) {
    return String(text).replace(ID, (id) => this.ids.get(id) || id);
  }

  resolve(r) {
    const data = r.data ? copy(r.data) : undefined;
    if (data && typeof data.postId === 'string') data.postId = this.real(data.postId);
    return { method: r.method, url: this.real(r.url), data };
  }

  // The correct status codes for a request, worked out from the rules of the
  // application and the current database, not from what was recorded.
  async expected(q, token, me) {
    const d = q.data || {};
    const c = async (name) => (await db()).collection(name);
    const id = (q.url.match(/[a-f0-9]{24}/) || [])[0];
    const find = async (name, x) => (x ? (await c(name)).findOne({ _id: oid(x) }) : null);
    const [, what, part] = q.url.replace(/^\/api/, '').split('/');

    if (what === 'auth' && part === 'register') {
      if (blank(d.username) || blank(d.email) || blank(d.password)) return [400];
      if (!/^[^\s@]+@[^\s@]+$/.test(d.email.trim())) return [400];
      const taken = await (await c('users')).findOne({
        $or: [{ email: d.email.trim().toLowerCase() }, { username: d.username.trim() }],
      });
      return taken ? [400, 409] : [201];
    }
    if (what === 'auth' && part === 'login') {
      if (blank(d.email) || blank(d.password)) return [400, 401];
      return this.passwords.get(d.email) === d.password ? [200] : [401];
    }
    if (what === 'users' && part === 'me') return token ? [200] : [401];
    if (q.method === 'GET' && what === 'posts' && part) return (await find('posts', id)) ? [200] : [404];
    if (q.method === 'GET') return [200];
    if (!token) return [401];
    if (q.method === 'POST' && what === 'posts') return blank(d.title) || blank(d.body) ? [400] : [201];
    if (q.method === 'POST' && what === 'comments') {
      if (!/^[a-f0-9]{24}$/.test(d.postId || '')) return [400, 404];
      if (blank(d.text)) return [400];
      return (await find('posts', d.postId)) ? [201] : [404];
    }
    const doc = await find(what, id);
    if (!doc) return [404];
    if (String(doc.author) !== me) return [403];
    if (q.method === 'PUT') {
      return ['title', 'body'].some((f) => f in d && blank(d[f])) ? [400] : [200];
    }
    return [200]; // DELETE of one's own record
  }

  // Sends one recorded request and returns what happened.
  async send(r, opts = {}) {
    const q = this.resolve(r);
    const token = 'token' in opts ? opts.token : r.auth ? this.token : null;
    const me = 'me' in opts ? opts.me : this.me;
    const expected = await this.expected(q, token, me);
    const res = await this.api.fetch(q.url.replace(/^\/api\//, ''), {
      method: q.method,
      data: q.data,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const body = await res.json().catch(() => null);
    this.learn(r, q, res.status(), body);
    return { q, label: `${q.method} ${q.url}`, status: res.status(), body, expected, recorded: r.response.status };
  }

  learn(r, q, status, body) {
    if (status >= 300 || !body || Array.isArray(body)) return;
    const recorded = r.response.ids;
    const actual = body._id || body.id;
    if (recorded && recorded.length === 1 && actual) this.ids.set(recorded[0], actual);
    if (q.url.endsWith('/auth/register')) {
      this.passwords.set(q.data.email, q.data.password);
      this.tokens.set(q.data.email, { token: body.token, id: body.id });
    }
    if (q.url.endsWith('/auth/login')) {
      this.token = body.token;
      this.me = body.id;
      this.tokens.set(q.data.email, { token: body.token, id: body.id });
    }
  }

  async session(s) {
    this.newVisit();
    for (const r of s.requests) await this.send(r);
  }

  // Sessions build on each other: session 3 edits the post made in session 1.
  async upTo(order) {
    for (const s of sessions) if (s.order < order) await this.session(s);
    this.newVisit();
  }
}

// --------------------------------------------------- technique 2: mix sessions
function mixes(seed) {
  const pick = random(seed);
  return sessions.map((a) => {
    const i = pick(a.requests.length);
    const others = sessions.filter((b) => b !== a);
    while (others.length) {
      const [b] = others.splice(pick(others.length), 1);
      const j = b.requests.findIndex((r) => key(r) === key(a.requests[i]));
      if (j >= 0) {
        return { a, b, i: i + 1, j: j + 1, requests: [...a.requests.slice(0, i + 1), ...b.requests.slice(j + 1)] };
      }
    }
    return { a, b: null, i: i + 1, j: 0, requests: a.requests }; // direct reuse
  });
}

// ---------------------------------------- technique 3: modify form values
function modifications(seed) {
  const pick = random(seed);
  const cut = (v) => {
    const k = pick(v.length);
    return v.slice(0, k) + v.slice(k + 1);
  };
  const out = [];
  for (const s of sessions) {
    s.requests.forEach((r, index) => {
      if (!r.data) return;
      const names = Object.keys(r.data);
      for (const n of names) {
        out.push({ s, index, what: n, data: { ...r.data, [n]: cut(r.data[n]) }, key: key(r) });
      }
      const all = {};
      for (const n of names) all[n] = cut(r.data[n]);
      out.push({ s, index, what: 'all fields', data: all, key: key(r) });
    });
  }
  return out;
}

// Targeted modifications that break a rule of the recorded form. Each form
// field is used once, from the first successful request that contains it.
function ruleBreaks() {
  const out = [];
  const seen = new Set();
  for (const s of sessions) {
    s.requests.forEach((r, index) => {
      if (!r.data || r.response.status >= 400) return;
      for (const n of Object.keys(r.data)) {
        const k = `${key(r)} ${n}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ s, index, key: key(r), what: `${n} empty`, data: { ...r.data, [n]: '' } });
        if (n === 'email' && key(r).endsWith('register')) {
          out.push({ s, index, key: key(r), what: 'email without @', data: { ...r.data, email: r.data.email.replace('@', '') } });
        }
      }
    });
  }
  return out;
}

module.exports = { sessions, Replay, mixes, modifications, ruleBreaks, key };
