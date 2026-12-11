import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPlaybookFileTool, createPlaybookTools } from '../../src/messaging/playbooks/host-tools.js';

const read = relative => readFileSync(new URL(relative, import.meta.url), 'utf8').replaceAll('\r\n','\n');

test('the documented book-swap deliverable is exactly what the native pilot submits', () => {
  const corpus = JSON.parse(read('../../scripts/fixtures/playbook-book-swap.json'));
  const doc = read('../../docs/session-crew-playbook-pilot.md');
  const rendered = /^```markdown\n([\s\S]+?)\n```$/m.exec(doc)?.[1];
  assert.equal(rendered,corpus.final);
  const date = new Date(Date.UTC(2027,2,13));
  assert.equal(date.getUTCDay(),6);
  assert.match(corpus.final,/Saturday, 13 March 2027, from 11:00 to 13:00 local time/);
});

test('the source skill companion names real stage tools and the portable skill does not assume them', () => {
  const noop = async () => {};
  const descriptors = [...createPlaybookTools({library:{save:noop,read:noop,list:noop},runs:{prepare:noop,read:noop,advance:noop,replace:noop,decision:noop}}),
    createPlaybookFileTool({uploadFile:noop,readFile:noop})];
  const index = new Map(descriptors.map(descriptor=>[descriptor.name,descriptor]));
  const skill = read('../../skills/session-link-manager/SKILL.md');
  assert.match(skill,/## Check for reusable playbooks/);
  assert.doesNotMatch(skill,/`session_link_playbook_[a-z]+`/);
  const section = read('../../skills/session-link-manager/PLAYBOOKS.md');
  for(const [,name] of section.matchAll(/`(session_link_playbook_[a-z]+)`/g)) assert(index.has(name),name);
  const run = index.get('session_link_playbook_run').input.properties;
  for(const action of ['prepare','read','advance','replace','decision']){
    assert(run.action.enum.includes(action),action);
    assert(section.includes(`action: "${action}"`),action);
  }
  assert(!run.action.enum.some(action=>['accept','approve','decline'].includes(action)));
  for(const name of ['team','workflow','brief','idempotency_key','workers','attempt_id','step_id','worker','reason']) assert(Object.hasOwn(run,name),name);
  const file = index.get('session_link_playbook_file').input.properties;
  for(const name of ['run_id','attempt_id','step_id','content_base64']) assert(Object.hasOwn(file,name),name);
  assert(Object.hasOwn(index.get('session_link_playbook_save').input.properties,'expectedRevision'));
  assert.match(section,/Ready does not mean approved or published/);
});
