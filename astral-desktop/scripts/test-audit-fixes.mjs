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
import { OpenVpnManagementClient } from '../src/main/openvpnManagement.ts';
import { OpenVpnInstaller, OFFICIAL_WINTUN_PACKAGE } from '../src/main/openvpnInstaller.ts';
import { buildPresentMonArgs } from '../src/main/presentmonEngine.ts';
import { classifyVaultFile, shredAndRemoveFile } from '../src/main/vault/vaultManager.ts';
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

await runTest('9. Wintun fallback package targets official signed WireGuard builds', () => {
  assert.ok(OFFICIAL_WINTUN_PACKAGE.downloadUrl.startsWith('https://www.wintun.net/builds/wintun-'));
  assert.ok(OFFICIAL_WINTUN_PACKAGE.expectedSignerSubjects.includes('WireGuard LLC'));
  const inst = new OpenVpnInstaller();
  assert.strictEqual(typeof inst.installWintunIntoBinDir, 'function');
});

await runTest('10. PresentMon 2 CLI uses double-dash options and preload allows overlay-presentmon', () => {
  const pidArgs = buildPresentMonArgs(4242);
  assert.ok(pidArgs.includes('--process_id') && pidArgs.includes('4242'));
  assert.ok(pidArgs.includes('--output_stdout') && pidArgs.includes('--v1_metrics'));
  assert.ok(!pidArgs.includes('-process_id') && !pidArgs.includes('-output_stdout'));

  const fgArgs = buildPresentMonArgs(0);
  assert.ok(!fgArgs.includes('--process_id'));
  assert.ok(fgArgs.includes('--exclude') && fgArgs.includes('--v1_metrics'));

  const preloadSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/preload/index.ts'), 'utf8');
  assert.ok(preloadSrc.includes("'overlay-presentmon'"), 'Preload must whitelist overlay-presentmon');
});

await runTest('11. Vault classifies media/docs for inline playback and shreds temporary files securely', () => {
  assert.deepStrictEqual(classifyVaultFile('chanson.mp3'), { category: 'audio', mimeType: 'audio/mpeg', canInlinePreview: true });
  assert.deepStrictEqual(classifyVaultFile('clip.mp4'), { category: 'video', mimeType: 'video/mp4', canInlinePreview: true });
  assert.deepStrictEqual(classifyVaultFile('photo.png'), { category: 'image', mimeType: 'image/png', canInlinePreview: true });
  assert.deepStrictEqual(classifyVaultFile('contrat.pdf'), { category: 'pdf', mimeType: 'application/pdf', canInlinePreview: true });
  assert.deepStrictEqual(classifyVaultFile('rapport.docx'), { category: 'other', mimeType: 'application/octet-stream', canInlinePreview: false });

  const tmpFile = path.join(os.tmpdir(), `vg_shred_test_${Date.now()}.tmp`);
  fs.writeFileSync(tmpFile, 'secret-vault-data-12345', 'utf8');
  assert.strictEqual(fs.existsSync(tmpFile), true);
  shredAndRemoveFile(tmpFile);
  assert.strictEqual(fs.existsSync(tmpFile), false);
});

await runTest('12. SettingsTab moves domain controls cleanly to SecurityTab and GamingTab', () => {
  const settingsSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/SettingsTab.tsx'), 'utf8');
  const secSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/SecurityTab.tsx'), 'utf8');
  const gamSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/GamingTab.tsx'), 'utf8');
  assert.ok(!settingsSrc.includes("activeSection === 'gaming'"), 'Gaming section should live in Performance/GamingTab');
  assert.ok(!settingsSrc.includes("activeSection === 'downloads'"), 'Scanner settings should live in SecurityTab');
  assert.ok(secSrc.includes("Téléchargements & USB"), 'SecurityTab must include Téléchargements & USB');
  assert.ok(gamSrc.includes("FPS & 1% Low") && gamSrc.includes("CPU / GPU / RAM"), 'GamingTab must host overlay metric toggles');
});

await runTest('13. OpenVpnManagementClient answers ENTER PASSWORD prompt without trailing newline', async () => {
  const net = await import('node:net');
  const receivedCommands = [];
  let serverSocket = null;

  const srv = net.createServer((sock) => {
    serverSocket = sock;
    // OpenVPN sends ENTER PASSWORD: without a trailing newline!
    sock.write('ENTER PASSWORD:');
    sock.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      receivedCommands.push(text);
      if (receivedCommands.length === 1) {
        sock.write('SUCCESS: password is correct\r\n>HOLD:Waiting for hold release:0\r\n');
      }
    });
  });

  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port;
  const client = new OpenVpnManagementClient();
  client['port'] = port;
  client['passwordSecret'] = 'test_secret_xyz';

  try {
    await client.connect(3000);
    await new Promise((r) => setTimeout(r, 160));
    const joined = receivedCommands.join('');
    assert.ok(joined.includes('test_secret_xyz\n'), `Expected secret reply, got: ${JSON.stringify(joined)}`);
    assert.ok(joined.includes('state on\n'), 'Expected state on command');
    assert.ok(joined.includes('hold release\n'), 'Expected hold release command');
  } finally {
    client.disconnect();
    if (serverSocket) serverSocket.destroy();
    srv.close();
  }
});

await runTest('14. installer.nsh preserves vpn-engine on updates and SpeedtestExecutor uses keepAlive 4MB upload', () => {
  const nsh = fs.readFileSync(path.resolve(import.meta.dirname, '../build/installer.nsh'), 'utf8');
  const ifNotIdx = nsh.indexOf('${ifNot} ${isUpdated}');
  const rmVpnIdx = nsh.indexOf('$APPDATA\\vanguard-core\\vpn-engine');
  assert.ok(ifNotIdx !== -1 && rmVpnIdx > ifNotIdx, 'vpn-engine deletion must stay inside ${ifNot} ${isUpdated}');

  const speedSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/speedtestEngine.ts'), 'utf8');
  assert.ok(speedSrc.includes('keepAlive: true'), 'Upload speedtest must use Keep-Alive Agent');
  assert.ok(speedSrc.includes('4 * 1024 * 1024'), 'Upload chunk size must be >= 4 MB to avoid TLS RTT bottlenecks');
});

await runTest('15. CommunityVpnEngine auto-fails over to another relay in same country on AUTH_FAILED', async () => {
  const { EventEmitter } = await import('node:events');
  const net = await import('node:net');

  const mkCfg = (ip) => Buffer.from(
    `client\ndev tun\nproto tcp\nremote ${ip} 443\ncipher AES-128-CBC\ndata-ciphers AES-128-CBC\nauth SHA1\n<ca>\n-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n</ca>\n`,
    'utf8'
  ).toString('base64');

  communityVpnEngine.setCachedServersForTest([
    { id: 'jp-1', hostname: 'jp1', ip: '192.0.2.10', country: 'Japan', countryCode: 'JP', pingMs: 10, speedMbps: 100, sessions: 155, uptimeHours: 10, qualityScore: 90, badges: [], disclaimer: '', lastTested: Date.now(), configBase64: mkCfg('192.0.2.10') },
    { id: 'jp-2', hostname: 'jp2', ip: '192.0.2.11', country: 'Japan', countryCode: 'JP', pingMs: 12, speedMbps: 100, sessions: 25, uptimeHours: 10, qualityScore: 90, badges: [], disclaimer: '', lastTested: Date.now(), configBase64: mkCfg('192.0.2.11') },
  ]);

  let attempt = 0;
  const mockServers = [];
  communityVpnEngine.setTestHooks({
    findBinary: () => 'C:\\OpenVPN\\bin\\openvpn.exe',
    ipFetcher: async () => (attempt <= 1 ? '1.1.1.1' : '203.0.113.5'),
    dnsTester: async () => true,
    routesFetcher: async () => [],
    ipv6Qualifier: async () => ({ state: 'unsupported_by_engine', leakConfirmed: false, riskWarning: false, details: 'ok' }),
    autoFallbackInTest: true,
    spawn: (_bin, args) => {
      attempt++;
      const currentAttempt = attempt;
      const port = parseInt(args[args.indexOf('--management') + 2], 10);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = null;
      proc.kill = () => {};

      const srv = net.createServer((sock) => {
        sock.on('error', () => {});
        sock.write('ENTER PASSWORD:');
        sock.on('data', (d) => {
          const t = d.toString('utf8');
          if (t.includes('signal SIGTERM')) {
            sock.write('SUCCESS: signal SIGTERM thrown\n');
            setImmediate(() => proc.emit('exit', 0));
            return;
          }
          if (!sock.authed) {
            sock.authed = true;
            sock.write('SUCCESS: password is correct\r\n');
            setImmediate(() => {
              if (currentAttempt === 1) {
                proc.stdout.emit('data', Buffer.from('AUTH: Received control message: AUTH_FAILED\n'));
                sock.write('>STATE:1730000001,EXITING,auth-failure,,\n');
                setTimeout(() => proc.emit('exit', 0), 20);
              } else {
                sock.write('>STATE:1730000002,CONNECTED,SUCCESS,10.8.0.2,192.0.2.11\n');
              }
            });
          }
        });
      });
      srv.listen(port, '127.0.0.1');
      mockServers.push(srv);
      return proc;
    },
  });

  try {
    const res = await communityVpnEngine.connect('jp-1');
    assert.strictEqual(res.success, true, `Expected failover connect to succeed, got: ${res.message}`);
    assert.strictEqual(attempt, 2, 'Should failover from jp-1 (AUTH_FAILED) to jp-2');
    assert.strictEqual(communityVpnEngine.getStatus().activeServer?.ip, '192.0.2.11');
  } finally {
    await communityVpnEngine.disconnect();
    communityVpnEngine.setTestHooks({});
    for (const s of mockServers) s.close();
  }
});

await runTest('16. OpenVpnManagementClient sends state/bytecount/hold strictly in lockstep on SUCCESS ack', async () => {
  const net = await import('node:net');
  const receivedOrder = [];
  let serverSocket = null;

  const srv = net.createServer((sock) => {
    serverSocket = sock;
    sock.write('ENTER PASSWORD:');
    sock.on('data', (chunk) => {
      const cmd = chunk.toString('utf8').trim();
      receivedOrder.push(cmd);
      if (cmd === 'lockstep_pw') {
        sock.write('SUCCESS: password is correct\r\n>HOLD:Waiting for hold release:0\r\n');
      } else if (cmd === 'state on') {
        assert.strictEqual(receivedOrder.includes('log on'), false, 'log on must NOT be pipelined before state on ack');
        sock.write('SUCCESS: real-time state notification set to ON\r\n');
      } else if (cmd === 'log on') {
        assert.strictEqual(receivedOrder.includes('bytecount 2'), false, 'bytecount 2 must NOT be pipelined before log on ack');
        sock.write('SUCCESS: real-time log notification set to ON\r\n');
      } else if (cmd === 'bytecount 2') {
        assert.strictEqual(receivedOrder.includes('hold release'), false, 'hold release must NOT be pipelined before bytecount 2 ack');
        sock.write('SUCCESS: bytecount interval changed\r\n');
      } else if (cmd === 'hold release') {
        sock.write('SUCCESS: hold release succeeded\r\n');
      }
    });
  });

  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const client = new OpenVpnManagementClient();
  client['port'] = srv.address().port;
  client['passwordSecret'] = 'lockstep_pw';

  try {
    await client.connect(3000);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepStrictEqual(receivedOrder, ['lockstep_pw', 'state on', 'log on', 'bytecount 2', 'hold release']);
  } finally {
    client.disconnect();
    if (serverSocket) serverSocket.destroy();
    srv.close();
  }
});

await runTest('17. CommunityVpnEngine auto-fails over to next live relay when first relay times out', async () => {
  const { EventEmitter } = await import('node:events');
  const net = await import('node:net');

  const mkCfg = (ip) => Buffer.from(
    `client\ndev tun\nproto tcp\nremote ${ip} 443\ncipher AES-128-CBC\ndata-ciphers AES-128-CBC\nauth SHA1\n<ca>\n-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n</ca>\n`,
    'utf8'
  ).toString('base64');

  communityVpnEngine.setCachedServersForTest([
    { id: 'jp-timeout', hostname: 'jp-t', ip: '192.0.2.20', country: 'Japan', countryCode: 'JP', pingMs: 10, speedMbps: 100, sessions: 5, uptimeHours: 10, qualityScore: 90, badges: [], disclaimer: '', lastTested: Date.now(), configBase64: mkCfg('192.0.2.20') },
    { id: 'jp-alive', hostname: 'jp-a', ip: '192.0.2.21', country: 'Japan', countryCode: 'JP', pingMs: 12, speedMbps: 100, sessions: 12, uptimeHours: 10, qualityScore: 90, badges: [], disclaimer: '', lastTested: Date.now(), configBase64: mkCfg('192.0.2.21') },
  ]);

  let attempt = 0;
  const mockServers = [];
  communityVpnEngine.setTestHooks({
    findBinary: () => 'C:\\OpenVPN\\bin\\openvpn.exe',
    ipFetcher: async () => (attempt <= 1 ? '1.1.1.1' : '203.0.113.21'),
    dnsTester: async () => true,
    routesFetcher: async () => [],
    ipv6Qualifier: async () => ({ state: 'unsupported_by_engine', leakConfirmed: false, riskWarning: false, details: 'ok' }),
    timeoutMs: 120,
    autoFallbackInTest: true,
    spawn: (_bin, args) => {
      attempt++;
      const currentAttempt = attempt;
      const port = parseInt(args[args.indexOf('--management') + 2], 10);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = null;
      proc.kill = () => {};

      const srv = net.createServer((sock) => {
        sock.on('error', () => {});
        sock.write('ENTER PASSWORD:');
        sock.on('data', (d) => {
          const t = d.toString('utf8');
          if (t.includes('signal SIGTERM')) {
            sock.write('SUCCESS: signal SIGTERM thrown\n');
            setImmediate(() => proc.emit('exit', 0));
            return;
          }
          if (!sock.authed) {
            sock.authed = true;
            sock.write('SUCCESS: password is correct\r\n');
            if (currentAttempt === 2) {
              setImmediate(() => sock.write('>STATE:1730000002,CONNECTED,SUCCESS,10.8.0.2,192.0.2.21\n'));
            }
          }
        });
      });
      srv.listen(port, '127.0.0.1');
      mockServers.push(srv);
      return proc;
    },
  });

  try {
    const res = await communityVpnEngine.connect('jp-timeout');
    assert.strictEqual(res.success, true, `Expected failover after timeout to succeed, got: ${res.message}`);
    assert.strictEqual(attempt, 2, 'Should failover from jp-timeout to jp-alive');
    assert.strictEqual(communityVpnEngine.getStatus().activeServer?.ip, '192.0.2.21');
  } finally {
    await communityVpnEngine.disconnect();
    communityVpnEngine.setTestHooks({});
    for (const s of mockServers) s.close();
  }
});

await runTest('18. CommunityVpnEngine.connect(country:JP) selects best stable active relay over 0-session or saturated relays', async () => {
  const { EventEmitter } = await import('node:events');
  const net = await import('node:net');

  const mkCfg = (ip) => Buffer.from(
    `client\ndev tun\nproto tcp\nremote ${ip} 443\ncipher AES-128-CBC\ndata-ciphers AES-128-CBC\nauth SHA1\n<ca>\n-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n</ca>\n`,
    'utf8'
  ).toString('base64');

  communityVpnEngine.setCachedServersForTest([
    { id: 'jp-dead', hostname: 'jp0', ip: '192.0.2.30', country: 'Japan', countryCode: 'JP', pingMs: 5, speedMbps: 300, sessions: 0, uptimeHours: 1, qualityScore: 95, badges: [], disclaimer: '', lastTested: Date.now(), configBase64: mkCfg('192.0.2.30') },
    { id: 'jp-sat', hostname: 'jpS', ip: '192.0.2.31', country: 'Japan', countryCode: 'JP', pingMs: 8, speedMbps: 250, sessions: 220, uptimeHours: 40, qualityScore: 90, badges: [], disclaimer: '', lastTested: Date.now(), configBase64: mkCfg('192.0.2.31') },
    { id: 'jp-best', hostname: 'jpB', ip: '192.0.2.32', country: 'Japan', countryCode: 'JP', pingMs: 12, speedMbps: 240, sessions: 35, uptimeHours: 24, qualityScore: 92, badges: [], disclaimer: '', lastTested: Date.now(), configBase64: mkCfg('192.0.2.32') },
  ]);

  const mockServers = [];
  communityVpnEngine.setTestHooks({
    findBinary: () => 'C:\\OpenVPN\\bin\\openvpn.exe',
    ipFetcher: async () => '203.0.113.32',
    dnsTester: async () => true,
    routesFetcher: async () => [],
    ipv6Qualifier: async () => ({ state: 'unsupported_by_engine', leakConfirmed: false, riskWarning: false, details: 'ok' }),
    spawn: (_bin, args) => {
      const port = parseInt(args[args.indexOf('--management') + 2], 10);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = null;
      proc.kill = () => {};
      const srv = net.createServer((sock) => {
        sock.on('error', () => {});
        sock.write('ENTER PASSWORD:');
        sock.on('data', (d) => {
          const t = d.toString('utf8');
          if (t.includes('signal SIGTERM')) {
            sock.write('SUCCESS: signal SIGTERM thrown\n');
            setImmediate(() => proc.emit('exit', 0));
            return;
          }
          if (!sock.authed) {
            sock.authed = true;
            sock.write('SUCCESS: password is correct\r\n');
            setImmediate(() => sock.write('>STATE:1730000003,CONNECTED,SUCCESS,10.8.0.2,192.0.2.32\n'));
          }
        });
      });
      srv.listen(port, '127.0.0.1');
      mockServers.push(srv);
      return proc;
    },
  });

  try {
    const res = await communityVpnEngine.connect('country:JP');
    assert.strictEqual(res.success, true, `Expected country:JP connect to succeed, got: ${res.message}`);
    assert.strictEqual(communityVpnEngine.getStatus().activeServer?.ip, '192.0.2.32', 'Should automatically choose healthy active relay jp-best');
  } finally {
    await communityVpnEngine.disconnect();
    communityVpnEngine.setTestHooks({});
    for (const s of mockServers) s.close();
  }
});

await runTest('19. VpnTab uses flat country cards and runtime provisions VanguardOpenVPNService + Wintun adapter', () => {
  const vpnTab = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/VpnTab.tsx'), 'utf8');
  assert.ok(vpnTab.includes('CountryCard') && vpnTab.includes('country:${g.cc}'), 'VpnTab must use country-level selector cards');
  assert.ok(!vpnTab.includes('CountryRow') && !vpnTab.includes('ChevronDown'), 'VpnTab must not render collapsible IP dropdown rows');

  const instSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/openvpnInstaller.ts'), 'utf8');
  assert.ok(instSrc.includes('ensureVanguardTunnelRuntime'), 'OpenVpnInstaller must provide ensureVanguardTunnelRuntime');
  assert.ok(instSrc.includes('Vanguard Core Wintun') && instSrc.includes('VanguardOpenVPNService'), 'Runtime must provision dedicated Wintun adapter and VanguardOpenVPNService');

  const nsh = fs.readFileSync(path.resolve(import.meta.dirname, '../build/installer.nsh'), 'utf8');
  assert.ok(nsh.includes('VanguardOpenVPNService') && nsh.includes('Vanguard Core Wintun'), 'Uninstaller must clean up dedicated service and adapter on full uninstall');
});

await runTest('20. CommunityVpnEngine.normalizeRouteEntries maps PascalCase PowerShell fields for Wintun def1 routing', async () => {
  const { CommunityVpnEngine } = await import('../src/main/communityVpnEngine.ts');
  const normalized = CommunityVpnEngine.normalizeRouteEntries([
    { DestinationPrefix: '0.0.0.0/1', InterfaceAlias: 'Vanguard Core Wintun', InterfaceIndex: 33, NextHop: '10.211.1.38', RouteMetric: 0 },
    { DestinationPrefix: '128.0.0.0/1', InterfaceAlias: 'Vanguard Core Wintun', InterfaceIndex: 33, NextHop: '10.211.1.38', RouteMetric: 0 },
    { DestinationPrefix: '0.0.0.0/0', InterfaceAlias: 'Ethernet', InterfaceIndex: 9, NextHop: '192.168.1.254', RouteMetric: 0 },
  ]);
  const evalRes = VpnRoutingEngine.evaluateTargetRouting(normalized, { alias: 'Vanguard Core Wintun' });
  assert.strictEqual(evalRes.pattern, 'def1_pair');
  assert.strictEqual(evalRes.isCovered, true);
  assert.strictEqual(evalRes.physicalDefault0Preserved, true);
});

await runTest('21. CommunityVpnEngine.disconnect() permits clean updater shutdown when no tunnel process is active', async () => {
  const { lifecycleOrchestrator } = await import('../src/main/lifecycle.ts');
  lifecycleOrchestrator.resetForTesting();
  communityVpnEngine.setSessionActiveForTesting(true, true);

  const res = await communityVpnEngine.disconnect();
  assert.strictEqual(res.stoppedGracefully, true, 'Must succeed when no live tunnel process remains');
  assert.strictEqual(res.closurePermitted, true);

  // Also ensure failed skippable shutdown resets re-entrancy guard for retries
  lifecycleOrchestrator.registerHandlers({
    disconnectVpn: async () => ({ stoppedGracefully: false, restorationStatus: 'restauration_non_confirmee', closurePermitted: false }),
  });
  const failShutdown = await lifecycleOrchestrator.gracefulShutdown({ skipAppQuit: true, forceExitTimeoutMs: 2000 });
  assert.strictEqual(failShutdown.success, false);
  assert.strictEqual(lifecycleOrchestrator.isShuttingDown(), false, 'Failed skippable shutdown must release lock for retry');
  lifecycleOrchestrator.resetForTesting();
});

await runTest('22. AppTitlebar hides BÊTA PRÉ-RELEASE chip on stable releases (>=1.0.0)', () => {
  const tbSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/AppTitlebar.tsx'), 'utf8');
  assert.ok(tbSrc.includes("appVersion.includes('-') || appVersion.startsWith('0.')"), 'Titlebar must hide beta badge on stable versions');
});

await runTest('23. SecurityTab Test navigateur opens https://vanguardcore.astraltechnologie.fr/test-sentinel', () => {
  const secSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/SecurityTab.tsx'), 'utf8');
  assert.ok(secSrc.includes('https://vanguardcore.astraltechnologie.fr/test-sentinel'));
  assert.ok(!secSrc.includes('astral-security-guard-vpn.vercel.app'));
});

await runTest('24. Download allowlist ("Continuer quand même") & quarantine restore never re-block approved files', async () => {
  const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'vanguard-allow-test-'));
  const prevAppData = process.env.APPDATA;
  process.env.APPDATA = tmpAppData;
  try {
    const {
      createScanSession,
      allowSessionFile,
      quarantineSessionFile,
      restoreQuarantinedFile,
      isFileAllowedByUser,
      listQuarantinedFiles,
      clearAllSessionsForTest,
    } = await import('../src/main/scanSession.ts');
    const { scanSingleFile } = await import('../src/main/downloadScanner.ts');

    clearAllSessionsForTest();
    const sampleDir = path.join(tmpAppData, 'Downloads');
    fs.mkdirSync(sampleDir, { recursive: true });

    // Case A: File detected as suspect/threat -> user chooses "Continuer quand même"
    const approvedPath = path.join(sampleDir, 'vanguard-user-choice.pdf.exe');
    fs.writeFileSync(approvedPath, 'Benign payload for user override verification', 'utf-8');
    const preAllow = await scanSingleFile(approvedPath);
    assert.strictEqual(preAllow.status, 'suspect', 'Expected double extension before approval to be suspect');
    assert.ok(preAllow.scanId);

    const allowRes = await allowSessionFile(preAllow.scanId);
    assert.strictEqual(allowRes.success, true, `allowSessionFile failed: ${allowRes.error}`);
    assert.strictEqual(isFileAllowedByUser(approvedPath), true, 'Approved file must be persisted in allowlist');

    const postAllow = await scanSingleFile(approvedPath);
    assert.strictEqual(postAllow.status, 'safe', 'Re-scanning an explicitly approved file must remain safe');
    assert.strictEqual(postAllow.userAllowed, true, 'userAllowed flag must be set');

    // Case B: File quarantined -> restored -> must stay allowlisted and not re-flag
    const quarPath = path.join(sampleDir, 'vanguard-restore-check.pdf.exe');
    fs.writeFileSync(quarPath, 'Benign payload for quarantine restore verification', 'utf-8');
    const s2 = createScanSession(quarPath, { status: 'suspect', threatName: 'Double extension test' });
    const qRes = await quarantineSessionFile(s2.scanId);
    assert.strictEqual(qRes.success, true);

    const items = listQuarantinedFiles();
    assert.strictEqual(items.length, 1);
    const rRes = await restoreQuarantinedFile(items[0].id);
    assert.strictEqual(rRes.success, true, `Restore failed: ${rRes.error}`);

    const postRestore = await scanSingleFile(quarPath);
    assert.strictEqual(postRestore.status, 'safe', 'Restored file must not enter infinite re-block loop');
    assert.strictEqual(postRestore.userAllowed, true);
  } finally {
    process.env.APPDATA = prevAppData;
    try { fs.rmSync(tmpAppData, { recursive: true, force: true }); } catch {}
  }
});

await runTest('25. DownloadScanner read-only probe + non-blocking UI override in popup, modal & SecurityTab', () => {
  const scannerSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/downloadScanner.ts'), 'utf8');
  assert.ok(scannerSrc.includes("fs.openSync(filePath, 'r')"), 'Stabilization must use read-only probe');
  assert.ok(!scannerSrc.includes("fs.openSync(filePath, 'r+')"), 'Stabilization must never open write handle r+ on downloads');
  assert.ok(scannerSrc.includes("'download-scanner:allow'"), 'Must expose download-scanner:allow IPC');

  const popupSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/notificationWindow.ts'), 'utf8');
  assert.ok(popupSrc.includes('vanguard://allow') && popupSrc.includes('Continuer quand même'), 'Popup must offer Continuer quand même');

  const modalSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/DownloadScanModal.tsx'), 'utf8');
  assert.ok(modalSrc.includes('allowScannedFile') && modalSrc.includes('Installer / Continuer quand même'), 'Modal must offer Installer / Continuer quand même');

  const secSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/SecurityTab.tsx'), 'utf8');
  assert.ok(secSrc.includes('allowScannedFile') && secSrc.includes('Installer / Continuer quand même'), 'SecurityTab download zone must offer Installer / Continuer quand même');
});

await runTest('26. Website /test-sentinel serves binary Blobs and vercel.json excludes /downloads/ from HTML fallback', () => {
  const vercelJson = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../astral-website/vercel.json'), 'utf8'));
  const rewriteSrc = vercelJson.rewrites?.[0]?.source || '';
  assert.ok(rewriteSrc.includes('downloads/'), 'vercel.json SPA rewrite must exclude /downloads/ so static paths never return index.html');

  const testPageSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../../astral-website/src/pages/TestSecurityPage.tsx'), 'utf8');
  assert.ok(!testPageSrc.includes('href="/downloads/'), 'TestSecurityPage must not link to non-existent static /downloads HTML fallback');
  assert.ok(testPageSrc.includes('URL.createObjectURL') && testPageSrc.includes('60_000'), 'Blob download URLs must remain alive for Chromium');
  assert.ok(
    testPageSrc.includes('vanguard-test-suspect.pdf.exe') && testPageSrc.includes('vanguard-test-virus.exe'),
    'Must expose non-blocking Suspect Orange and Threat Red test vectors'
  );
});

await runTest('27. Two-tier Sentinel policy: Red auto-quarantines + restores cleanly, Orange holds execution ACL until approved', async () => {
  const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'vanguard-policy-test-'));
  const prevAppData = process.env.APPDATA;
  process.env.APPDATA = tmpAppData;
  try {
    const {
      scanSingleFile,
      applyDownloadProtectionPolicy,
    } = await import('../src/main/downloadScanner.ts');
    const {
      restoreQuarantinedFile,
      allowSessionFile,
      clearAllSessionsForTest,
    } = await import('../src/main/scanSession.ts');

    clearAllSessionsForTest();
    const dlDir = path.join(tmpAppData, 'Downloads');
    fs.mkdirSync(dlDir, { recursive: true });

    // 1. Red threat (Vanguard test vector) -> detected as threat -> auto-quarantined -> restorable without re-block
    const virusPath = path.join(dlDir, 'vanguard-test-virus.exe');
    fs.writeFileSync(virusPath, 'Test\r\nVANGUARD-SENTINEL-THREAT-TEST-VECTOR-V1\r\n', 'utf-8');
    const redResult = await applyDownloadProtectionPolicy(await scanSingleFile(virusPath));
    assert.strictEqual(redResult.status, 'threat');
    assert.strictEqual(redResult.autoQuarantined, true, 'Red threat must be auto-quarantined');
    assert.ok(redResult.quarantineId, 'quarantineId must be returned');
    assert.strictEqual(fs.existsSync(virusPath), false, 'Quarantined threat must no longer sit in Downloads');

    const restored = await restoreQuarantinedFile(redResult.quarantineId);
    assert.strictEqual(restored.success, true, `Restore failed: ${restored.error}`);
    assert.strictEqual(fs.existsSync(virusPath), true, 'File must be restored to Downloads');
    const recheckRed = await scanSingleFile(virusPath);
    assert.strictEqual(recheckRed.status, 'safe', 'Restored file must stay allowed by user');
    assert.strictEqual(recheckRed.userAllowed, true);

    // 2. Orange suspect (.pdf.exe) -> NOT auto-quarantined -> temporary execution ACL hold -> released cleanly on allow
    const suspectPath = path.join(dlDir, 'vanguard-test-suspect.pdf.exe');
    fs.writeFileSync(suspectPath, 'Benign suspect double extension test payload', 'utf-8');
    const orangeResult = await applyDownloadProtectionPolicy(await scanSingleFile(suspectPath));
    assert.strictEqual(orangeResult.status, 'suspect');
    assert.strictEqual(fs.existsSync(suspectPath), true, 'Orange suspect must remain in Downloads');
    if (process.platform === 'win32') {
      assert.strictEqual(orangeResult.executionHeld, true, 'Windows NTFS execution hold must be active until validated');
    }
    const allowOrange = await allowSessionFile(orangeResult.scanId);
    assert.strictEqual(allowOrange.success, true);
    const recheckOrange = await scanSingleFile(suspectPath);
    assert.strictEqual(recheckOrange.status, 'safe');
    assert.strictEqual(recheckOrange.userAllowed, true);
  } finally {
    process.env.APPDATA = prevAppData;
    try { fs.rmSync(tmpAppData, { recursive: true, force: true }); } catch {}
  }
});

await runTest('28. DownloadScanModal & SecurityTab avoid duplicate popups, broken btn classes, and wrong deleted icons', () => {
  const modalSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/DownloadScanModal.tsx'), 'utf8');
  assert.ok(!modalSrc.includes('"btn s"') && !modalSrc.includes('"btn danger"'), 'Must not use broken CSS classes btn s / btn danger');
  assert.ok(modalSrc.includes('if (d.shouldDisplayModal === false)'), 'Modal must skip displaying whenever shouldDisplayModal is false');

  const scannerSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/downloadScanner.ts'), 'utf8');
  assert.ok(scannerSrc.includes("currentConfig.discreteMode === 'notification' && ("), 'Must not duplicate in-app modal on top of desktop popup window');

  const secSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/SecurityTab.tsx'), 'utf8');
  assert.ok(secSrc.includes('rowIconEl') && secSrc.includes('isDeleted ? ('), 'Deleted/quarantined download items must render semantic icons instead of green checkmark');
});

await runTest('29. Multi-launcher game detection, EXE icons, running state/stop & GamingTab desktop power UX', async () => {
  const gamingSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/gaming.ts'), 'utf8');
  for (const marker of [
    'export function findBestGameExe(',
    'export function matchRunningProcessesToLibrary(',
    'LauncherInstalled.dat',
    'Ubisoft Game Launcher',
    'Electronic Arts',
    'GOG.com',
    'Battle.net',
    '.GamingRoot',
    'Minecraft',
    'Roblox',
    "ipcMain.handle('gaming:get-running-games'",
    "ipcMain.handle('gaming:stop-game'",
    "gaming:running-games-changed",
    'Jeu lancé — Boost automatique activé',
    'Jeu fermé — Boost automatique désactivé',
  ]) {
    assert.ok(gamingSrc.includes(marker), `gaming.ts missing expected multi-launcher/running marker: ${marker}`);
  }

  const libSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/GameLibraryTab.tsx'), 'utf8');
  for (const marker of ['game.iconUrl', 'En cours', 'Arrêter', 'gaming:running-games-changed', 'api?.stopGame']) {
    assert.ok(libSrc.includes(marker), `GameLibraryTab.tsx missing running/icon marker: ${marker}`);
  }

  const preloadSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/preload/index.ts'), 'utf8');
  assert.ok(preloadSrc.includes("'gaming:running-games-changed'") && preloadSrc.includes('stopGame:') && preloadSrc.includes('getRunningGames:'), 'Preload must expose stopGame/getRunningGames & channel whitelist');

  const perfMainSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/performance.ts'), 'utf8');
  assert.ok(perfMainSrc.includes('detectIsLaptop') && perfMainSrc.includes('Win32_Battery') && perfMainSrc.includes('isLaptop'), 'performance.ts must detect laptop vs desktop chassis');

  const gamTabSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/GamingTab.tsx'), 'utf8');
  assert.ok(gamTabSrc.includes('isLaptop === false') && gamTabSrc.includes('PC de bureau') && gamTabSrc.includes('api?.setAutoDetect'), 'GamingTab must hide power-plan picker on desktop and wire autoDetect');

  const profileSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/profile.ts'), 'utf8');
  assert.ok(profileSrc.includes('gamingAutoDetect: true'), 'Default gamingAutoDetect in profile.ts must be true');
  const prefs = loadPreferences();
  assert.strictEqual(typeof prefs.gamingAutoDetect, 'boolean', 'loadPreferences must return boolean gamingAutoDetect');
  // Test in an isolated APPDATA via child node process? Wait: verify legacy v1.0.4 migration logic directly too!
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vanguard-pref-'));
  try {
    const astralDir = path.join(tmpDir, 'AstralVanguard');
    fs.mkdirSync(astralDir, { recursive: true });
    fs.writeFileSync(path.join(astralDir, 'user-profile.json'), JSON.stringify({ gamingAutoDetect: false }), 'utf-8');
    const cp = await import('node:child_process');
    const scriptUrl = new URL('../src/main/profile.ts', import.meta.url).href;
    const out = cp.execFileSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', '-e', `import { loadPreferences } from ${JSON.stringify(scriptUrl)}; console.log(JSON.stringify(loadPreferences()));`],
      { env: { ...process.env, APPDATA: tmpDir }, encoding: 'utf8' }
    );
    const parsed = JSON.parse(out.trim().split(/\r?\n/).pop() || '{}');
    assert.strictEqual(parsed.gamingAutoDetect, true, 'Legacy <=1.0.4 profile must migrate gamingAutoDetect to true');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

await runTest('30. Updater fallback/channel UX and unified Maintenance disk cleanup tab', () => {
  const updaterSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/updater.ts'), 'utf8');
  assert.ok(updaterSrc.includes('fallbackUrl') && updaterSrc.includes('checkForUpdates'), 'updater.ts must provide fallbackUrl and recheck on channel change');

  const settingsSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/SettingsTab.tsx'), 'utf8');
  assert.ok(!settingsSrc.includes('"btn s"') && !settingsSrc.includes("'btn s'"), 'SettingsTab must not use broken btn s class');
  assert.ok(settingsSrc.includes('Installer et redémarrer') && settingsSrc.includes('Télécharger sur GitHub'), 'SettingsTab must expose install & GitHub fallback buttons');

  const modalSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/UpdateModal.tsx'), 'utf8');
  assert.ok(!modalSrc.includes('"btn s"') && modalSrc.includes('fallbackUrl'), 'UpdateModal must fix btn classes and support fallbackUrl');

  const appSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes("s?.status === 'downloaded'"), 'App.tsx must open UpdateModal on downloaded state');

  const perfTabSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/PerformanceTab.tsx'), 'utf8');
  assert.ok(perfTabSrc.includes('Nettoyage & Disques') && perfTabSrc.includes('Matériel & Pilotes'), 'PerformanceTab must unify Nettoyage & Disques and rename Matériel & Pilotes');
  assert.ok(!perfTabSrc.includes('Matériel & Disques'), 'Duplicate Matériel & Disques tab must be removed');
});

await runTest('31. EGLv2 Fortnite detection, deep Binaries/Win64 EXE scan, Xbox .GamingRoot/config, CSS tokens & unified Boost automations', () => {
  const cssSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/index.css'), 'utf8');
  for (const token of ['--fg-1:', '--fg-2:', '--okr:']) {
    assert.ok(cssSrc.includes(token), `index.css must define ${token} used by React tabs`);
  }

  const gamingSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/gaming.ts'), 'utf8');
  for (const marker of [
    'parseEpicV2Installations',
    'installations.jsonl',
    'product-art-cache.json',
    'parseXboxGameConfig',
    'parseGamingRootFolder',
    'collectGameExeAliases',
    'trimSystemMemoryWorkingSets',
    "ipcMain.handle('gaming:set-all-automations'",
    'applySessionBoostExtras',
    'restoreSessionBoostExtras',
  ]) {
    assert.ok(gamingSrc.includes(marker), `gaming.ts missing v1.0.6 marker: ${marker}`);
  }

  const gamTabSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/GamingTab.tsx'), 'utf8');
  for (const marker of [
    'auto-pack-toggle-btn',
    'Tout activer en même temps',
    'auto-suspend-browsers-toggle',
    'auto-hud-toggle',
    'auto-free-ram-toggle',
    'Intervalle de libération RAM',
  ]) {
    assert.ok(gamTabSrc.includes(marker), `GamingTab.tsx missing unified automation UI marker: ${marker}`);
  }

  const libTabSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/GameLibraryTab.tsx'), 'utf8');
  assert.ok(libTabSrc.includes('portraitBannerUrl') && libTabSrc.includes('isNativePortrait'), 'GameLibraryTab must handle portrait/landscape art cleanly');

  const pmSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/presentmonEngine.ts'), 'utf8');
  assert.ok(pmSrc.includes('FPS_WINDOW_MS') && pmSrc.includes('IGNORED_FPS_PROCESSES') && pmSrc.includes('strictProcessFilter'), 'PresentMonEngine must smooth FPS over sliding window and isolate processes');
});

await runTest('32. v1.0.7 fixes: anti-flap game loop, network ICMP/DNS/stack telemetry, disk-card cleanup UI, RAM countdown & Streamlabs splash updater', () => {
  const netSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/network.ts'), 'utf8');
  for (const marker of ['isOptimized', 'interfaceName:', 'dnsId:', 'ping.exe', "category: 'network'"]) {
    assert.ok(netSrc.includes(marker), `network.ts missing v1.0.7 marker: ${marker}`);
  }

  const gamingSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/gaming.ts'), 'utf8');
  for (const marker of ['missedTargetPolls', 'isPidAliveFast', 'cachedHardwareInfo', 'System\\\\BIOS']) {
    assert.ok(gamingSrc.includes(marker), `gaming.ts missing v1.0.7 marker: ${marker}`);
  }

  const pmSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/presentmonEngine.ts'), 'utf8');
  assert.ok(pmSrc.includes("'--help'") && pmSrc.includes('2500'), 'PresentMonEngine must probe --help and use fast 2500ms fallback');

  const idxSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/index.ts'), 'utf8');
  assert.ok(idxSrc.includes('ready-to-show') && idxSrc.includes('showInactive()'), 'Overlay window must reinforce topmost + showInactive');

  const perfTabSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/PerformanceTab.tsx'), 'utf8');
  assert.ok(perfTabSrc.includes('Sélection des disques à nettoyer') && perfTabSrc.includes('selectedDriveLetters') && perfTabSrc.includes('loadingHardware'), 'PerformanceTab must use disk selection cards and hardware loading spinner');
  assert.ok(!perfTabSrc.includes('Nettoyage ciblé par lecteur'), 'Bottom Nettoyage ciblé par lecteur section must be removed');

  const gamTabSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/GamingTab.tsx'), 'utf8');
  assert.ok(gamTabSrc.includes('Boost auto RAM actif') && gamTabSrc.includes('Prochaine libération dans'), 'GamingTab RAM card must display live next-trim countdown');

  const updSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/updater.ts'), 'utf8');
  assert.ok(updSrc.includes('spawnStreamlabsUpdateSplash') && updSrc.includes('VANGUARD_UPDATER_INSTALLER') && updSrc.includes("'/S'"), 'updater.ts must support Streamlabs-style silent splash updater');
});

await runTest('33. v1.0.8 fix: manual Boost vs autoDetect separation and suppression of stopped running games', () => {
  const gamingSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/gaming.ts'), 'utf8');
  for (const marker of [
    "let boostOrigin: 'none' | 'manual' | 'auto'",
    'suppressedAutoGameNames',
    'if (!autoDetectEnabled || boostOrigin === \'manual\')',
    "boostOrigin === 'auto' && !targetAliveNow",
    '!suppressedAutoGameNames.has(m.gameName.toLowerCase())',
  ]) {
    assert.ok(gamingSrc.includes(marker), `gaming.ts missing v1.0.8 auto/manual separation guard: ${marker}`);
  }

  const preloadSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/preload/index.ts'), 'utf8');
  assert.ok(preloadSrc.includes("ipcRenderer.invoke('gaming:get-auto-detect')") && preloadSrc.includes("ipcRenderer.invoke('gaming:set-auto-detect'"), 'preload/index.ts must expose getAutoDetect/setAutoDetect');
});

await runTest('34. v1.0.9 fixes: wscript splash updater with autoInstallOnAppQuit=false + Cyberpunk/7za false-positive rejection', async () => {
  const updSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/updater.ts'), 'utf8');
  assert.ok(updSrc.includes('autoUpdater.autoInstallOnAppQuit = false'), 'updater.ts must disable autoInstallOnAppQuit so electron-updater does not hijack restart');
  assert.ok(updSrc.includes('wscript.exe') && updSrc.includes('\\uFEFF') && updSrc.includes('VANGUARD_UPDATER_VBS'), 'updater.ts must launch UTF-8 BOM splash script via wscript.exe');

  const gamingSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/gaming.ts'), 'utf8');
  assert.ok(gamingSrc.includes('NON_GAME_STEAM_APPIDS') && gamingSrc.includes('NON_GAME_SUBDIRS') && gamingSrc.includes("'7za'"), 'gaming.ts must filter non-game Steam apps, utility subdirs, and 7za');

  // Vérification fonctionnelle réelle contre un faux dossier Cyberpunk 2077 contenant CrashReporter/7za.exe
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vanguard-cp2077-'));
  try {
    const fakeGameDir = path.join(tmpDir, 'Cyberpunk 2077');
    const crDir = path.join(fakeGameDir, 'bin', 'x64', 'CrashReporter');
    const binDir = path.join(fakeGameDir, 'bin', 'x64');
    fs.mkdirSync(crDir, { recursive: true });
    fs.writeFileSync(path.join(crDir, '7za.exe'), Buffer.alloc(64 * 1024));
    fs.writeFileSync(path.join(binDir, 'Cyberpunk2077.exe'), Buffer.alloc(400 * 1024));

    const ts = (await import('typescript')).default;
    const CRITICAL_SYSTEM_PROCESSES = new Set(['csrss', 'dwm', 'lsass', 'svchost', 'system', 'wininit', 'winlogon']);
    const startIdx = gamingSrc.indexOf('const HELPER_EXE_BLACKLIST = [');
    const endIdx = gamingSrc.indexOf('const localArtworkCache =');
    assert.ok(startIdx > 0 && endIdx > startIdx, 'Must locate matcher section in gaming.ts');
    const snippetTs = gamingSrc
      .slice(startIdx, endIdx)
      .replace(/^\s*export\s+/gm, '') + '\nmodule.exports = { collectGameExeAliases, matchRunningProcessesToLibrary };';
    const jsCode = ts.transpileModule(snippetTs, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const mod = { exports: {} };
    const cleanGameTitleStub = (t) => String(t || '').trim();
    new Function('module', 'exports', 'fs', 'path', 'EXCLUDED_PROCESSES', 'CRITICAL_SYSTEM_PROCESSES', 'cleanGameTitle', jsCode)(
      mod,
      mod.exports,
      fs,
      path,
      new Set(['steam', 'explorer']),
      CRITICAL_SYSTEM_PROCESSES,
      cleanGameTitleStub
    );
    const { collectGameExeAliases, matchRunningProcessesToLibrary } = mod.exports;

    const aliases = collectGameExeAliases(fakeGameDir, path.join(binDir, 'Cyberpunk2077.exe'));
    assert.ok(!aliases.includes('7za'), `collectGameExeAliases must never include 7za (got: ${aliases.join(',')})`);

    const fakeLib = [{ name: 'Cyberpunk 2077', launcher: 'Steam', path: fakeGameDir, exePath: path.join(binDir, 'Cyberpunk2077.exe'), exeName: 'Cyberpunk2077.exe', exeAliases: aliases }];
    const falseMatch = matchRunningProcessesToLibrary([
      { pid: 9991, name: '7za', path: path.join(tmpDir, 'AppBuilder', '7za.exe') },
      { pid: 9992, name: 'CrashReporter', path: path.join(crDir, 'CrashReporter.exe') },
    ], fakeLib);
    assert.strictEqual(falseMatch.length, 0, 'External 7za.exe or CrashReporter must NOT match Cyberpunk 2077');

    const realMatch = matchRunningProcessesToLibrary([
      { pid: 9993, name: 'Cyberpunk2077', path: path.join(binDir, 'Cyberpunk2077.exe') },
    ], fakeLib);
    assert.strictEqual(realMatch.length, 1, 'Actual Cyberpunk2077.exe must match properly');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

await runTest('35. v1.0.10 fixes: UpdateModal countdown, logo splash stats, modern Tray menu, proportional C: threshold & multi-module AI Brief', async () => {
  const updSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/updater.ts'), 'utf8');
  for (const marker of ['autoInstallTicker', 'resolveSplashLogoForTemp', 'VANGUARD_UPDATER_LOGO', 'VANGUARD_UPDATER_SIZE', 'triggerManualUpdateCheck']) {
    assert.ok(updSrc.includes(marker), `updater.ts missing v1.0.10 marker: ${marker}`);
  }

  const modalSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/UpdateModal.tsx'), 'utf8');
  assert.ok(modalSrc.includes('autoInstallCountdown') && modalSrc.includes('Redémarrage et installation automatique dans'), 'UpdateModal must show live auto-install countdown & progress bar');

  const idxSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/index.ts'), 'utf8');
  for (const marker of ['Performance & Jeux', 'Bibliothèque Jeux', 'Maintenance & Disques', 'Vérifier les mises à jour', 'setSystemContextProvider']) {
    assert.ok(idxSrc.includes(marker), `index.ts Tray/Context missing marker: ${marker}`);
  }

  const dashSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/Dashboard.tsx'), 'utf8');
  for (const marker of ['Performance & Boost', 'Réseau & VPN', 'Maintenance', 'Coffre-fort', 'daily-brief:consent-changed']) {
    assert.ok(dashSrc.includes(marker), `Dashboard.tsx missing multi-module brief report marker: ${marker}`);
  }

  // Test fonctionnel sur 24 Go libres / 250 Go : doit être sain ('ok'), jamais 'warning'
  const { DailyBriefEngine } = await import('../src/main/dailyBriefEngine.ts');
  const engine = new DailyBriefEngine();
  engine.setSystemContextProvider(() => ({ gamingBoostActive: true, activeGameName: 'Fortnite', vpnActive: true, vpnNode: 'Japan', vaultConfigured: true }));
  engine.setTestHooks({
    diskTelemetryFetcher: async () => ({ totalGB: 250, freeGB: 24, usedPercent: 90 }),
    pingFetcher: async () => 14,
  });
  const obsRes = await engine.getLiveObservations();
  assert.strictEqual(obsRes.observations.storage.status, 'ok', '24 GB free on 250 GB C: drive must be classified as ok (not warning)');
  assert.ok(obsRes.observations.performance?.detail.includes('Fortnite'), 'Performance observation must reflect active Boost');
  assert.ok(obsRes.observations.network.detail.includes('Japan'), 'Network observation must reflect active VPN');
});

await runTest('36. v1.0.11 fixes: Fortnite boost protection (RAM exclusions/no-PS/no-ETW), taskbar progress, background reduce & in-game update pause', () => {
  const perfSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/performance.ts'), 'utf8');
  for (const marker of ['excludeNames?:', 'excludePids?:', 'easyanticheat.*', 'nvcontainer', 'audiodg']) {
    assert.ok(perfSrc.includes(marker), `performance.ts missing game RAM exclusion marker: ${marker}`);
  }

  const gmSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/gamingManager.ts'), 'utf8');
  assert.ok(gmSrc.includes('startPresentMon?: boolean') && gmSrc.includes('if (opts?.startPresentMon)'), 'GamingManager must only launch PresentMon when HUD is enabled');

  const gamingSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/gaming.ts'), 'utf8');
  for (const marker of ['queryProcessesNativeFast', 'setUpdaterGameActive', 'usedPct >= 75']) {
    assert.ok(gamingSrc.includes(marker), `gaming.ts missing v1.0.11 low-overhead/update-pause marker: ${marker}`);
  }

  const updSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/updater.ts'), 'utf8');
  for (const marker of ['setUpdaterGameActive', 'postGameSettleDelayMs', 'syncTaskbarProgressBar', 'setProgressBar', '$minBtn']) {
    assert.ok(updSrc.includes(marker), `updater.ts missing v1.0.11 pause/taskbar/minimize marker: ${marker}`);
  }

  const modalSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/UpdateModal.tsx'), 'utf8');
  assert.ok(modalSrc.includes('onMinimizeToBackground') && modalSrc.includes('Réduire (arrière-plan)') && modalSrc.includes('Installer maintenant quand même'), 'UpdateModal must expose minimize and forceDuringGame override');

  const appSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes('gamingActive={gamingModeActive}') && appSrc.includes('updateModalMinimized'), 'App.tsx must pass gamingActive and support minimized background updates');
});

await runTest('37. v1.0.12 fixes: getDownloadedInstallerPath ignores stale 1.0.10.exe and purgeStalePendingInstallers prevents infinite update loop', async () => {
  const os = await import('os');
  const { getDownloadedInstallerPath, purgeStalePendingInstallers } = await import('../src/main/updater.ts');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-pending-test-'));
  try {
    const oldExe = path.join(tmpDir, 'Vanguard-Core-Setup-1.0.10.exe');
    const olderExe = path.join(tmpDir, 'Vanguard-Core-Setup-1.0.1.exe');
    const targetExe = path.join(tmpDir, 'Vanguard-Core-Setup-1.0.12.exe');
    fs.writeFileSync(oldExe, 'old-10');
    fs.writeFileSync(olderExe, 'old-1');
    fs.writeFileSync(targetExe, 'new-12');
    fs.writeFileSync(path.join(tmpDir, 'update-info.json'), JSON.stringify({ fileName: 'Vanguard-Core-Setup-1.0.12.exe' }));

    // 1. Expected version matches strictly (1.0.12 != 1.0.10, 1.0.1 != 1.0.10)
    assert.strictEqual(path.basename(getDownloadedInstallerPath('1.0.12', tmpDir) || ''), 'Vanguard-Core-Setup-1.0.12.exe', 'Must pick 1.0.12 when expectedVersion=1.0.12 even with 1.0.10 present');
    assert.strictEqual(path.basename(getDownloadedInstallerPath('1.0.1', tmpDir) || ''), 'Vanguard-Core-Setup-1.0.1.exe', 'Must match version word boundaries strictly (1.0.1 vs 1.0.10)');

    // 2. Without expectedVersion, must honor update-info.json
    assert.strictEqual(path.basename(getDownloadedInstallerPath(undefined, tmpDir) || ''), 'Vanguard-Core-Setup-1.0.12.exe', 'Must honor update-info.json fileName over alphabetical files[0]');

    // 3. Even without update-info.json, SemVer descending order must pick 1.0.12 over 1.0.10 and 1.0.1
    fs.unlinkSync(path.join(tmpDir, 'update-info.json'));
    assert.strictEqual(path.basename(getDownloadedInstallerPath(undefined, tmpDir) || ''), 'Vanguard-Core-Setup-1.0.12.exe', 'Must pick highest SemVer (1.0.12) instead of alphabetical files[0]');

    // 4. Purge must remove stale 1.0.1 & 1.0.10 installers and keep only 1.0.12
    const purged = purgeStalePendingInstallers(targetExe, tmpDir);
    assert.strictEqual(purged, 2, 'Must purge both stale 1.0.1 and 1.0.10 installers');
    const remaining = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.exe'));
    assert.deepStrictEqual(remaining, ['Vanguard-Core-Setup-1.0.12.exe'], 'Only target 1.0.12 installer must remain in pending/');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await runTest('38. Astral Employee TOTP Beta gate (manual v2): AAAA-0000 auto-dash, 60s single-use, sessionToken & single Settings gate', async () => {
  const os = await import('os');
  const { formatEmployeeIdInput, formatTotpCodeInput, isValidEmployeeIdFormat } = await import('../src/shared/astralEmployeeFormat.ts');
  const {
    verifyAstralEmployeeAccess,
    verifyAstralSessionToken,
    getAstralEmployeeSession,
    clearAstralEmployeeSession,
    ASTRAL_HUB_VERIFY_URL,
    ASTRAL_HUB_TOKEN_VERIFY_URL,
  } = await import('../src/main/astralEmployeeAuth.ts');

  // 1. Official AAAA-0000 auto-dash formatting & backspace behavior
  assert.strictEqual(formatEmployeeIdInput('aaaa', 'aaa'), 'AAAA-');
  assert.strictEqual(formatEmployeeIdInput('aaaa1234', 'AAAA-123'), 'AAAA-1234');
  assert.strictEqual(formatEmployeeIdInput('AAAA', 'AAAA-'), 'AAAA');
  assert.strictEqual(formatTotpCodeInput('48a29-10'), '482910');
  assert.strictEqual(isValidEmployeeIdFormat('AAAA-0000'), true);
  assert.strictEqual(isValidEmployeeIdFormat('ASTRAL-OMEGA-0001'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-astral-emp-'));
  const sessionPath = path.join(tmpDir, 'employee-session.json');

  try {
    // 2. Client validation blocks non-AAAA-0000 or non-6-digit code without network call
    let called = false;
    const badId = await verifyAstralEmployeeAccess({
      employeeId: 'OLD-FORMAT-1',
      code: '000000',
      customSessionPath: sessionPath,
      customFetcher: async () => { called = true; throw new Error('Should not be called'); },
    });
    assert.strictEqual(badId.success, false);
    assert.strictEqual(badId.errorCode, 'invalid_input');
    assert.strictEqual(called, false);

    // 3. HTTP error codes (400, 401, 403, 404, 429)
    const errorCases = [
      [400, 'bad_request'],
      [401, 'unauthorized'],
      [403, 'forbidden'],
      [404, 'not_found'],
      [429, 'rate_limited'],
    ];
    for (const [status, expectedErrCode] of errorCases) {
      const r = await verifyAstralEmployeeAccess({
        employeeId: 'AAAA-0000',
        code: '482910',
        customSessionPath: sessionPath,
        customFetcher: async () => ({ ok: false, status, json: async () => ({ valid: false }) }),
      });
      assert.strictEqual(r.success, false);
      assert.strictEqual(r.errorCode, expectedErrCode);
      assert.strictEqual(getAstralEmployeeSession(sessionPath), null, `HTTP ${status} must never persist session`);
    }

    // 4. Rejects uncertified responses (valid=true but certified=false)
    const uncertified = await verifyAstralEmployeeAccess({
      employeeId: 'AAAA-0000',
      code: '482910',
      customSessionPath: sessionPath,
      customFetcher: async () => ({ ok: true, status: 200, json: async () => ({ valid: true, certified: false }) }),
    });
    assert.strictEqual(uncertified.success, false);
    assert.strictEqual(uncertified.errorCode, 'invalid_response');

    // 5. Valid & certified 200 OK Astral Hub verification
    let capturedBody = null;
    let capturedUrl = '';
    const okRes = await verifyAstralEmployeeAccess({
      employeeId: 'aaaa-0000',
      code: '482910',
      customSessionPath: sessionPath,
      customFetcher: async (url, init) => {
        capturedUrl = url;
        capturedBody = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            valid: true,
            certified: true,
            uid: 'firebase_uid_123',
            displayName: 'Pseudo Certifié',
            email: 'membre@astraltechnologie.fr',
            photoURL: 'https://www.astraltechnologie.fr/avatar.png',
            grade: 'OMEGA',
            gradeLevel: 99,
            roleTitle: 'Opérateur — Accès total',
            employeeId: 'AAAA-0000',
            isEmployee: true,
            experimentalEnabled: true,
            codeMode: 'totp',
            expiresInSeconds: 60,
            singleUseRotated: true,
            platform: 'Vanguard Core — Canal Préversion (Bêta)',
            verifiedAt: '2026-12-11T16:45:00.000Z',
            sessionToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
          }),
        };
      },
    });
    assert.strictEqual(capturedUrl, ASTRAL_HUB_VERIFY_URL);
    assert.strictEqual(capturedBody.employeeId, 'AAAA-0000');
    assert.strictEqual(capturedBody.code, '482910');
    assert.strictEqual(capturedBody.minLevel, 2);
    assert.strictEqual(okRes.success, true);
    assert.strictEqual(okRes.session?.roleTitle, 'Opérateur — Accès total');
    assert.strictEqual(okRes.session?.expiresInSeconds, 60);
    assert.strictEqual(okRes.session?.singleUseRotated, true);
    assert.ok(okRes.session?.sessionToken?.startsWith('eyJ'));

    // Never stores 6-digit TOTP code on disk
    const persistedRaw = fs.readFileSync(sessionPath, 'utf-8');
    assert.ok(!persistedRaw.includes('482910'), 'Session file must never store 6-digit TOTP code');
    assert.strictEqual(getAstralEmployeeSession(sessionPath)?.employeeId, 'AAAA-0000');

    // 6. Verify sessionToken endpoint (/api/connect/verify?token=...)
    let tokenUrl = '';
    const tokRes = await verifyAstralSessionToken(okRes.session.sessionToken, async (url) => {
      tokenUrl = url;
      return { ok: true, status: 200, json: async () => ({ valid: true, certified: true, grade: 'OMEGA' }) };
    });
    assert.ok(tokenUrl.startsWith(`${ASTRAL_HUB_TOKEN_VERIFY_URL}?token=`));
    assert.strictEqual(tokRes.valid, true);
    assert.strictEqual(tokRes.certified, true);

    assert.strictEqual(clearAstralEmployeeSession(sessionPath), true);
    assert.strictEqual(getAstralEmployeeSession(sessionPath), null);

    // 7. Discreet single-gate UI & updater markers (no Beta sidebar item, no BetaTab, no Profile encroachment)
    assert.strictEqual(fs.existsSync(path.resolve(import.meta.dirname, '../src/components/tabs/BetaTab.tsx')), false, 'Standalone BetaTab must not exist');
    const sidebarSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/Sidebar.tsx'), 'utf8');
    assert.ok(!sidebarSrc.includes("id: 'beta'"), 'Sidebar must remain discreet with no separate Beta navigation tab');
    const settingsSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/components/tabs/SettingsTab.tsx'), 'utf8');
    assert.ok(settingsSrc.includes('formatEmployeeIdInput') && settingsSrc.includes('AAAA-0000') && settingsSrc.includes('handleAstralEmployeeVerify'), 'SettingsTab Updates section must host the single discreet Astral employee Beta gate');
    const profileSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/profile.ts'), 'utf8');
    assert.ok(profileSrc.includes('previewChannel: false'), 'previewChannel must default to false for non-employees');
    const updaterSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/updater.ts'), 'utf8');
    assert.ok(updaterSrc.includes('getAstralEmployeeSession') && updaterSrc.includes('syncUpdaterEmployeeGate'), 'updater.ts must gate allowPrerelease behind verified Astral employee session');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await runTest('39. Startup performance optimization: gaming walk skips Data/Survival/ChallengeData & caps entries/time, telemetry uses parallel execFile', async () => {
  const os = await import('os');
  const ts = (await import('typescript')).default;
  const gamingSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/gaming.ts'), 'utf8');
  const startIdx = gamingSrc.indexOf('const HELPER_EXE_BLACKLIST = [');
  const endIdx = gamingSrc.indexOf('const localArtworkCache =');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const snippetTs = gamingSrc.slice(startIdx, endIdx).replace(/^\s*export\s+/gm, '') + '\nmodule.exports = { findBestGameExe, collectGameExeAliases, collectGameExePathsBounded, NON_GAME_SUBDIRS, MAX_GAME_WALK_ENTRIES };';
  const jsCode = ts.transpileModule(snippetTs, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'fs', 'path', 'EXCLUDED_PROCESSES', 'CRITICAL_SYSTEM_PROCESSES', 'cleanGameTitle', jsCode)(
    mod, mod.exports, fs, path, new Set(['steam', 'explorer']), new Set(['system']), (t) => String(t || '').trim()
  );
  const { findBestGameExe, collectGameExeAliases, NON_GAME_SUBDIRS, MAX_GAME_WALK_ENTRIES } = mod.exports;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-fast-game-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'Data', 'Textures'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'Survival', 'Objects'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'ChallengeData', 'Levels'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'Release'), { recursive: true });
    for (let i = 0; i < 600; i++) {
      fs.writeFileSync(path.join(tmpDir, 'Data', 'Textures', `tex_${i}.png`), 'x');
      fs.writeFileSync(path.join(tmpDir, 'Survival', 'Objects', `obj_${i}.json`), '{}');
    }
    const mainExe = path.join(tmpDir, 'Release', 'ScrapMechanic.exe');
    fs.writeFileSync(mainExe, Buffer.alloc(600 * 1024));

    const t0 = Date.now();
    const detectedExe = findBestGameExe(tmpDir, 'Scrap Mechanic');
    const aliases = collectGameExeAliases(tmpDir, detectedExe);
    const elapsedMs = Date.now() - t0;

    assert.ok(NON_GAME_SUBDIRS.has('data') && NON_GAME_SUBDIRS.has('survival') && NON_GAME_SUBDIRS.has('challengedata'), 'NON_GAME_SUBDIRS must skip heavy asset directories');
    assert.strictEqual(MAX_GAME_WALK_ENTRIES, 350);
    assert.strictEqual(detectedExe, mainExe, 'Must find Release/ScrapMechanic.exe cleanly without walking 1200 asset files');
    assert.ok(aliases.includes('scrapmechanic'), 'Must collect scrapmechanic exe alias');
    assert.ok(elapsedMs < 100, `Game exe walk must stay fast (<100ms), took ${elapsedMs}ms`);

    assert.ok(gamingSrc.includes('collectGameExePathsBounded') && gamingSrc.includes('queryRegistryAsync') && gamingSrc.includes('setImmediate'), 'gaming.ts must use async registry + bounded/priority walk');
    const telSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main/telemetry.ts'), 'utf8');
    assert.ok(telSrc.includes('execFilePromise') && telSrc.includes('processesInFlight') && telSrc.includes('Promise.all(['), 'telemetry.ts must coalesce tasklist/gpu via execFilePromise');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

