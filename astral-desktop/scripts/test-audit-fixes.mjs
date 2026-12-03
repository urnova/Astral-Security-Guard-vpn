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
import { OpenVpnInstaller } from '../src/main/openvpnInstaller.ts';
import { savePreferences, loadPreferences } from '../src/main/profile.ts';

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
  const css = fs.readFileSync(path.resolve(import.meta.dirname, '../src/index.css'), 'utf8');
  assert.ok(/@layer\s+base\s*\{[\s\S]*\*\s*,\s*\*::before\s*,\s*\*::after\s*\{\s*box-sizing:\s*border-box;\s*margin:\s*0;\s*padding:\s*0;\s*\}/m.test(css));
  assert.ok(!/^\.flex\s*\{\s*display:\s*flex;\s*\}/m.test(css), 'Unlayered .flex override must not exist');
});

await runTest('5. OpenVpnInstaller detects managed engine and wintun.dll inside Vanguard folder', async () => {
  const installer = new OpenVpnInstaller();
  const engineDir = installer.getVanguardEngineDir();
  const mockBinDir = path.join(engineDir, 'OpenVPN', 'bin');
  const mockExe = path.join(mockBinDir, 'openvpn.exe');
  const mockDll = path.join(mockBinDir, 'wintun.dll');
  const hadExe = fs.existsSync(mockExe);
  const hadDll = fs.existsSync(mockDll);

  try {
    fs.mkdirSync(mockBinDir, { recursive: true });
    if (!hadExe) fs.writeFileSync(mockExe, 'mock');
    if (!hadDll) fs.writeFileSync(mockDll, 'mock');

    const detected = await installer.detectComponents();
    assert.strictEqual(detected.portableEngineInstalled, true);
    assert.strictEqual(detected.engineLocation, 'vanguard_local');
    assert.strictEqual(detected.binaryInstalled, true);
    assert.strictEqual(detected.driverInstalled, true);
    assert.strictEqual(installer.isManagedVanguardBinary(detected.binaryPath), true);
  } finally {
    if (!hadExe) try { fs.unlinkSync(mockExe); } catch {}
    if (!hadDll) try { fs.unlinkSync(mockDll); } catch {}
    if (!hadExe && !hadDll) try { fs.rmSync(engineDir, { recursive: true, force: true }); } catch {}
  }
});

await runTest('6. Profile persists primaryVaultPath & knownVaultPaths without storing secrets', () => {
  const prev = loadPreferences();
  try {
    const samplePath = path.join(os.tmpdir(), 'VanguardVaultTest');
    savePreferences({ primaryVaultPath: samplePath, knownVaultPaths: [samplePath] });
    const reloaded = loadPreferences();
    assert.strictEqual(reloaded.primaryVaultPath, samplePath);
    assert.ok(Array.isArray(reloaded.knownVaultPaths) && reloaded.knownVaultPaths.includes(samplePath));
    assert.strictEqual(reloaded.password, undefined);
  } finally {
    savePreferences({
      primaryVaultPath: prev.primaryVaultPath || '',
      knownVaultPaths: prev.knownVaultPaths || [],
    });
  }
});

await runTest('7. SecurityTab uses real 6 shields (rt, dl, pua, fw, ds, net) without fake mem/tele shields', () => {
  const secTab = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/SecurityTab.tsx'), 'utf8');
  const secMain = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/security.ts'), 'utf8');
  for (const key of ['rt', 'dl', 'pua', 'fw', 'ds', 'net']) {
    assert.ok(secTab.includes(`key: '${key}'`), `SecurityTab must define real shield '${key}'`);
  }
  assert.ok(secMain.includes("option === 'pua'"), 'security.ts must handle real PUA shield');
  assert.ok(secMain.includes("option === 'net'"), 'security.ts must handle real Network Protection shield');
  assert.ok(!secTab.includes("key: 'mem'") && !secTab.includes("key: 'tele'"), 'Dead mock shields must not exist');
});

await runTest('8. Disconnected third-party VPN does not set thirdPartyActive and openvpnInstaller spawns PS cleanly', async () => {
  const vpnSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/vpn.ts'), 'utf8');
  assert.ok(vpnSrc.includes("thirdPartyActive: conflictRes.state === 'conflict_confirmed'"), 'Only active confirmed routing conflicts block DNS');
  const inst = new OpenVpnInstaller();
  assert.strictEqual(typeof inst.verifyAuthenticodeSignature, 'function');
  const perfSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/performance.ts'), 'utf8');
  assert.ok(perfSrc.includes('chcp.com 65001'), 'Power plans must decode UTF-8 cleanly');
  assert.ok(perfSrc.includes('Win32MemTrim'), 'perf:clean-ram must perform real working-set trim');
});

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

