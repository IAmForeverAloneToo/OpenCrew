// The supported activation baseline is the measured schema of the exact
// 0.3.1 package and its additive adoption. Version alone is not evidence that
// an outbox trigger, table constraint, or unique key is still present.
import { createHash } from 'node:crypto';

const V1 = `assignment_attempts assignment_closures assignment_outbox assignment_reports assignment_reviews assignments conversations crew_ask_replies
idx_assignment_attempts_assignment idx_assignment_closures_assignment idx_assignment_outbox_attempt idx_assignment_outbox_mail idx_assignment_outbox_status
idx_assignment_reports_attempt idx_assignment_reviews_assignment idx_assignments_manager idx_assignments_worker idx_conv_to idx_mail_reply idx_mail_status idx_mail_to
idx_request_dispatches_call idx_request_dispatches_idem idx_request_items_dispatch idx_turns_conv idx_turns_uniq idx_waits_waiter idx_workers_manager
mail request_dispatches request_items request_parts sqlite_autoindex_assignment_attempts_1 sqlite_autoindex_assignment_attempts_2 sqlite_autoindex_assignment_attempts_3
sqlite_autoindex_assignment_closures_1 sqlite_autoindex_assignment_closures_2 sqlite_autoindex_assignment_outbox_1 sqlite_autoindex_assignment_reports_1 sqlite_autoindex_assignment_reports_2
sqlite_autoindex_assignment_reviews_1 sqlite_autoindex_assignment_reviews_2 sqlite_autoindex_assignments_1 sqlite_autoindex_conversations_1 sqlite_autoindex_crew_ask_replies_1
sqlite_autoindex_mail_1 sqlite_autoindex_request_dispatches_1 sqlite_autoindex_request_items_1 sqlite_autoindex_request_items_2 sqlite_autoindex_request_items_3
sqlite_autoindex_request_items_4 sqlite_autoindex_request_parts_1 sqlite_autoindex_workers_1 sqlite_sequence trg_assignment_outbox_mail_status trg_request_items_admission turns waits workers`.split(/\s+/);
const ADDITION = `crew_run_claims crew_run_mode crew_run_steps crew_runs idx_crew_run_claims_run idx_crew_run_steps_run idx_crew_runs_manager
sqlite_autoindex_crew_run_claims_1 sqlite_autoindex_crew_run_claims_2 sqlite_autoindex_crew_run_steps_1 sqlite_autoindex_crew_run_steps_2
sqlite_autoindex_crew_run_steps_3 sqlite_autoindex_crew_runs_1 sqlite_autoindex_crew_runs_2`.split(/\s+/);
const CONTRACTS = {
  1: { names: new Set(V1), digest: '21b3c84143df10b98ac0e4cb8b95bb08f50a38cb1b85ff648349993cdf7d474d' },
  2: { names: new Set([...V1, ...ADDITION]), digest: '8b85a12594eb538b93eecc7975f3e61af6775be630d037943a2bc46892342060' },
};

export function assertActivationCatalog(db, version) {
  if (version !== 1 && version !== 2) throw new TypeError('Unknown activation schema contract.');
  const expected = CONTRACTS[version];
  const actualVersion = db.prepare('PRAGMA main.user_version').get().user_version;
  if (actualVersion !== version) throw new Error(`the mailbox schema version is ${actualVersion}, not exactly ${version}.`);
  const rows = db.prepare('SELECT name,type,tbl_name,sql FROM main.sqlite_schema ORDER BY name COLLATE BINARY,type').all();
  const missing = [...expected.names].filter(name => !rows.some(row => row.name === name));
  if (missing.length) throw new Error(`the schema-${version} mailbox is missing required objects: ${missing.join(', ')}.`);
  // Unrelated objects are preserved, but an additional trigger attached to a
  // core table can change writes even if the expected schema is intact.
  if (rows.some(row => row.type === 'trigger' && expected.names.has(row.tbl_name) && !expected.names.has(row.name))) {
    throw new Error(`the schema-${version} mailbox has an unrecognized trigger on the core schema.`);
  }
  const core = rows.filter(row => expected.names.has(row.name)).map(row =>
    [row.name, row.type, row.tbl_name, row.sql?.trim().replace(/\s+/g, ' ') ?? null]);
  if (createHash('sha256').update(JSON.stringify(core)).digest('hex') !== expected.digest) {
    throw new Error(`the schema-${version} catalog does not match the supported activation layout.`);
  }
}
