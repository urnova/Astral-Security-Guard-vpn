import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { communityVpnEngine } from '../src/main/communityVpnEngine.ts';
import {
  getQuarantineDirectory,
  listQuarantinedFiles,
  restoreQuarantinedFile,
  deleteQuarantinedFile,
} from '../src/main/scanSession.ts';
import { VpnRoutingEngine } from '../src/main/vpnRouting.ts';

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  OK ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL ${name}:`, err.message);
    failed++;
  }
}

console.log('=== Tests de Non-Régression Audit Vanguard ===\n');

await runTest('1. OpenVPN binary lookup excludes NordVPN proprietary binary', () => {
  const bin = communityVpnEngine.findOpenVpnBinary();
  if (bin !== null) {
    assert.ok(!/nordvpn/i.test(bin), `findOpenVpnBinary must not return NordVPN binary: ${bin}`);
  }
});

await runTest('2. Third-party VPN conflict detection flags NordLynx/NordWhisper adapters', () => {
  const conflict = VpnRoutingEngine.evaluateThirdPartyConflict(
    [{ destinationPrefix: '0.0.0.0/0', interfaceAlias: 'NordWhisper', nextHop: '10.5.0.1' }],
    [{ name: 'NordVPN', alias: 'NordWhisper' }]
  );
  assert.strictEqual(conflict.state, 'conflict_confirmed');
  assert.strictEqual(conflict.vpnName, 'NordVPN');
});

await runTest('3. Quarantine traversal is rejected and list/restore work inside quarantine dir', async () => {
  const traversalRestore = await restoreQuarantinedFile('..\\..\\Windows\\System32\\cmd.exe');
  assert.strictEqual(traversalRestore.success, false);

  const qDir = getQuarantineDirectory();
  const token = `audit_test_${Date.now()}.vanguard_quarantine`;
  const qPath = path.join(qDir, token);
  const origTarget = path.join(os.tmpdir(), `vanguard_restore_${Date.now()}.txt`);

  fs.writeFileSync(qPath, 'isolated-test-payload', 'utf8');
  fs.writeFileSync(
    `${qPath}.meta.json`,
    JSON.stringify({
      originalName: path.basename(origTarget),
      originalPath: origTarget,
      threatName: 'Test.Audit.Item',
      sha256: 'abc123',
      sizeBytes: 22,
      quarantinedAtUtc: new Date().toISOString(),
    }),
    'utf8'
  );

  try {
    const listed = listQuarantinedFiles();
    assert.ok(listed.some((item) => item.id === token), 'Quarantined test item should be listed');

    const restored = await restoreQuarantinedFile(token);
    assert.strictEqual(restored.success, true);
    assert.strictEqual(fs.existsSync(origTarget), true);

    const noopDelete = await deleteQuarantinedFile(token);
    assert.strictEqual(noopDelete.success, true);
  } finally {
    try { fs.unlinkSync(qPath); } catch {}
    try { fs.unlinkSync(`${qPath}.meta.json`); } catch {}
    try { fs.unlinkSync(origTarget); } catch {}
  }
});

await runTest('4. index.css wraps box-sizing/margin/padding reset inside @layer base', () => {
  const css = fs.readFileSync('f:/code/Astral-Security-Guard-vpn-main/astral-desktop/src/index.css', 'utf8');
  assert.ok(/@layer\s+base\s*\{[\s\S]*\*\s*,\s*\*::before\s*,\s*\*::after\s*\{\s*box-sizing:\s*border-box;\s*margin:\s*0;\s*padding:\s*0;\s*\}/m.test(css));
  assert.ok(!/^\.flex\s*\{\s*display:\s*flex;\s*\}/m.test(css), 'Unlayered .flex override must not exist');
});

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

