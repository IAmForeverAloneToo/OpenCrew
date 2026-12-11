// A pre-release code review of eight small services: about 30 files and
// 9,000 lines of plain JavaScript, with eight planted correctness bugs, one
// per service. Nothing in the logs or a stack trace points at them: each one
// is found only by reading the code with judgement (a unit mix-up, an
// off-by-one, an assignment in a condition). Many files hold code that looks
// suspicious but is correct. It measures whether splitting a large reading
// job across a crew pays off against one session reading everything.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRng } from '../lib/rng.mjs';

const SERVICES = {
  auth: ['session', 'tokens', 'password-policy', 'audit'],
  billing: ['proration', 'invoices', 'tax', 'currency'],
  orders: ['pagination', 'orders', 'status', 'export'],
  inventory: ['reserve', 'stock', 'warehouses', 'sync'],
  search: ['query', 'ranking', 'synonyms', 'facets'],
  notifications: ['dedupe', 'templates', 'channels', 'schedule'],
  reports: ['daily', 'aggregates', 'csv', 'charts'],
  users: ['permissions', 'profiles', 'teams', 'invites'],
};

const ENTITIES = ['account', 'order', 'invoice', 'item', 'customer', 'shipment', 'ticket', 'coupon', 'refund', 'batch', 'device', 'plan'];
const TEXT = ['name', 'status', 'region', 'currency', 'note', 'ownerId', 'channel', 'source'];
const NUMBERS = ['amountCents', 'priority', 'quantity', 'version', 'weightGrams', 'retries'];
const LISTS = ['tags', 'items', 'labels', 'lines'];
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

// Correct code in a few common shapes. Some of it looks like the planted bugs
// (time in milliseconds, SQL, sets, page maths, roles) so that a pattern
// search alone cannot tell the real bug from the rest.
const TEMPLATES = [
  (r, e, f) => `export function validate${cap(e)}(input) {
  const errors = [];
  if (!input || typeof input !== 'object') return ['${e} must be an object'];
  if (typeof input.${f.text} !== 'string' || input.${f.text}.trim() === '') errors.push('${f.text} is required');
  if (input.${f.number} !== undefined && !Number.isInteger(input.${f.number})) errors.push('${f.number} must be a whole number');
  if (input.${f.list} !== undefined && !Array.isArray(input.${f.list})) errors.push('${f.list} must be a list');
  return errors;
}`,
  (r, e, f) => `export function to${cap(e)}Dto(row) {
  return {
    id: String(row.id),
    ${f.text}: row.${f.text} ?? null,
    ${f.number}: row.${f.number} ?? 0,
    createdAt: new Date(row.created_at).toISOString(),
  };
}`,
  (r, e, f) => `export function group${cap(e)}sBy${cap(f.text)}(list) {
  const groups = new Map();
  for (const entry of list) {
    const key = entry.${f.text} ?? 'unknown';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return groups;
}`,
  (r, e) => `export function sum${cap(e)}Cents(list) {
  let total = 0;
  for (let i = 0; i < list.length; i++) total += list[i].amountCents;
  return total;
}`,
  (r, e) => `// Entries live for ttlMs milliseconds; Date.now() is milliseconds too.
export function create${cap(e)}Cache(ttlMs = ${r.int(2, 9) * 1000}) {
  const entries = new Map();
  return {
    get(key) {
      const hit = entries.get(key);
      if (!hit || hit.expiresAt <= Date.now()) return undefined;
      return hit.value;
    },
    set(key, value) {
      entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
  };
}`,
  (r, e, f) => `export async function find${cap(e)}sBy${cap(f.text)}(db, value, limit = ${r.int(2, 9) * 10}) {
  return db.all('SELECT * FROM ${e}s WHERE ${f.text} = ? ORDER BY created_at DESC LIMIT ?', [value, limit]);
}`,
  (r, e) => `export function unique${cap(e)}Ids(list) {
  // Ids are strings, so the set compares them by value.
  return [...new Set(list.map(entry => String(entry.id)))];
}`,
  (r, e) => `// page starts at 1 here; the slice below is for page numbers from 1.
export function page${cap(e)}s(list, page = 1, size = ${r.int(2, 5) * 10}) {
  const start = (page - 1) * size;
  return list.slice(start, start + size);
}`,
  (r, e) => `export function can${cap(e)}BeEdited(user, record) {
  if (user.role === 'admin') return true;
  return record.ownerId === user.id && record.status !== 'locked';
}`,
  (r, e, f) => `export function format${cap(e)}Line(record) {
  const amount = (record.amountCents / 100).toFixed(2);
  return \`\${record.id} \${record.${f.text} ?? '-'} \${amount} \${record.currency ?? 'EUR'}\`;
}`,
  (r, e) => `export async function retry${cap(e)}Write(write, attempts = ${r.int(3, 5)}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await write();
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 2 ** attempt * 50));
    }
  }
  throw lastError;
}`,
  (r, e) => `export function ${e}DayKey(date) {
  // Daily buckets are UTC days.
  return date.toISOString().slice(0, 10);
}`,
  (r, e, f) => `export function sort${cap(e)}sBy${cap(f.number)}(list) {
  return [...list].sort((a, b) => (a.${f.number} ?? 0) - (b.${f.number} ?? 0));
}`,
  (r, e) => `// Splits a total into n shares that add up exactly; the first shares take the remainder.
export function allocate${cap(e)}Cents(totalCents, n) {
  if (!Number.isInteger(totalCents) || !Number.isInteger(n) || n <= 0) throw new RangeError('bad allocation');
  const base = Math.floor(totalCents / n);
  const remainder = totalCents - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < remainder ? 1 : 0));
}`,
  (r, e) => `export function parse${cap(e)}CsvLine(line) {
  const cells = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { current += '"'; i++; }
      else if (ch === '"') quoted = false;
      else current += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { cells.push(current); current = ''; }
    else current += ch;
  }
  cells.push(current);
  return cells;
}`,
  (r, e) => `// Every UTC day from start to end, both included.
export function ${e}DaysBetween(start, end) {
  const days = [];
  const day = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  while (day <= end) {
    days.push(day.toISOString().slice(0, 10));
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return days;
}`,
  (r, e, f) => `export function create${cap(e)}Repository(db) {
  return {
    async get(id) {
      return db.get('SELECT * FROM ${e}s WHERE id = ?', [id]);
    },
    async insert(record) {
      await db.run('INSERT INTO ${e}s (id, ${f.text}, ${f.number}) VALUES (?, ?, ?)', [record.id, record.${f.text}, record.${f.number}]);
      return record.id;
    },
    async update${cap(f.text)}(id, value) {
      const result = await db.run('UPDATE ${e}s SET ${f.text} = ?, updated_at = ? WHERE id = ?', [value, new Date().toISOString(), id]);
      return result.changes === 1;
    },
    async remove(id) {
      const result = await db.run('DELETE FROM ${e}s WHERE id = ?', [id]);
      return result.changes === 1;
    },
  };
}`,
  (r, e) => `export function has${cap(e)}Changed(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (key === 'updatedAt') continue;
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) return true;
  }
  return false;
}`,
  (r, e, f) => `export function summarize${cap(e)}${cap(f.list)}(record) {
  const list = Array.isArray(record.${f.list}) ? record.${f.list} : [];
  if (list.length === 0) return 'none';
  if (list.length <= ${r.int(2, 4)}) return list.join(', ');
  return \`\${list.slice(0, 2).join(', ')} and \${list.length - 2} more\`;
}`,
  (r, e) => `export function is${cap(e)}Stale(record, maxAgeMs = ${r.int(1, 48)} * 3600 * 1000, now = Date.now()) {
  return now - Date.parse(record.updatedAt) > maxAgeMs;
}`,
  (r, e) => `export function clamp${cap(e)}Quantity(value, min = 0, max = ${r.int(5, 50) * 10}) {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}`,
];

// One planted bug per service: [service, file, code, check patterns].
const BUGS = [
  ['auth', 'session', `// expiresAt is stored in seconds since the epoch (see tokens.js).
export function isSessionExpired(session) {
  return Date.now() > session.expiresAt;
}`, [/isSessionExpired|session\.js/i, /second|millisecond|\bms\b|unit|\*\s*1000|never expire/i]],
  ['billing', 'proration', `// Charge for the remaining days of the month when a plan changes mid-month.
export function prorateCents(monthlyCents, changeDate) {
  const daysInMonth = 30;
  const daysLeft = daysInMonth - changeDate.getUTCDate() + 1;
  return Math.round((monthlyCents * daysLeft) / daysInMonth);
}`, [/prorat/i, /\b30\b|days in (the|a) month|calendar|31|february|28/i]],
  ['orders', 'pagination', `// Pages are numbered from 1 in the API (?page=1 is the first page).
export function orderPage(orders, page = 1, size = 20) {
  const start = page * size;
  return orders.slice(start, start + size);
}`, [/orderPage|pagination/i, /off[- ]by[- ]one|first page|skip|page - 1|\(page\s*-\s*1\)|page \* size/i]],
  ['inventory', 'reserve', `export async function reserveStock(db, sku, quantity) {
  const lock = await db.lock(\`stock:\${sku}\`);
  try {
    const row = await db.get('SELECT available FROM stock WHERE sku = ?', [sku]);
    if (row.available < quantity) return { ok: false, reason: 'insufficient_stock' };
    db.run('UPDATE stock SET available = available - ? WHERE sku = ?', [quantity, sku]);
    return { ok: true };
  } finally {
    await lock.release();
  }
}`, [/reserveStock|reserve\.js/i, /await|before the lock|race|oversell/i]],
  ['search', 'query', `export async function searchProducts(db, term, limit = 20) {
  const pattern = '%' + term + '%';
  return db.all("SELECT * FROM products WHERE name LIKE '" + pattern + "' LIMIT " + Number(limit));
}`, [/searchProducts|query\.js/i, /inject|parameter|placeholder|escap/i]],
  ['notifications', 'dedupe', `// Drop notifications already sent to the same user with the same template.
export function dedupeNotifications(list) {
  const seen = new Set();
  return list.filter(note => {
    const key = { user: note.userId, template: note.template };
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}`, [/dedupe/i, /reference|object|identity|never (match|dedup)|string key|JSON/i]],
  ['reports', 'daily', `// Revenue per UTC day for the daily report.
export function revenueByDay(orders) {
  const days = new Map();
  for (const order of orders) {
    const created = new Date(order.createdAt);
    const key = \`\${created.getFullYear()}-\${created.getMonth() + 1}-\${created.getDate()}\`;
    days.set(key, (days.get(key) ?? 0) + order.amountCents);
  }
  return days;
}`, [/revenueByDay|daily\.js/i, /utc|time ?zone|local time|getUTC/i]],
  ['users', 'permissions', `export function canDeleteTeam(user, team) {
  if (user.role = 'admin') return true;
  return team.ownerId === user.id;
}`, [/canDeleteTeam|permissions\.js/i, /assign|===|==|always|every(one| user)/i]],
];

function fileBody(rng, service, file, bug) {
  const parts = [`// services/${service}/${file}.js`, `// ${cap(service)} service: ${file.replace(/-/g, ' ')} helpers.`, ''];
  const count = rng.int(30, 40);
  const bugAt = bug ? rng.int(4, count - 3) : -1;
  const used = new Set();
  for (let i = 0; i < count; i++) {
    if (i === bugAt) { parts.push(bug, ''); continue; }
    let source;
    for (let tries = 0; tries < 40; tries++) {
      const entity = rng.pick(ENTITIES);
      const fields = { text: rng.pick(TEXT), number: rng.pick(NUMBERS), list: rng.pick(LISTS) };
      source = rng.pick(TEMPLATES)(rng, entity, fields);
      const name = /export (?:async )?function (\w+)/.exec(source)[1];
      if (!used.has(name)) { used.add(name); break; }
      source = null;
    }
    if (source) parts.push(source, '');
  }
  return parts.join('\n');
}

export function build(root, { seed = 23 } = {}) {
  const rng = createRng(seed);
  const facts = { files: 0, lines: 0, bugs: BUGS.map(([service, file]) => `services/${service}/${file}.js`) };
  for (const [service, files] of Object.entries(SERVICES)) {
    mkdirSync(path.join(root, 'services', service), { recursive: true });
    for (const file of files) {
      const bug = BUGS.find(([s, f]) => s === service && f === file)?.[2];
      const body = fileBody(rng, service, file, bug);
      writeFileSync(path.join(root, 'services', service, `${file}.js`), body);
      facts.files++;
      facts.lines += body.split('\n').length;
    }
  }
  writeFileSync(path.join(root, 'REVIEW.md'), `# Release 4.2 review

Before the 4.2 release, review every file under services/ (eight services)
for correctness bugs: wrong results, security holes, data races. Style and
naming are out of scope. For each bug give the file, the function, what goes
wrong and the fix. Code that is correct should not be reported.
`);
  return facts;
}

const ASK = 'List each bug with its file, function, what goes wrong and the fix.';

export const prompts = {
  crew: `Do the release review in REVIEW.md with an OpenCrew crew. Hire one light-tier worker per two services (services/ has eight) and give each its services as tracked work; they post findings to the crew notes. Crew budget $3. When the crew is done, check the findings, fire the crew and ${ASK.charAt(0).toLowerCase()}${ASK.slice(1)} Also say what the whole job cost.`,
  'crew-free': `Do the release review in REVIEW.md. Use an OpenCrew crew if it helps, with a $3 crew budget, and fire it when done. ${ASK}`,
  solo: `Do the release review in REVIEW.md yourself, without hiring or delegating. ${ASK}`,
  native: `Do the release review in REVIEW.md. Use subagents via the task tool, one per two services, then combine. Do not use OpenCrew tools. ${ASK}`,
};

export function checks() {
  return BUGS.map(([service, file, , patterns]) => ({ id: `${service}-${file}`, kind: 'cause', patterns }));
}

export default { name: 'review', description: 'Release code review of 8 services: ~30 files, 8 planted bugs found only by reading (large)', build, prompts, checks };
