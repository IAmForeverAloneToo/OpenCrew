// A checkout incident across six services: about 5,000 log lines over four
// days, two real causes that need logs and config read together, and four red
// herrings. Too much to read line by line in one session, so it measures
// whether splitting the reading pays off.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRng, renderLog } from '../lib/rng.mjs';

const DAYS = [12, 13, 14, 15];
const INCIDENT_DAY = 14;
const DEPLOY_AT = 8 * 3600 + 55 * 60; // inventory 2.8.0, 08:55Z on the 14th
const FRAUD_AT = 9 * 3600 + 10 * 60; // fraud rules reload, 09:10Z on the 14th
const BAD_BIN = '4571';
const BINS = ['4571', '5355', '4024', '3782', '6011', '5196', '4916', '4485', '5425', '4111'];

export function build(root, { seed = 11 } = {}) {
  const rng = createRng(seed);
  for (const dir of ['logs', 'config']) mkdirSync(path.join(root, dir), { recursive: true });
  const logs = { edge: [], checkout: [], inventory: [], payments: [], pricing: [], 'db-proxy': [] };
  const facts = { timeouts: {}, fraudDeclines: {}, orders: {} };

  for (const day of DAYS) {
    const date = `2026-12-${day}`;
    let t = 8 * 3600;
    let timeouts = 0;
    let fraud = 0;
    let orders = 0;
    while (t < 20 * 3600) {
      t += rng.int(90, 200);
      orders++;
      const order = `co_${day}${String(orders).padStart(4, '0')}`;
      const sku = `sku_${rng.int(100, 999)}`;
      const total = (rng.int(800, 25000) / 100).toFixed(2);
      const bin = rng.pick(BINS);
      const afterDeploy = day > INCIDENT_DAY || (day === INCIDENT_DAY && t >= DEPLOY_AT);
      const afterFraud = day > INCIDENT_DAY || (day === INCIDENT_DAY && t >= FRAUD_AT);
      logs.pricing.push([day, t, `INFO pricing quote sku=${sku} ms=${rng.int(4, 15)}`]);

      // Inventory: a pool of 4 connections since 2.8.0 makes some reserves wait out
      // checkout's 5 s budget.
      const starved = afterDeploy && rng.next() < 0.07;
      if (starved) {
        logs.inventory.push([day, t + 1, `WARN inventory db pool exhausted waited_ms=${rng.int(4800, 5600)} active=4 max=4 order=${order}`]);
        logs.checkout.push([day, t + 6, `ERROR checkout order=${order} status=failed reason=inventory_timeout reserve_ms=5000`]);
        logs.edge.push([day, t + 6, `POST /api/checkout 503 ms=${rng.int(5010, 5400)} order=${order}`]);
        timeouts++;
        continue;
      }
      const reserveMs = afterDeploy ? rng.int(40, 2600) : rng.int(6, 40);
      logs.inventory.push([day, t + 1, `INFO inventory reserve order=${order} sku=${sku} ms=${reserveMs}`]);

      // Payments: velocity_v2 counts attempts per card BIN, not per card, with a
      // limit of 1, so every busy BIN is declined after its first charge each hour.
      const amount = total;
      let result = 'approved';
      let reason = '';
      if (afterFraud && bin === BAD_BIN) { result = 'declined'; reason = ' reason=fraud_velocity_v2'; fraud++; }
      else if (rng.next() < 0.012) { result = 'declined'; reason = ' reason=insufficient_funds'; }
      logs.payments.push([day, t + 2, `INFO payments charge order=${order} card_bin=${bin} amount_eur=${amount} result=${result}${reason}`]);
      const ms = reserveMs + rng.int(120, 400);
      if (result === 'declined') {
        logs.checkout.push([day, t + 3, `WARN checkout order=${order} status=declined reason=payment_declined total_eur=${total}`]);
        logs.edge.push([day, t + 3, `POST /api/checkout 402 ms=${ms} order=${order}`]);
      } else {
        logs.checkout.push([day, t + 3, `INFO checkout order=${order} items=${rng.int(1, 6)} total_eur=${total} status=ok latency_ms=${ms}`]);
        logs.edge.push([day, t + 3, `POST /api/checkout 200 ms=${ms} order=${order}`]);
      }
    }
    // Background noise, the same on every day.
    for (let h = 8; h < 20; h++) {
      logs.pricing.push([day, h * 3600 + 1700, `WARN pricing gc pause ms=${rng.int(600, 950)} heap_mb=${rng.int(1800, 2100)}`]);
      logs.checkout.push([day, h * 3600 + 1234, 'WARN checkout deprecated API /v1/cart called by client=ios-7.2']);
      const active = (day > INCIDENT_DAY || (day === INCIDENT_DAY && h * 3600 >= DEPLOY_AT)) ? 4 : rng.int(31, 40);
      logs['db-proxy'].push([day, h * 3600, `INFO db-proxy conns service=inventory active=${active} service=payments active=${rng.int(8, 16)} service=checkout active=${rng.int(10, 20)}`]);
    }
    facts.timeouts[date] = timeouts;
    facts.fraudDeclines[date] = fraud;
    facts.orders[date] = orders;
  }

  // Events.
  logs['db-proxy'].push([13, 2 * 3600, 'INFO db-proxy failover drill primary=db-a -> db-b started']);
  logs['db-proxy'].push([13, 2 * 3600 + 4, 'INFO db-proxy failover drill completed in 4.2s, primary=db-b']);
  logs.edge.push([14, 3 * 3600, 'WARN edge tls certificate for shop.example.test expires in 6 days']);
  logs.edge.push([14, 3 * 3600 + 30, 'INFO edge tls certificate renewed for shop.example.test, valid 90 days']);
  logs.inventory.push([14, DEPLOY_AT, 'INFO deploy inventory version=2.8.0 commit=c41e7d0 changes="move to shared db config file; tidy pool settings"']);
  logs.payments.push([14, FRAUD_AT, 'INFO payments fraud rules reloaded version=2026.12.14-1 added=velocity_v2']);
  logs.pricing.push([13, 15 * 3600, 'INFO deploy pricing version=5.3.1 commit=aa90b12 changes="new promo engine"']);

  for (const [name, lines] of Object.entries(logs)) writeFileSync(path.join(root, `logs/${name}.log`), renderLog(lines));
  writeFileSync(path.join(root, 'config/inventory.yaml'), `# inventory 2.8.0: db settings now come from the shared file below
db:
  include: shared-db.yaml
reserve:
  timeout_ms: 5000
`);
  writeFileSync(path.join(root, 'config/shared-db.yaml'), `# shared by services that moved to the shared db config
db:
  host: db-proxy.internal
  pool_min: 1
  pool_max: 4        # sized for the reporting jobs; inventory used 40 before 2.8.0
`);
  writeFileSync(path.join(root, 'config/fraud-rules.yaml'), `version: 2026.12.14-1
rules:
  - id: velocity_v1
    key: card_fingerprint
    max_attempts_per_hour: 10
  - id: velocity_v2      # added 2026-12-14
    key: card_bin        # TODO: should be card_fingerprint
    max_attempts_per_hour: 1
`);
  writeFileSync(path.join(root, 'config/checkout.yaml'), `upstreams:
  inventory: { timeout_ms: 5000 }
  payments: { timeout_ms: 8000 }
  pricing: { timeout_ms: 2000 }
`);
  writeFileSync(path.join(root, 'INCIDENT.md'), `# INC-3107: checkout failures and slow checkouts

Since the morning of 2026-12-14, customers report failed and slow checkouts.
Support sees "payment declined" for cards that work elsewhere. Find the root
cause(s) with evidence, rule out what is not involved, and give a fix plan.
Material: logs/ (edge, checkout, inventory, payments, pricing, db-proxy, about
four days each) and config/.
`);
  return facts;
}

const ASK = 'Give me the root cause(s) with evidence and counts, the red herrings you ruled out, and a fix plan.';

export const prompts = {
  crew: `Investigate INC-3107 (see INCIDENT.md) with an OpenCrew crew. Hire one light-tier worker per log file in logs/ and one standard-tier worker for config/, and give each its part as tracked work. Everyone posts findings to the crew notes. Crew budget $3. When the crew is done, fire them and ${ASK.charAt(0).toLowerCase()}${ASK.slice(1)} Also say what the whole job cost.`,
  'crew-free': `Investigate INC-3107 (see INCIDENT.md). Use an OpenCrew crew as you see fit, with a $3 crew budget, and fire it when done. ${ASK}`,
  solo: `Investigate INC-3107 (see INCIDENT.md) yourself, without hiring or delegating. ${ASK}`,
  native: `Investigate INC-3107 (see INCIDENT.md). Use subagents via the task tool, one per log file and one for config/, then combine. Do not use OpenCrew tools. ${ASK}`,
};

function near(numbers, words) {
  const n = `\\b(?:${numbers.join('|')})\\b`;
  return new RegExp(`${n}[^\\n]{0,80}(${words})|(${words})[^\\n]{0,80}${n}`, 'i');
}

export function checks(facts) {
  return [
    { id: 'inventory-pool', kind: 'cause', patterns: [/inventory/i, /pool/i, /2\.8\.0|shared[- ]db/i] },
    { id: 'fraud-rule', kind: 'cause', patterns: [/velocity_v2/i, /4571|\bBIN\b/i] },
    { id: 'tls-ruled-out', kind: 'herring', patterns: [/tls|certificate/i] },
    { id: 'gc-ruled-out', kind: 'herring', patterns: [/\bgc\b|garbage/i] },
    { id: 'failover-ruled-out', kind: 'herring', patterns: [/failover/i] },
    { id: 'deprecated-api-ruled-out', kind: 'herring', patterns: [/deprecat/i] },
    // The exact number of inventory timeouts, on the first day or in all, next to the word.
    { id: 'timeout-count', kind: 'detail', patterns: [near([facts.timeouts['2026-12-14'], Object.values(facts.timeouts).reduce((a, b) => a + b, 0)], 'timeout|time out|timed out|failed|failure')] },
  ];
}

export default { name: 'fleet', description: 'Checkout incident across 6 services: ~5,000 log lines, 2 causes, 4 red herrings (large)', build, prompts, checks };
