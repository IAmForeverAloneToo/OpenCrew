import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { HANDOFF_CHECKS, HANDOFF_MANIFEST_SHA256, HANDOFF_QUALIFICATION_SOURCE_FILES, handoffSourceSeal, readHandoffProof } from '../../scripts/session-crew-handoff-proof.mjs';
import { PRODUCTION_HOST, PRODUCTION_MANIFEST } from '../../scripts/session-crew-production-proof.mjs';

test('the cutover witness pins the package, the source, the host and every completed native check', t => {
  const parent = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : tmpdir();
  const owned = fs.mkdtempSync(path.join(parent, 'crew-handoff-proof-test-'));
  t.after(() => fs.rmSync(owned, { recursive: true, force: true }));
  const file = path.join(owned, 'handoff-release-qualification.json');
  const fixture = {
    complete: true, synthetic: true, simulation: true, phase: 'complete', baseline: PRODUCTION_MANIFEST,
    hostSha256: PRODUCTION_HOST, manifestSha256: HANDOFF_MANIFEST_SHA256, manifestFiles: 34, mailboxMode: 'paused',
    nativeAdmissions: 5, ownedProcessesExited: 6, checks: HANDOFF_CHECKS, sourceSha256: handoffSourceSeal(),
  };
  const write = patch => {
    const bytes = JSON.stringify({ ...fixture, ...patch });
    fs.writeFileSync(file, bytes);
    return createHash('sha256').update(bytes).digest('hex');
  };
  assert.deepEqual(readHandoffProof(file, write({})), { manifestSha256: fixture.manifestSha256, hostSha256: PRODUCTION_HOST });
  assert.throws(() => readHandoffProof(file, '0'.repeat(64)), /SHA-256 differs/);
  for (const patch of [{ complete:false }, { checks: HANDOFF_CHECKS.slice(0,-1) }, { sourceSha256:'e'.repeat(64) },
    { manifestSha256:'a'.repeat(64) }, { extra:true },
    { hostSha256:'a'.repeat(64) }, { baseline:'a'.repeat(64) }, { ownedProcessesExited:5 }, { nativeAdmissions:6 }, { mailboxMode:'active' }]) {
    assert.throws(() => readHandoffProof(file,write(patch)), /exact Windows handoff switch and rollback/);
  }
});

test('qualification source seal covers the reachable relative import inventory', () => {
  const root=fileURLToPath(new URL('../../',import.meta.url));
  const inventory=new Set(HANDOFF_QUALIFICATION_SOURCE_FILES);
  for(const file of inventory){
    const source=fs.readFileSync(path.join(root,file),'utf8');
    // This assembly uses static imports and literal dynamic import paths;
    // separately shipped artifacts are verified by their manifest digests.
    for(const [,specifier] of source.matchAll(/(?:\bfrom\s*|\bimport\(\s*)['"](\.\.?\/[^'"\r\n]+)['"]/g)){
      const relative=path.posix.normalize(path.posix.join(path.posix.dirname(file),specifier));
      assert(inventory.has(relative),`${file} imports ${relative}, which must be sealed by the handoff receipt`);
    }
  }
});
