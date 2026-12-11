import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isPlaybookStageDirectory } from '../stage-mailbox.js';
import { getOrganizationScheduledClaim } from './queue.js';
import { createOrganizationSchedules } from './schedules.js';
import { attachOrganizationAlertsStage } from './alerts-stage.js';

const filename = 'organization-schedule-enrollment.json';
const maxBytes = 2048;
const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const keys = ['occurrenceID','projectID','directory','goalID','jobID','manager','worker','dueAt'];
const pathKey = value => resolve(value).toLowerCase(); // This private stage is Windows only.

function fileState(file) {
  const stat = lstatSync(file,{bigint:true,throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.ino === 0n || pathKey(realpathSync(file)) !== pathKey(file)) {
    throw new Error('Schedule qualification requires an exact plain single-link file.');
  }
  return stat;
}

function identical(a,b) {
  return !!a && !!b && ['dev','ino','size','mtimeNs','ctimeNs','nlink'].every(key=>a[key]===b[key]);
}

function boundedRead(file) {
  const expected = fileState(file);
  if (!expected) return null;
  if (expected.size < 1n || expected.size > BigInt(maxBytes)) throw new Error('Invalid schedule enrollment size.');
  const fd = openSync(file,'r');
  try {
    const bytes = Buffer.alloc(Number(expected.size));
    if (!identical(expected,fstatSync(fd,{bigint:true})) || readSync(fd,bytes,0,bytes.length,0) !== bytes.length ||
        !identical(expected,fstatSync(fd,{bigint:true})) || !identical(expected,fileState(file))) {
      throw new Error('Schedule enrollment changed during the read.');
    }
    return decoder.decode(bytes);
  } finally { closeSync(fd); }
}

// Only invoked after the private host fence. Do not use any filename or
// mailbox path from a tool, or from the enrollment itself.
function enrollmentReader(db) {
  const mailbox = db.prepare('PRAGMA database_list').all().find(row=>row.name==='main')?.file;
  if (typeof mailbox !== 'string' || !isAbsolute(mailbox) || basename(mailbox)!=='mailbox.db' || !isPlaybookStageDirectory(dirname(mailbox))) {
    throw new Error('Schedule qualification requires the exact private playbook mailbox.');
  }
  const stat = fileState(mailbox);
  if (!stat) throw new Error('Schedule qualification mailbox identity unavailable.');
  const file = join(dirname(mailbox),filename);
  const raw = boundedRead(file);
  if (raw === null) return null;
  const json = JSON.parse(raw);
  const identity = {dev:String(stat.dev),ino:String(stat.ino)};
  const enrollment = Object.freeze(Object.fromEntries(keys.map(key=>[key,json?.enrollment?.[key]])));
  if (keys.some(key=>enrollment[key]===undefined) || raw !== JSON.stringify({version:1,mailboxIdentity:identity,enrollment})+'\n') {
    throw new Error('Schedule enrollment shape or mailbox binding is invalid.');
  }
  return () => {
    const current = fileState(mailbox);
    if (!isPlaybookStageDirectory(dirname(mailbox)) || !current || current.dev!==stat.dev || current.ino!==stat.ino || boundedRead(file)!==raw) return null;
    return enrollment;
  };
}

export async function setupOrganizationScheduleStage(context, setup) {
  let scheduled = null;
  let closed = false;
  const disposeBase = await setup(context,undefined,undefined,args=>{
    const readEnrollment = enrollmentReader(args.db);
    return attachOrganizationAlertsStage(args,{
      qualifyBudget:true,
      captureQueue(queue,scope) {
        if (!readEnrollment || !readEnrollment()) return;
        scheduled = createOrganizationSchedules({
          db:args.db,scope,runMode:args.runMode,claimScheduled:getOrganizationScheduledClaim(queue),
          lookupAssignment:args.assignmentAdapter.lookup,readEnrollment:()=>closed?null:readEnrollment(),initialize:true,
        });
      },
    });
  });
  let pending = null;
  const timer = scheduled && setInterval(()=>{
    if (closed || pending) return;
    pending = scheduled.tick().catch(()=>{}).finally(()=>{pending=null;});
  },250);
  timer?.unref();
  return async () => {
    closed = true;
    if (timer) clearInterval(timer);
    try { await pending; } finally { await disposeBase?.(); }
  };
}
