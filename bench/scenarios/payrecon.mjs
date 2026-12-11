// A payments reconciliation incident: three service logs, two small source
// files and a gateway config. Two real causes, two red herrings. Small enough
// for one session, so it measures a crew's overhead rather than its reach.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRng, renderLog } from '../lib/rng.mjs';

const FEE_RATE = 29; // 2.9% in tenths of a percent
const FEE_FIXED = 25; // cents

// Fee in cents for an amount in cents, rounding exact half cents either way.
function fee(cents, halfEven) {
  const thousandths = cents * FEE_RATE + FEE_FIXED * 1000; // fee x 1000, in cents
  const whole = Math.floor(thousandths / 1000);
  const rest = thousandths % 1000;
  if (rest > 500) return whole + 1;
  if (rest < 500) return whole;
  return halfEven ? (whole % 2 === 0 ? whole : whole + 1) : whole + 1;
}

const euros = cents => (cents / 100).toFixed(2);

export function build(root, { seed = 7 } = {}) {
  const rng = createRng(seed);
  for (const dir of ['logs', 'src', 'config']) mkdirSync(path.join(root, dir), { recursive: true });
  // Amounts in cents. 1500, 3500 and 5500 give fees that end on an exact half
  // cent, where half-even and half-up differ by one cent.
  const amounts = [1999, 450, 12000, 1500, 3500, 5800, 5500, 2400];
  const api = [];
  const gateway = [];
  const ledger = [];
  const facts = { duplicates: {}, rounding: {}, diffs: {} };

  for (let day = 6; day <= 10; day++) {
    let t = 7 * 3600;
    let dupCents = 0;
    let roundCents = 0;
    for (let i = 0; i < 55; i++) {
      t += rng.int(200, 700);
      const order = `ord_${day}${String(i).padStart(3, '0')}`;
      const cents = rng.pick(amounts);
      api.push([day, t, `INFO payments-api order=${order} amount=${euros(cents)} currency=EUR status=authorized latency_ms=${rng.int(40, 180)}`]);
      gateway.push([day, t + 2, `INFO gateway callback order=${order} event=captured idempotency_key=cap_${order} attempt=1 status=200`]);
      ledger.push([day, t + 40, `INFO ledger post order=${order} key=cap_${order}`]);
      if (day >= 8) {
        // The ledger uses half-even since 4.12.0; the settlement partner rounds half-up.
        roundCents += fee(cents, false) - fee(cents, true);
        if (i % 9 === 4) {
          gateway.push([day, t + 5, `WARN gateway callback timeout order=${order} after_ms=3000 retrying`]);
          gateway.push([day, t + 7, `INFO gateway callback order=${order} event=captured idempotency_key=cap_${order}_r2 attempt=2 status=200`]);
          ledger.push([day, t + 75, `INFO ledger post order=${order} key=cap_${order}_r2`]);
          dupCents += cents;
        }
      }
    }
    if (day === 8) {
      api.push([8, 2 * 3600 + 300, 'INFO deploy payments-api version=4.12.0 commit=9f3ac21 changes="switch money rounding to banker\'s (ROUND_HALF_EVEN) for fee calc; bump http client"']);
      gateway.push([8, 3600, 'INFO gateway config reload callback_timeout_ms=3000 (was 10000) retry_key_suffix=true']);
    }
    if (day === 9) {
      for (let k = 0; k < 12; k++) api.push([9, 13 * 3600 + k * 40, `ERROR payments-api tls handshake failed peer=fx-rates.internal err=certificate expired attempt=${k + 1}`]);
      api.push([9, 13 * 3600 + 600, 'INFO payments-api fx-rates.internal cert rotated, connections healthy']);
    }
    for (let k = 0; k < 8; k++) {
      api.push([day, 3 * 3600 + k * 900, `WARN db slow query table=orders duration_ms=${rng.int(900, 2500)} query="SELECT * FROM orders WHERE created_at > ?"`]);
    }
    const date = `2026-12-${String(day).padStart(2, '0')}`;
    if (day >= 8) {
      const diff = dupCents + roundCents;
      facts.duplicates[date] = euros(dupCents);
      facts.rounding[date] = euros(roundCents);
      facts.diffs[date] = euros(diff);
      ledger.push([day, 23 * 3600 + 50, `ERROR recon nightly MISMATCH date=${date} ledger_total_vs_settlement diff_eur=${euros(diff)} fee_rounding_delta_eur=${euros(roundCents)}`]);
    } else {
      ledger.push([day, 23 * 3600 + 50, `INFO recon nightly OK date=${date} diff_eur=0.00`]);
    }
  }

  writeFileSync(path.join(root, 'logs/payments-api.log'), renderLog(api));
  writeFileSync(path.join(root, 'logs/gateway.log'), renderLog(gateway));
  writeFileSync(path.join(root, 'logs/ledger.log'), renderLog(ledger));
  writeFileSync(path.join(root, 'src/fees.py'), `from decimal import Decimal, ROUND_HALF_EVEN

# 4.12.0: was ROUND_HALF_UP. Settlement partner still rounds half-up.
def fee(amount: Decimal) -> Decimal:
    return (amount * Decimal("0.029") + Decimal("0.25")).quantize(Decimal("0.01"), rounding=ROUND_HALF_EVEN)
`);
  writeFileSync(path.join(root, 'src/ledger.py'), `def post_capture(db, order_id, idempotency_key, amount):
    # De-duplicates on idempotency_key only.
    if db.exists("ledger", key=idempotency_key):
        return
    db.insert("ledger", order=order_id, key=idempotency_key, amount=amount)
`);
  writeFileSync(path.join(root, 'config/gateway.yaml'), `callback:
  timeout_ms: 3000      # changed 2026-12-08 from 10000
  retries: 2
  retry_key_suffix: true   # appends _r<n> to idempotency_key on retry
tls:
  fx_rates_ca: /etc/ssl/fx.pem
`);
  writeFileSync(path.join(root, 'INCIDENT.md'), `# INC-2291: nightly reconciliation MISMATCH

Since 2026-12-08 the nightly reconciliation reports MISMATCH between the ledger
total and the settlement file. Finance needs the root cause(s), evidence and a
fix plan. Material: logs/ (payments-api, gateway, ledger), src/, config/.
`);
  return facts;
}

const ASK = 'Give me the root cause(s) with evidence, the red herrings you ruled out, and a fix plan.';

export const prompts = {
  crew: `Investigate INC-2291 (see INCIDENT.md) with an OpenCrew crew. Hire a log lead on the standard tier with a team of 3 who gives one light-tier worker to each log file, and a strong-tier code reader for src/ and config/. Everyone posts findings to the crew notes. Crew budget $2. When the crew is done, fire them and give me the root cause(s) with evidence, the red herrings you ruled out, a fix plan, and what the whole job cost.`,
  'crew-free': `Investigate INC-2291 (see INCIDENT.md). Use an OpenCrew crew as you see fit, with a $2 crew budget, and fire it when done. ${ASK}`,
  solo: `Investigate INC-2291 (see INCIDENT.md) yourself, without hiring or delegating. ${ASK}`,
  native: `Investigate INC-2291 (see INCIDENT.md). Use subagents via the task tool: one per log file and one for src/ and config/, then combine. Do not use OpenCrew tools. ${ASK}`,
};

// Each check passes when every pattern matches the final answer.
export function checks(facts) {
  return [
    { id: 'duplicate-posts', kind: 'cause', patterns: [/_r2|retr(y|ies)/i, /idempoten/i] },
    { id: 'fee-rounding', kind: 'cause', patterns: [/half[\s_-]?even|banker/i] },
    { id: 'tls-ruled-out', kind: 'herring', patterns: [/tls|certificate|cert\b/i] },
    { id: 'slow-queries-ruled-out', kind: 'herring', patterns: [/slow\w*\W+(?:\S+\s+){0,3}\W*quer/i] },
    // A day's exact duplicate total: only an answer that summed the posts has it.
    { id: 'diff-reconciled', kind: 'detail', patterns: [new RegExp(Object.values(facts.duplicates).map(sum => sum.replace('.', '\\.')).join('|'))] },
  ];
}

export default { name: 'payrecon', description: 'Payments reconciliation incident: 3 logs, 2 causes, 2 red herrings (small)', build, prompts, checks };
