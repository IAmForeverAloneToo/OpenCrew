// The opencrew-manager skill is read by models, so a wrong tool or argument
// name in it costs a failed call or a wrong action. These checks keep the
// skill in step with the tools the plugin actually registers.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { createHost } from './e2e-host.js';

const SKILL_DIR = new URL('../../skills/opencrew-manager/', import.meta.url);
const skillText = readFileSync(new URL('SKILL.md', SKILL_DIR), 'utf8');
const references = readdirSync(new URL('references/', SKILL_DIR)).sort()
  .map(name => ({ name: `references/${name}`, text: readFileSync(new URL(`references/${name}`, SKILL_DIR), 'utf8') }));
const files = [{ name: 'SKILL.md', text: skillText }, ...references];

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

test('the skill frontmatter names the skill by its folder and says when to load it', () => {
  const { fields } = frontmatter(skillText);
  assert.equal(fields.name, 'opencrew-manager');
  assert.match(fields.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  // OpenCode lists the description at every model step of every session.
  assert(fields.description.length > 80 && fields.description.length <= 400, `description is ${fields.description.length} chars`);
  assert.doesNotMatch(fields.description, /[<>]/, 'no XML-like text in the description');
  assert.match(fields.description, /\bLoad it\b/);
});

test('SKILL.md stays small and links each reference file once, one level deep', () => {
  const { body } = frontmatter(skillText);
  // The body is re-read on every manager turn after it loads; keep detail in references.
  assert(body.length <= 4500, `SKILL.md body is ${body.length} chars`);
  const linked = [...body.matchAll(/\]\((references\/[a-z-]+\.md)\)/g)].map(match => match[1]);
  assert.deepEqual([...new Set(linked)].sort(), references.map(file => file.name));
  for (const name of linked) assert(existsSync(new URL(name, SKILL_DIR)), name);
  for (const file of references) assert.doesNotMatch(file.text, /\]\((?!https?:)[^)]+\.md\)/, `${file.name} links no further files`);
});

test('every tool, argument and value the skill names exists in the registered tools', async t => {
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
  for (const file of files) {
    // `opencrew_x`: a registered tool.
    for (const [, name] of file.text.matchAll(/`(opencrew_[a-z_]+)`/g)) {
      assert(names.has(name), `${file.name} names unregistered tool ${name}`);
    }
    // `key: "value"`: a real argument, and a real enum value where it has one.
    for (const [, key, value] of file.text.matchAll(/`([a-z_]+): "([^"]*)"`/g)) {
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
  // Every tool is covered by SKILL.md or a reference file.
  const covered = new Set(files.flatMap(file => [...file.text.matchAll(/`(opencrew_[a-z_]+)`/g)].map(match => match[1])));
  // Worker-side tools are explained by the messages that ask for them.
  const workerSide = new Set(['opencrew_report']);
  for (const name of names) assert(covered.has(name) || workerSide.has(name), `no skill guidance for ${name}`);
});
