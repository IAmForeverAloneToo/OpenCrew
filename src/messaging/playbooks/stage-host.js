import { createPlaybookLibrary } from './library.js';
import { createPlaybookRuns } from './runs.js';
import { createPlaybookGraphRuns } from './graph-runs.js';
import { createPlaybookFileTool, createPlaybookTools, makePlaybookScope } from './host-tools.js';
import { createPlaybookFileStore } from './file-proofs.js';
import { ManagerControlError } from '../manager-controls.js';

// Called only by the stage-fenced server setup after its manifest and
// redirected mailbox checks. No tool or RPC can select these dependencies.
export function attachPlaybookStage({ db, getSessionInfo, context, assignmentAdapter, runMode }) {
  // The trusted SDK Location can be a host wrapper rather than a plain
  // record. Copy only these two bootstrap facts; never unwrap tool inputs.
  const { directory, project } = context.location;
  const resolveScope = makePlaybookScope({ getSessionInfo, location: { directory, project: { id: project?.id } } });
  const library = createPlaybookLibrary({ db, resolveScope, initialize: true });
  const options = { db, library, resolveScope, assignmentAdapter, runMode, initialize: true };
  // Both controllers call the relevant check while owning BEGIN IMMEDIATE.
  // This preserves one exact key per manager/project across the two private
  // stage formats without a reservation surviving an invalid request.
  const fenceFor = table => ({ manager, projectID, key }) => !db.prepare(`SELECT 1 FROM main.${table}
    WHERE manager_session=? AND project_id=? AND idempotency_key=? LIMIT 1`).get(manager, projectID, key);
  const single = createPlaybookRuns({ ...options, prepareFence: fenceFor('crew_playbook_graph_runs') });
  const fileStore = createPlaybookFileStore({ db, initialize: true });
  const graph = createPlaybookGraphRuns({ ...options, fileStore, prepareFence: fenceFor('crew_playbook_runs') });
  const byID = input => typeof input.run_id === 'string' && input.run_id.startsWith('pbgraph_') ? graph : single;
  const runs = Object.freeze({
    prepare: (input, call) => (Object.hasOwn(input, 'workers') ? graph : single).prepare(input, call),
    read: (input, call) => byID(input).read(input, call),
    advance: (input, call) => byID(input).advance(input, call),
    replace: (input, call) => {
      if (byID(input) !== graph) throw new ManagerControlError('Replacement is only available for an exact graph run.');
      return graph.replace(input, call);
    },
    decision: (input, call) => {
      if (byID(input) !== graph) throw new ManagerControlError('Decision readiness is only available for an exact graph run.');
      return graph.decisionCandidate(input, call);
    },
  });
  const fileMethod = method => (input, call) => {
    if (byID(input) !== graph) throw new ManagerControlError('File snapshots are only available for an exact graph run.');
    return method(input, call);
  };
  return Object.freeze([...createPlaybookTools({ library, runs }), createPlaybookFileTool({
    uploadFile: fileMethod(graph.uploadFile), readFile: fileMethod(graph.readFile),
  })]);
}
