import assert from 'node:assert/strict';

// Only evaluate the declaration from a trusted, local test bundle.
export function readGuiDefinition(source, pluginID) {
  const marker = 'const DEFINITION = ';
  const anchor = source.indexOf(marker);
  assert.notEqual(anchor, -1, 'the GUI definition must be present');
  const body = source.slice(anchor + marker.length);
  const end = /\r?\n};\r?\n/.exec(body);
  assert(end, 'the GUI definition must have a closing delimiter');
  return new Function('PLUGIN_ID', 'ANY_OBJECT', 'return ' + body.slice(0, end.index + end[0].length))(pluginID, { type: 'object' });
}
