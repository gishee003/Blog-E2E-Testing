// Records what a person does on the blog as "user sessions".
//
//   browser -> this logger (:5000) -> blog API (:5001) -> MongoDB (blog_sessions)
//
// The logger only listens and forwards, so the application code is unchanged.
// Passwords and e-mail addresses are replaced by aliases before anything is
// written to disk, and tokens are never saved.
//
//   npm run record             start, keeping earlier recordings
//   npm run record -- --fresh  move earlier recordings aside, start empty
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const { MongoClient } = require('mongodb');

const ROOT = path.resolve(__dirname, '../..');
const DIR = path.resolve(process.env.REC_DIR || path.join(__dirname, '../recorded-sessions'));
const DB = process.env.REC_DB || 'blog_sessions';
const MONGO = `mongodb://127.0.0.1:27017/${DB}`;
const [WEB, LOGGER, API] = [3000, 5000, 5001];
const SECRET = crypto.randomBytes(32).toString('hex');
const children = [];
let session = null;
let closing = false;

const savedFiles = () =>
  fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith('.json')) : [];

// ------------------------------------------------------------------ aliases
// The same input always gets the same alias, also across sessions, so a replay
// can tell a right password from a wrong one. The salt stays on this computer.
function readSalt() {
  const file = path.join(__dirname, '.salt');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'));
  return fs.readFileSync(file, 'utf8');
}
const SALT = readSalt();
const secrets = new Map(); // real value -> alias, for scrubbing messages

function alias(kind, value) {
  const key = kind === 'email' ? value.trim().toLowerCase() : value;
  const h = crypto.createHmac('sha256', SALT).update(`${kind}:${key}`).digest('hex').slice(0, 10);
  const a = kind === 'email' ? `user_${h}@session.test` : `Pw_${h}`;
  secrets.set(value, a);
  secrets.set(key, a);
  return a;
}

function scrub(text) {
  let out = String(text);
  for (const [real, a] of secrets) if (real.length > 2) out = out.split(real).join(a);
  return out;
}

function maskBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    if (typeof v === 'string' && v && k === 'password') out[k] = alias('password', v);
    else if (typeof v === 'string' && v && k === 'email') out[k] = alias('email', v);
    else out[k] = v;
  }
  return out;
}

// ------------------------------------------------------------------ logger
function parse(buf) {
  if (!buf.length) return undefined;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return { _notJson: true };
  }
}

const idsOf = (b) =>
  (Array.isArray(b) ? b : [b])
    .map((x) => x && (x._id || x.id))
    .filter((x) => typeof x === 'string')
    .slice(0, 50);

function handle(req, res) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const s = session;
    let entry = null;
    if (req.method !== 'OPTIONS') { // OPTIONS is a browser check, not a user action
      if (s) {
        const token = (req.headers.authorization || '').replace(/^Bearer /, '');
        entry = {
          n: s.requests.length + 1,
          afterMs: Date.now() - s.t0,
          method: req.method,
          url: req.url,
          auth: token ? s.tokens.get(token) || 'TOKEN_FROM_OTHER_SESSION' : null,
          data: maskBody(parse(raw)) || null,
          response: null,
        };
        s.requests.push(entry);
        s.pending += 1;
      } else {
        console.log(`  !! NOT RECORDED (no session started): ${req.method} ${req.url}`);
      }
    }

    const headers = { ...req.headers, host: `127.0.0.1:${API}` };
    delete headers['if-none-match']; // always get a full answer instead of 304

    const finish = (status, hdrs, body) => {
      if (entry) {
        const json = parse(body);
        if (json && typeof json.token === 'string' && !s.tokens.has(json.token)) {
          s.tokens.set(json.token, `TOKEN_${s.tokens.size + 1}`);
        }
        entry.response = { status };
        if (json && json.message) entry.response.message = scrub(json.message);
        const ids = idsOf(json);
        if (ids.length) entry.response.ids = ids;
        if (json && json.token) entry.response.token = s.tokens.get(json.token);
        s.pending -= 1;
        console.log(`  [${s.name}] ${entry.n}. ${entry.method} ${entry.url} -> ${status}`);
      }
      if (!res.destroyed) {
        res.writeHead(status, hdrs);
        res.end(body);
      }
    };

    const up = http.request(
      { host: 'localhost', port: API, method: req.method, path: req.url, headers },
      (r) => {
        const out = [];
        r.on('data', (c) => out.push(c));
        r.on('end', () => finish(r.statusCode, r.headers, Buffer.concat(out)));
      }
    );
    up.on('error', () =>
      finish(
        502,
        { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
        Buffer.from('{"message":"Logger could not reach the API"}')
      )
    );
    up.end(raw);
  });
}

// ------------------------------------------------------------------ sessions
const fileOf = (name) => path.join(DIR, `${name}.json`);

function start(name) {
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(name)) {
    console.log('Use small letters, numbers and dashes, e.g.  start session-1');
    return;
  }
  if (fs.existsSync(fileOf(name))) {
    console.log(`"${name}" already exists. Choose another name.`);
    return;
  }
  session = { name, t0: Date.now(), requests: [], tokens: new Map(), pending: 0 };
  console.log(`\nRECORDING "${name}". Use the blog now. Type  stop  when finished.\n`);
}

async function stop() {
  if (!session) {
    console.log('No session is being recorded.');
    return;
  }
  for (let i = 0; i < 30 && session.pending; i += 1) await new Promise((r) => setTimeout(r, 100));
  const s = session;
  session = null;
  if (!s.requests.length) {
    console.log(`Nothing happened in "${s.name}", so nothing was saved.`);
    return;
  }
  fs.mkdirSync(DIR, { recursive: true });
  const record = {
    session: s.name,
    order: savedFiles().length + 1,
    recordedAt: new Date(s.t0).toISOString(),
    durationMs: Date.now() - s.t0,
    requests: s.requests,
  };
  fs.writeFileSync(fileOf(s.name), `${JSON.stringify(record, null, 2)}\n`);
  console.log(`\nSAVED "${s.name}" with ${s.requests.length} requests.`);
  console.log('Close that browser window before the next session.\n');
}

// ------------------------------------------------------------------ start-up
const portFree = (port) =>
  new Promise((ok) => {
    const c = net.connect(port, 'localhost');
    c.on('connect', () => {
      c.destroy();
      ok(false);
    });
    c.on('error', () => ok(true));
  });

async function waitFor(port, what) {
  for (let i = 0; i < 120; i += 1) {
    if (!(await portFree(port))) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${what} did not start`);
}

function run(args, opts) {
  const c = spawn(process.execPath, args, { stdio: 'ignore', ...opts });
  c.on('exit', (code) => {
    if (closing) return;
    console.log(`A server stopped unexpectedly (${code}).`);
    quit(1);
  });
  children.push(c);
}

async function quit(code = 0) {
  if (closing) return;
  closing = true;
  if (session) await stop();
  children.forEach((c) => c.kill());
  process.exit(code);
}

async function command(line) {
  const [cmd, name] = line.trim().split(/\s+/);
  if (cmd === 'start') {
    if (session) console.log(`"${session.name}" is still recording. Type  stop  first.`);
    else start(name || '');
  } else if (cmd === 'stop') await stop();
  else if (cmd === 'list') console.log(savedFiles().join('\n') || 'none');
  else if (cmd === 'quit') await quit();
  else if (cmd) console.log('Commands: start <name>, stop, list, quit');
}

async function main() {
  for (const p of [WEB, LOGGER, API]) {
    if (!(await portFree(p))) {
      throw new Error(`Port ${p} is in use. Close the other program using it and try again.`);
    }
  }
  const client = new MongoClient(MONGO, { serverSelectionTimeoutMS: 4000 });
  await client.connect().catch(() => {
    throw new Error('MongoDB is not running. Start the MongoDB service first.');
  });

  const existing = savedFiles();
  const fresh = process.argv.includes('--fresh');
  if (fresh && existing.length) {
    const old = `${DIR}-old-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.renameSync(DIR, old);
    console.log(`Earlier recordings were moved to ${old}`);
  }
  // Sessions build on each other, so the database is emptied only when there
  // are no recordings that depend on it.
  if (fresh || !existing.length) {
    const d = client.db();
    for (const c of await d.listCollections().toArray()) await d.collection(c.name).deleteMany({});
  }
  await client.close();

  const build = path.join(ROOT, 'app/blog-client/build');
  if (!fs.existsSync(path.join(build, 'index.html'))) {
    console.log('Building the website (first time only)...');
    const r = spawnSync('npm run build', {
      cwd: path.join(ROOT, 'app/blog-client'),
      stdio: 'inherit',
      shell: true,
    });
    if (r.status) throw new Error('The build failed.');
  }

  run(['server.js'], {
    cwd: path.join(ROOT, 'app'),
    env: { ...process.env, PORT: String(API), MONGO_URI: MONGO, JWT_SECRET: SECRET },
  });
  run([
    path.join(ROOT, 'e2e-tests/node_modules/serve/build/main.js'),
    '-s', build, '-l', String(WEB), '--no-request-logging',
  ]);
  await Promise.all([waitFor(API, 'The API'), waitFor(WEB, 'The website')]);

  http.createServer(handle).listen(LOGGER, () => {
    console.log(`
Logger is ready. Website: http://localhost:${WEB}
Saved sessions so far: ${savedFiles().length}

  start session-1   begin a session
  stop              end it and save
  list              show saved sessions
  quit              close everything
`);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let queue = Promise.resolve();
    rl.on('line', (line) => {
      queue = queue.then(() => command(line));
    });
    rl.on('SIGINT', () => quit());
    rl.on('close', () => {
      queue = queue.then(() => quit());
    });
  });
  process.on('SIGINT', () => quit());
}

main().catch((e) => {
  console.error(`\nCould not start: ${e.message}`);
  closing = true;
  children.forEach((c) => c.kill());
  process.exit(1);
});
