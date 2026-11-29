// Checks whether the recordings are good enough to build tests from.
//   npm run check-sessions
const fs = require('fs');
const path = require('path');

const DIR = path.resolve(process.env.REC_DIR || path.join(__dirname, '../recorded-sessions'));
const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith('.json')) : [];
if (!files.length) {
  console.log('No recordings yet.');
  process.exit(1);
}
const sessions = files
  .map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')))
  .sort((a, b) => a.order - b.order);

const norm = (r) => `${r.method} ${r.url.replace(/[a-f0-9]{24}/g, ':id')}`;
const all = new Set();
let problems = 0;
const warn = (m) => {
  problems += 1;
  console.log(`   ! ${m}`);
};

for (const s of sessions) {
  s.requests.forEach((r) => all.add(norm(r)));
  const forms = s.requests.filter((r) => r.data && Object.keys(r.data).length).length;
  console.log(`${s.session}: ${s.requests.length} requests, ${forms} with form data, ${Math.round(s.durationMs / 1000)} s`);
  if (s.requests.length < 5) warn('very short: fewer than 5 requests');
  if (!forms) warn('no form data, so it cannot be used for the "modify" technique');
  if (s.requests.some((r) => r.auth === 'TOKEN_FROM_OTHER_SESSION')) {
    warn('started while already logged in: use a new private window');
  }
  if (s.requests.some((r) => !r.response || r.response.status === 502)) warn('a request got no answer');
}

console.log('\nOverall');
if (sessions.length < 4) warn(`only ${sessions.length} session(s): aim for 4 to 6`);
for (const k of [
  'POST /api/auth/register',
  'POST /api/auth/login',
  'POST /api/posts',
  'PUT /api/posts/:id',
  'POST /api/comments',
  'DELETE /api/posts/:id',
  'DELETE /api/comments/:id',
]) {
  if (!all.has(k)) warn(`never recorded: ${k}`);
}
const canMix = sessions.some((a, i) =>
  sessions.some((b, j) => i < j && a.requests.some((r) => b.requests.some((q) => norm(r) === norm(q))))
);
if (!canMix) warn('no two sessions share a URL, so sessions cannot be mixed');
console.log(problems ? `\n${problems} thing(s) to look at.` : '\nAll good. The recordings are ready.');
