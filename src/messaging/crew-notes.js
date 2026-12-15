// OpenCrew crew notes: a shared findings board for one crew.
//
// Workers post short, structured notes (what was found, the evidence, how
// sure they are, where it came from) instead of long messages. The manager
// reads one compact digest of what is new instead of every full report, and
// opens a single note when it needs the evidence.
//
// Low wake: posting, reading and retracting a note wake nobody. The board is
// read when someone asks for it: the manager's digest, a worker checking what
// is already known, or the person in the panel.
//
// One board per top-level crew. A worker, or the lead of a sub-crew under it,
// posts to the board of the manager at the top of its chain, so one
// investigation has one board however the crew is organized.
//
// Bounded: one-line note text, capped evidence, a cap on active notes per
// board and on notes per author per ten minutes, and an exact or near
// duplicate of an active note is recorded as a corroboration, not a copy.
// Every write is one SQLite transaction.

import { createHash, randomBytes } from 'node:crypto';
import { ManagerControlError, managerOf, requireInput } from './manager-controls.js';
import { oneLine, quotedPeerBody } from './peer-text.js';

export const NOTE_TABLES = Object.freeze(['crew_notes', 'crew_note_reads']);
export const NOTE_KINDS = Object.freeze(['finding', 'lead', 'ruled_out', 'question']);
export const NOTE_CONFIDENCE = Object.freeze(['low', 'medium', 'high']);
const KIND_TITLES = { finding: 'Findings', lead: 'Leads to follow', ruled_out: 'Ruled out', question: 'Open questions' };
const CONFIDENCE_RANK = { high: 3, medium: 2, low: 1 };
const BUSY_STATUSES = ['open', 'picked_up', 'blocked', 'changes_requested'];

export const NOTE_LIMITS = Object.freeze({
  text: 500,          // the note itself, one line
  evidence: 2000,     // log lines, output, quotes
  source: 300,        // file, line, command or URL
  reason: 300,
  tags: 5,
  tag: 32,
  activePerBoard: 500,
  rowsPerBoard: 2000, // older retracted and superseded notes are deleted past this
  perAuthorWindow: 30,
  windowMs: 10 * 60_000,
  digestNotes: 40,
  digestChars: 6000,
  searchNotes: 20,
});

const PANEL_PAGE = 50;
const now = () => Date.now();
const newID = () => `note_${randomBytes(5).toString('hex')}`;

export function readNotesOptions(options) {
  return Object.freeze({ enabled: options?.notes !== false });
}

export function applyNotesSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS crew_notes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      board TEXT NOT NULL,
      author_session TEXT NOT NULL,
      author_name TEXT NOT NULL,
      via TEXT NOT NULL CHECK (via IN ('tool','panel')),
      assignment_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('finding','lead','ruled_out','question')),
      text TEXT NOT NULL,
      evidence TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '',
      confidence TEXT NOT NULL CHECK (confidence IN ('low','medium','high')),
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active','superseded','retracted')),
      replaces TEXT,
      replaced_by TEXT,
      status_reason TEXT,
      corroborations INTEGER NOT NULL DEFAULT 0,
      corroborated_by TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_crew_notes_board ON crew_notes(board, status, seq);
    CREATE INDEX IF NOT EXISTS idx_crew_notes_author ON crew_notes(author_session, created_at);
    CREATE INDEX IF NOT EXISTS idx_crew_notes_fingerprint ON crew_notes(board, fingerprint);
    CREATE TABLE IF NOT EXISTS crew_note_reads (
      reader TEXT NOT NULL,
      board TEXT NOT NULL,
      last_seq INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (reader, board)
    );
  `);
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* keep the original error */ }
    throw error;
  }
}

// ---- text helpers (exported for the tests) ----

// Lowercase words, punctuation dropped: the same finding typed twice with
// different spacing or case has the same words.
export function noteWords(value) {
  return String(value ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function noteFingerprint(value) {
  return createHash('sha256').update(noteWords(value)).digest('hex').slice(0, 24);
}

// The same note in other words: identical but for up to three filler words
// ("the", "a", "was"...). A different host, address, number or name is a
// different finding, so any other difference keeps both notes.
const FILLER = new Set(('a an the to of in on at for from by with and or but is are was were be been it its this that these those ' +
  'there here has have had also seen saw found observed appears seems please note').split(' '));
export function nearDuplicate(a, b) {
  const left = new Set(noteWords(a).split(' ').filter(Boolean));
  const right = new Set(noteWords(b).split(' ').filter(Boolean));
  if (left.size < 4 || right.size < 4) return false;
  const differ = [...left].filter(word => !right.has(word)).concat([...right].filter(word => !left.has(word)));
  return differ.length <= 3 && differ.every(word => FILLER.has(word));
}

export function readTags(value) {
  if (value === undefined || value === null || value === '') return [];
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,\s]+/) : null;
  if (!list || list.some(tag => typeof tag !== 'string')) throw new ManagerControlError('"tags" must be a list of short words.');
  const tags = [...new Set(list.map(tag => tag.trim().toLowerCase().replace(/^#/, '').replace(/[^a-z0-9._:/-]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(Boolean))];
  if (tags.length > NOTE_LIMITS.tags) throw new ManagerControlError(`at most ${NOTE_LIMITS.tags} tags; nothing was saved.`);
  const long = tags.find(tag => tag.length > NOTE_LIMITS.tag);
  if (long) throw new ManagerControlError(`tag "${long.slice(0, 40)}" is longer than ${NOTE_LIMITS.tag} characters; nothing was saved.`);
  return tags;
}

function textField(input, key, max, { required = false, multiline = false } = {}) {
  const value = input[key];
  if (value === undefined || value === null) {
    if (required) throw new ManagerControlError(`"${key}" is required.`);
    return '';
  }
  if (typeof value !== 'string') throw new ManagerControlError(`"${key}" must be text.`);
  if (value.length > max * 2) throw new ManagerControlError(`"${key}" must be at most ${max} characters; nothing was saved.`);
  // Peer text never carries an OpenCrew header the manager would trust.
  const clean = multiline
    ? quotedPeerBody(value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[^\S\n]+$/gm, '')).trim()
    : quotedPeerBody(oneLine(value, max * 2));
  if (required && !clean) throw new ManagerControlError(`"${key}" must not be empty.`);
  if (clean.length > max) throw new ManagerControlError(`"${key}" must be at most ${max} characters; nothing was saved.`);
  return clean;
}

function choice(input, key, values, fallback) {
  const value = input[key];
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !values.includes(value.trim().toLowerCase())) {
    throw new ManagerControlError(`"${key}" must be one of ${values.join(', ')}.`);
  }
  return value.trim().toLowerCase();
}

function noteID(input, key) {
  const value = input[key];
  if (typeof value !== 'string' || !/^note_[a-f0-9]{6,20}$/.test(value.trim())) throw new ManagerControlError(`"${key}" must be a note ID like note_0a1b2c3d4e.`);
  return value.trim();
}

const parseTags = value => String(value ?? '').split(' ').filter(Boolean);
const fence = value => '`'.repeat(Math.max(3, ...[...String(value).matchAll(/`+/g)].map(match => match[0].length + 1)));
const utc = time => `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export function createCrewNotes({ db, options = {}, log = () => {} }) {
  const config = readNotesOptions(options);
  applyNotesSchema(db);

  // ---- membership ----

  function workerRow(session) {
    return db.prepare('SELECT * FROM workers WHERE session_id=?').get(session) ?? null;
  }

  // Managers above a session, nearest first, over active hires only.
  function managersAbove(session) {
    const chain = [];
    let current = session;
    for (let depth = 0; depth < 8; depth++) {
      const row = db.prepare(`SELECT manager FROM workers WHERE session_id=? AND status='active'`).get(current);
      if (!row || row.manager === session || chain.includes(row.manager)) break;
      chain.push(row.manager);
      current = row.manager;
    }
    return chain;
  }

  // The board a session reads and posts to: the top of its crew. A session
  // that neither works in a crew nor has ever hired has none.
  function boardOf(session) {
    const chain = managersAbove(session);
    if (chain.length) return chain.at(-1);
    return db.prepare('SELECT 1 FROM workers WHERE manager=? LIMIT 1').get(session) ? session : null;
  }

  function requireBoard(session) {
    const board = boardOf(session);
    if (!board && db.prepare("SELECT 1 FROM workers WHERE session_id=? AND status!='active' LIMIT 1").get(session)) {
      throw new ManagerControlError('you were let go from your crew, so you have no notes board. Nothing was saved; put findings in your reply.');
    }
    if (!board) throw new ManagerControlError('crew notes belong to a crew: hire a worker, or be hired, first. Nothing was saved.');
    return board;
  }

  function nameOf(session, board) {
    const row = workerRow(session);
    if (row?.name) return row.name;
    return session === board ? 'manager' : session.slice(0, 24);
  }

  // The author, a manager above it, or the top of the crew may change a note.
  function canChange(session, note) {
    return note.author_session === session || note.board === session || managersAbove(note.author_session).includes(session);
  }

  function noteRow(id) {
    return db.prepare('SELECT * FROM crew_notes WHERE id=?').get(id) ?? null;
  }

  function requireNote(id, board) {
    const note = noteRow(id);
    // A note on another crew's board is reported as missing, not as private.
    if (!note || note.board !== board) throw new ManagerControlError(`note ${id} is not on your crew's board.`);
    return note;
  }

  function openAssignment(session) {
    try {
      const marks = BUSY_STATUSES.map(() => '?').join(',');
      return db.prepare(`SELECT id FROM assignments WHERE worker_session=? AND status IN (${marks}) ORDER BY updated_at DESC LIMIT 1`)
        .get(session, ...BUSY_STATUSES)?.id ?? null;
    } catch { return null; }
  }

  function activeCount(board) {
    return Number(db.prepare(`SELECT COUNT(*) n FROM crew_notes WHERE board=? AND status='active'`).get(board).n);
  }

  // ---- formatting ----

  function confidenceTag(note) {
    const mark = { high: 'H', medium: 'M', low: 'L' }[note.confidence] ?? '?';
    return note.corroborations ? `${mark} ×${note.corroborations + 1}` : mark;
  }

  function line(note, { evidence = 0 } = {}) {
    const parts = [`- ${note.id} [${confidenceTag(note)}] ${note.text}`];
    if (note.source) parts.push(`src: ${oneLine(note.source, 120)}`);
    parts.push(note.via === 'panel' ? 'from the person' : note.author_name);
    const tags = parseTags(note.tags);
    if (tags.length) parts.push(tags.map(tag => `#${tag}`).join(' '));
    let out = parts.join(' · ');
    if (note.replaces) out += ` (replaces ${note.replaces})`;
    if (note.status !== 'active') out += ` [${note.status}${note.status_reason ? `: ${oneLine(note.status_reason, 80)}` : ''}]`;
    if (evidence && note.evidence) out += `\n  evidence: ${oneLine(note.evidence, evidence)}`;
    return out;
  }

  function byKind(notes) {
    const order = (a, b) => (CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence]) || (b.corroborations - a.corroborations) || (a.seq - b.seq);
    const lines = [];
    for (const kind of NOTE_KINDS) {
      const group = notes.filter(note => note.kind === kind).sort(order);
      if (!group.length) continue;
      lines.push(`${KIND_TITLES[kind]}:`, ...group.map(note => line(note)));
    }
    return lines;
  }

  // ---- actions ----

  function post(caller, input, call) {
    const board = requireBoard(caller);
    const text = textField(input, 'text', NOTE_LIMITS.text, { required: true });
    const evidence = textField(input, 'evidence', NOTE_LIMITS.evidence, { multiline: true });
    const source = textField(input, 'source', NOTE_LIMITS.source);
    const kind = choice(input, 'kind', NOTE_KINDS, 'finding');
    const confidence = choice(input, 'confidence', NOTE_CONFIDENCE, 'medium');
    const tags = readTags(input.tags);
    const replaces = input.replaces === undefined ? null : noteID(input, 'replaces');
    const via = typeof call?.id === 'string' && call.id.startsWith('panel_') ? 'panel' : 'tool';
    const fingerprint = noteFingerprint(text);
    return transaction(db, () => {
      let old = null;
      if (replaces) {
        old = requireNote(replaces, board);
        if (old.status !== 'active') throw new ManagerControlError(`note ${old.id} is already ${old.status}${old.replaced_by ? ` by ${old.replaced_by}` : ''}; nothing was saved.`);
        if (!canChange(caller, old)) throw new ManagerControlError(`only the author of ${old.id} or a manager above it can replace it; post a new note instead.`);
      } else {
        // The same finding again: count it as a corroboration, not a copy.
        const active = db.prepare(`SELECT * FROM crew_notes WHERE board=? AND status='active' AND kind=? ORDER BY seq`).all(board, kind);
        const same = active.find(note => note.fingerprint === fingerprint) ?? active.find(note => nearDuplicate(note.text, text));
        if (same) {
          const by = JSON.parse(same.corroborated_by || '[]');
          if ((same.author_session === caller && via === 'tool') || by.includes(caller)) {
            return `Already on the board as ${same.id}${same.author_session === caller ? '' : ` (from ${same.author_name})`}; nothing was added.`;
          }
          by.push(caller);
          const raised = CONFIDENCE_RANK[confidence] > CONFIDENCE_RANK[same.confidence] ? confidence : same.confidence;
          db.prepare(`UPDATE crew_notes SET corroborations=corroborations+1, corroborated_by=?, confidence=?, updated_at=? WHERE id=?`)
            .run(JSON.stringify(by.slice(-20)), raised, now(), same.id);
          return `Already on the board as ${same.id} (from ${same.author_name}); recorded your corroboration. Nobody was woken.`;
        }
      }
      if (activeCount(board) >= NOTE_LIMITS.activePerBoard && !old) {
        throw new ManagerControlError(`the crew's board already holds ${NOTE_LIMITS.activePerBoard} active notes; retract old ones or replace one. Nothing was saved.`);
      }
      const recent = Number(db.prepare('SELECT COUNT(*) n FROM crew_notes WHERE author_session=? AND created_at>?').get(caller, now() - NOTE_LIMITS.windowMs).n);
      if (recent >= NOTE_LIMITS.perAuthorWindow) {
        throw new ManagerControlError(`you posted ${recent} notes in the last 10 minutes; put the rest in one note or your report. Nothing was saved.`);
      }
      const id = newID();
      const time = now();
      db.prepare(`INSERT INTO crew_notes (id, board, author_session, author_name, via, assignment_id, kind, text, evidence, source, tags, confidence,
        fingerprint, status, replaces, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?)`)
        .run(id, board, caller, via === 'panel' ? 'person' : nameOf(caller, board), via, openAssignment(caller), kind, text, evidence, source,
          tags.join(' '), confidence, fingerprint, old?.id ?? null, time, time);
      if (old) {
        db.prepare(`UPDATE crew_notes SET status='superseded', replaced_by=?, updated_at=? WHERE id=?`).run(id, time, old.id);
      }
      // Keep the board bounded: drop the oldest retracted or superseded notes.
      const rows = Number(db.prepare('SELECT COUNT(*) n FROM crew_notes WHERE board=?').get(board).n);
      if (rows > NOTE_LIMITS.rowsPerBoard) {
        db.prepare(`DELETE FROM crew_notes WHERE seq IN (SELECT seq FROM crew_notes WHERE board=? AND status<>'active' ORDER BY seq LIMIT ?)`)
          .run(board, rows - NOTE_LIMITS.rowsPerBoard);
      }
      return `Posted ${id}${old ? ` (replaces ${old.id})` : ''} to the crew notes (${activeCount(board)} active). Nobody was woken.`;
    });
  }

  // New notes since this reader's last digest, oldest first, then grouped.
  // all: every active note, best first, without moving the reader's place.
  function digest(caller, input) {
    const board = requireBoard(caller);
    const active = activeCount(board);
    if (input.all === true) {
      const notes = db.prepare(`SELECT * FROM crew_notes WHERE board=? AND status='active' ORDER BY seq`).all(board);
      if (!notes.length) return 'The crew notes are empty.';
      const shown = [];
      let size = 0;
      const ranked = [...notes].sort((a, b) => (CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence]) || (b.corroborations - a.corroborations) || (a.seq - b.seq));
      for (const note of ranked) {
        const cost = line(note).length + 1;
        if (shown.length >= NOTE_LIMITS.digestNotes * 2 || size + cost > NOTE_LIMITS.digestChars * 1.5) break;
        shown.push(note);
        size += cost;
      }
      const lines = [`Crew notes: ${active} active.`, ...byKind(shown)];
      if (shown.length < notes.length) lines.push(`${notes.length - shown.length} lower-ranked notes not shown: use action "search".`);
      else markRead(caller, board, notes.at(-1).seq);
      lines.push('Evidence: action "read" with note_id.');
      return lines.join('\n');
    }
    const { shown, more, readTo } = freshNotes(caller, board);
    markRead(caller, board, readTo);
    if (!shown.length) return `No new crew notes since your last digest (${active} active). Pass all: true to see the whole board.`;
    const lines = [`Crew notes: ${shown.length} new (${active} active).`, ...byKind(shown)];
    if (more) lines.push('More new notes are waiting: call digest again.');
    lines.push('Evidence: action "read" with note_id.');
    return lines.join('\n');
  }

  // The notes a digest would show this reader now, and where its place moves
  // to once it has them. Does not move it.
  // scale widens the limits: a report wake reads its notes in the same step,
  // so showing more there is cheaper than a digest call for the rest.
  function freshNotes(caller, board, scale = 1) {
    const last = Number(db.prepare('SELECT last_seq FROM crew_note_reads WHERE reader=? AND board=?').get(caller, board)?.last_seq ?? 0);
    // Your own notes are not news to you; the person's panel notes are.
    const fresh = db.prepare(`SELECT * FROM crew_notes WHERE board=? AND status='active' AND seq>? AND NOT (author_session=? AND via='tool') ORDER BY seq LIMIT ?`)
      .all(board, last, caller, NOTE_LIMITS.digestNotes * scale + 1);
    const shown = [];
    let size = 0;
    for (const note of fresh) {
      const cost = line(note).length + 1;
      if (shown.length >= NOTE_LIMITS.digestNotes * scale || (shown.length && size + cost > NOTE_LIMITS.digestChars * scale)) break;
      shown.push(note);
      size += cost;
    }
    const top = Number(db.prepare('SELECT COALESCE(MAX(seq),0) m FROM crew_notes WHERE board=?').get(board).m);
    const more = shown.length < fresh.length;
    return { shown, more, readTo: more ? shown.at(-1).seq : top };
  }

  // The new notes, for a report wake to carry, so a manager woken by a
  // report reads them without a digest call. null when there are none.
  // delivered() moves the reader's place once the wake was admitted.
  function wakeDigest(reader) {
    let board;
    try { board = boardOf(reader); } catch { return null; }
    if (!board) return null;
    const { shown, more, readTo } = freshNotes(reader, board, 2);
    if (!shown.length) return null;
    const lines = [
      `[opencrew] CREW NOTES new to you: ${shown.length} (${activeCount(board)} active). They count as read.`,
      ...byKind(shown),
      more ? 'More new notes are waiting: opencrew_notes action "digest".' : 'Evidence: opencrew_notes action "read" with note_id.',
    ];
    return { text: lines.join('\n'), delivered: () => markRead(reader, board, readTo) };
  }

  function markRead(reader, board, seq) {
    db.prepare(`INSERT INTO crew_note_reads (reader, board, last_seq, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(reader, board) DO UPDATE SET last_seq=MAX(last_seq, excluded.last_seq), updated_at=excluded.updated_at`).run(reader, board, seq, now());
  }

  function searchRows(board, { q = '', kind = null, all = false, before = null, limit }) {
    const where = ['board=?'];
    const args = [board];
    if (!all) where.push(`status='active'`);
    if (kind) { where.push('kind=?'); args.push(kind); }
    if (before) { where.push('seq<?'); args.push(before); }
    for (const term of noteWords(q).split(' ').filter(Boolean).slice(0, 8)) {
      const like = `%${term.replace(/[\\%_]/g, match => `\\${match}`)}%`;
      where.push(`(lower(text) LIKE ? ESCAPE '\\' OR lower(evidence) LIKE ? ESCAPE '\\' OR lower(source) LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR lower(author_name) LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\')`);
      args.push(like, like, like, like, like, like);
    }
    return db.prepare(`SELECT * FROM crew_notes WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`).all(...args, limit);
  }

  function search(caller, input) {
    const board = requireBoard(caller);
    const q = input.q === undefined ? '' : textField(input, 'q', 200);
    const kind = input.kind === undefined ? null : choice(input, 'kind', NOTE_KINDS, null);
    const rows = searchRows(board, { q, kind, all: input.all === true, limit: NOTE_LIMITS.searchNotes + 1 });
    if (!rows.length) return `No crew notes match${q ? ` "${oneLine(q, 60)}"` : ''}.`;
    const shown = rows.slice(0, NOTE_LIMITS.searchNotes);
    const lines = [`${shown.length}${rows.length > shown.length ? '+' : ''} matching notes, newest first:`, ...shown.map(note => line(note, { evidence: 160 }))];
    if (rows.length > shown.length) lines.push('More match: narrow the search.');
    return lines.join('\n');
  }

  function read(caller, input) {
    const board = requireBoard(caller);
    const note = requireNote(noteID(input, 'note_id'), board);
    const by = JSON.parse(note.corroborated_by || '[]').map(id => nameOf(id, board));
    const lines = [
      `${note.id} [${note.kind}, ${note.confidence} confidence, ${note.status}] ${note.text}`,
      `By ${note.via === 'panel' ? 'the person (panel)' : note.author_name}${note.assignment_id ? ` on ${note.assignment_id}` : ''}, ${utc(note.created_at)}.`,
    ];
    if (by.length) lines.push(`Corroborated by: ${by.join(', ')}.`);
    if (note.source) lines.push(`Source: ${note.source}`);
    if (note.tags) lines.push(`Tags: ${parseTags(note.tags).join(', ')}`);
    if (note.replaces) lines.push(`Replaces: ${note.replaces}`);
    if (note.replaced_by) lines.push(`Replaced by: ${note.replaced_by}`);
    if (note.status_reason) lines.push(`Reason: ${note.status_reason}`);
    if (note.evidence) lines.push('Evidence:', note.evidence);
    return lines.join('\n');
  }

  function retract(caller, input) {
    const board = requireBoard(caller);
    const note = requireNote(noteID(input, 'note_id'), board);
    const reason = textField(input, 'reason', NOTE_LIMITS.reason);
    if (!canChange(caller, note)) throw new ManagerControlError(`only the author of ${note.id} or a manager above it can retract it.`);
    if (note.status !== 'active') return `${note.id} is already ${note.status}.`;
    db.prepare(`UPDATE crew_notes SET status='retracted', status_reason=?, updated_at=? WHERE id=? AND status='active'`).run(reason || null, now(), note.id);
    return `Retracted ${note.id}.`;
  }

  const NOTE_KEYS = ['action', 'text', 'evidence', 'source', 'confidence', 'kind', 'tags', 'replaces', 'note_id', 'reason', 'q', 'all'];
  async function notesTool(input, call) {
    const caller = managerOf(call);
    const value = requireInput(input, NOTE_KEYS, 'opencrew_notes');
    const action = value.action ?? 'digest';
    let content;
    if (action === 'post') content = post(caller, value, call);
    else if (action === 'digest') content = digest(caller, value);
    else if (action === 'search') content = search(caller, value);
    else if (action === 'read') content = read(caller, value);
    else if (action === 'retract') content = retract(caller, value);
    else throw new ManagerControlError('"action" must be post, digest, search, read or retract.');
    return { content };
  }

  // ---- panel ----

  function view(note) {
    return {
      id: note.id, kind: note.kind, text: note.text, evidence: note.evidence, source: note.source, tags: parseTags(note.tags),
      confidence: note.confidence, author: note.author_name, authorSession: note.author_session, via: note.via,
      assignmentID: note.assignment_id, status: note.status, statusReason: note.status_reason, replaces: note.replaces,
      replacedBy: note.replaced_by, corroborations: note.corroborations, createdAt: note.created_at, updatedAt: note.updated_at,
    };
  }

  function counts(board) {
    const out = { active: 0, finding: 0, lead: 0, ruled_out: 0, question: 0, closed: 0 };
    for (const row of db.prepare('SELECT kind, status, COUNT(*) n FROM crew_notes WHERE board=? GROUP BY kind, status').all(board)) {
      if (row.status === 'active') { out.active += Number(row.n); out[row.kind] += Number(row.n); } else out.closed += Number(row.n);
    }
    return out;
  }

  // A page of the board for the panel, newest first. Read-only.
  function panelPage(manager, { q = '', kind = null, all = false, cursor = null, markdown = false } = {}) {
    const board = boardOf(manager);
    if (!board) return { board: null, own: false, notes: [], counts: counts(''), nextCursor: null, ...(markdown ? { markdown: '' } : {}) };
    const before = cursor ? Number(cursor) : null;
    const rows = searchRows(board, { q, kind, all, before: Number.isSafeInteger(before) && before > 0 ? before : null, limit: PANEL_PAGE + 1 });
    const page = rows.slice(0, PANEL_PAGE);
    return {
      board, own: board === manager, notes: page.map(view), counts: counts(board),
      nextCursor: rows.length > PANEL_PAGE ? String(page.at(-1).seq) : null,
      ...(markdown ? { markdown: exportMarkdown(board) } : {}),
    };
  }

  function summary(manager) {
    const board = boardOf(manager);
    if (!board) return null;
    const row = db.prepare(`SELECT COUNT(*) n, MAX(created_at) latest FROM crew_notes WHERE board=? AND status='active'`).get(board);
    return { active: Number(row.n), latestAt: row.latest ?? null };
  }

  // The whole board as Markdown for a write-up: active notes by kind, best
  // first, with their evidence; then a list of what was withdrawn.
  function exportMarkdown(board, time = now()) {
    const notes = db.prepare('SELECT * FROM crew_notes WHERE board=? ORDER BY seq').all(board);
    const active = notes.filter(note => note.status === 'active');
    const order = (a, b) => (CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence]) || (b.corroborations - a.corroborations) || (a.seq - b.seq);
    const out = ['# Crew notes', '', `Exported ${utc(time)}. ${active.length} active note${active.length === 1 ? '' : 's'}.`, ''];
    if (!active.length) out.push('_No active notes._', '');
    for (const kind of NOTE_KINDS) {
      const group = active.filter(note => note.kind === kind).sort(order);
      if (!group.length) continue;
      out.push(`## ${KIND_TITLES[kind]}`, '');
      for (const note of group) {
        const by = JSON.parse(note.corroborated_by || '[]').map(id => nameOf(id, board));
        out.push(`### ${note.text.replace(/^#+\s*/, '')}`, '');
        out.push(`- Confidence: ${note.confidence}${by.length ? ` (corroborated by ${by.join(', ')})` : ''}`);
        out.push(`- By: ${note.via === 'panel' ? 'the person (panel)' : note.author_name}${note.assignment_id ? `, task ${note.assignment_id}` : ''}, ${utc(note.created_at)}`);
        if (note.source) out.push(`- Source: ${note.source}`);
        if (note.tags) out.push(`- Tags: ${parseTags(note.tags).join(', ')}`);
        out.push(`- Note: ${note.id}${note.replaces ? ` (replaces ${note.replaces})` : ''}`, '');
        if (note.evidence) { const f = fence(note.evidence); out.push(f, note.evidence, f, ''); }
      }
    }
    const closed = notes.filter(note => note.status !== 'active');
    if (closed.length) {
      out.push('## Withdrawn', '');
      for (const note of closed) {
        out.push(`- ${note.id} (${note.status}${note.replaced_by ? ` by ${note.replaced_by}` : ''}${note.status_reason ? `: ${oneLine(note.status_reason, 200)}` : ''}): ${note.text}`);
      }
      out.push('');
    }
    return out.join('\n');
  }

  const tools = config.enabled ? [{
    name: 'opencrew_notes',
    description: 'Your crew\'s shared notes board. Post findings here instead of long reports; nobody is woken. Actions: post (text: one line, evidence, source, confidence, kind, tags, replaces: a note_id it corrects), digest (new to you; all: whole board), search (q, kind), read (note_id), retract (note_id, reason).',
    input: { type: 'object', properties: {
      action: { type: 'string', enum: ['post', 'digest', 'search', 'read', 'retract'] },
      text: { type: 'string' }, evidence: { type: 'string' }, source: { type: 'string' },
      confidence: { type: 'string', enum: NOTE_CONFIDENCE }, kind: { type: 'string', enum: NOTE_KINDS },
      tags: { type: 'array', items: { type: 'string' } }, replaces: { type: 'string' },
      note_id: { type: 'string' }, reason: { type: 'string' }, q: { type: 'string' }, all: { type: 'boolean' },
    }, required: ['action'], additionalProperties: false },
    execute: notesTool,
  }] : [];

  if (config.enabled) log('crew notes ready');
  return Object.freeze({ config, tools, boardOf, panelPage, summary, exportMarkdown, wakeDigest, execute: notesTool });
}
