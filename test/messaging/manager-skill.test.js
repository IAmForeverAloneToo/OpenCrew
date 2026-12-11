// The OpenCrew skills are read by models, so a wrong tool or argument name in
// them costs a failed call or a wrong action. These checks keep the skills in
// step with the tools the plugin actually registers.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { createHost } from './e2e-host.js';
import { BASE_TOOLS, TOOL_GROUPS } from '../../src/messaging/tool-visibility.js';

function readSkill(name) {
  const dir = new URL(`../../skills/${name}/`, import.meta.url);
  const text = readFileSync(new URL('SKILL.md', dir), 'utf8');
  const references = existsSync(new URL('references/', dir))
    ? readdirSync(new URL('references/', dir)).sort()
      .map(file => ({ name: `${name}/references/${file}`, text: readFileSync(new URL(`references/${file}`, dir), 'utf8') }))
    : [];
  return { name, dir, text, references, files: [{ name: `${name}/SKILL.md`, text }, ...references] };
}

const manager = readSkill('opencrew-manager');
const messaging = readSkill('opencrew-messaging');
const skills = [manager, messaging];

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert(match, 'SKILL.md starts with frontmatter');
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (pair) fields[pair[1]] = pair[2];
  }
  return { fields, body: text.slice(match[0].length) };
}

test('each skill frontmatter names the skill by its folder and says when to load it', () => {
  for (const skill of skills) {
    const { fields } = frontmatter(skill.text);
    assert.equal(fields.name, skill.name);
    assert.match(fields.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    // OpenCode lists the description at every model step of every session.
    assert(fields.description.length > 80 && fields.description.length <= 400, `${skill.name} description is ${fields.description.length} chars`);
    assert.doesNotMatch(fields.description, /[<>]/, 'no XML-like text in the description');
    assert.match(fields.description, /\bLoad it\b/);
  }
});

test('the two skills split the work: messaging never loads for crew work, the manager never for plain messages', () => {
  const managerWhen = frontmatter(manager.text).fields.description;
  const messagingWhen = frontmatter(messaging.text).fields.description;
  assert.match(managerWhen, /hiring|assign/);
  assert.match(messagingWhen, /Not needed .*hire and assign/);
  assert.doesNotMatch(managerWhen, /\bconverse\b|\bbroadcast\b/);
});

test('SKILL.md files stay small and link each reference file once, one level deep', () => {
  // A body is re-read on every turn after it loads; keep detail in references.
  const limits = new Map([['opencrew-manager', 4500], ['opencrew-messaging', 3000]]);
  for (const skill of skills) {
    const { body } = frontmatter(skill.text);
    assert(body.length <= limits.get(skill.name), `${skill.name} SKILL.md body is ${body.length} chars`);
    const linked = [...body.matchAll(/\]\((references\/[a-z-]+\.md)\)/g)].map(match => `${skill.name}/${match[1]}`);
    assert.deepEqual([...new Set(linked)].sort(), skill.references.map(file => file.name));
    for (const file of skill.references) assert.doesNotMatch(file.text, /\]\((?!https?:)[^)]+\.md\)/, `${file.name} links no further files`);
  }
});

test('every tool, argument and value the skills name exists in the registered tools', async t => {
  const host = await createHost(t, { label: 'skill' });
  const { tools } = await host.start();
  const names = new Set(tools.keys());
  const props = new Map();
  for (const def of tools.values()) {
    for (const [key, schema] of Object.entries(def.input?.properties ?? {})) {
      const values = props.get(key) ?? new Set();
      for (const value of schema.enum ?? []) values.add(value);
      props.set(key, values);
    }
  }
  const files = skills.flatMap(skill => skill.files);
  for (const file of files) {
    // `opencrew_x`: a registered tool.
    for (const [, name] of file.text.matchAll(/`(opencrew_[a-z_]+)`/g)) {
      assert(names.has(name), `${file.name} names unregistered tool ${name}`);
    }
    // `key: "value"` or `key: value`: a real argument, and a real enum value where it has one.
    for (const [, key, value] of file.text.matchAll(/`([a-z_]+): "?([^"`]*)"?`/g)) {
      assert(props.has(key), `${file.name} uses unknown argument ${key}`);
      const values = props.get(key);
      if (values.size) assert(values.has(value), `${file.name}: ${key} has no value "${value}"`);
    }
    // A bare snake_case `name`: an argument (or a tool), never a stale one.
    for (const [, word] of file.text.matchAll(/`([a-z]+_[a-z_]+)`/g)) {
      if (word.startsWith('opencrew_')) continue;
      assert(props.has(word), `${file.name} names unknown argument ${word}`);
    }
  }
  // Every tool is covered by a skill.
  const covered = new Set(files.flatMap(file => [...file.text.matchAll(/`(opencrew_[a-z_]+)`/g)].map(match => match[1])));
  // Worker-side tools are explained by the messages that ask for them.
  const workerSide = new Set(['opencrew_report']);
  for (const name of names) assert(covered.has(name) || workerSide.has(name), `no skill guidance for ${name}`);
});

test('the messaging skill names only tools a session that runs no crew can be shown', () => {
  const messagingTools = new Set([...BASE_TOOLS, ...TOOL_GROUPS
    .filter(group => ['conversation', 'answer', 'collect'].includes(group.id)).flatMap(group => group.tools)]);
  for (const file of messaging.files) {
    for (const [, name] of file.text.matchAll(/`(opencrew_[a-z_]+)`/g)) {
      if (name === 'opencrew_hire') continue;
      assert(messagingTools.has(name), `${file.name} names crew tool ${name}`);
    }
  }
});
