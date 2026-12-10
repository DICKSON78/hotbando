/**
 * Regression tests for the WireGuard watcher APPLY transaction.
 *
 * The companion suite (wgPreflight.test.js) covers peer-preservation
 * refusal. This suite covers what happens AFTER preflight passes:
 *
 *   - first `wg syncconf` fails, fallback retry succeeds
 *   - both `wg syncconf` attempts fail (exit 4, no success recorded)
 *   - `wg-quick up wg0` fails when the interface must be started
 *   - a failed apply never updates .wg-applied-at (unchanged or absent)
 *   - a failed apply never publishes successful status
 *   - a failed apply preserves .apply and a later run converges (retry)
 *   - a successful apply updates timestamp + status
 *   - persistence failure after a successful live apply rolls the live
 *     interface back to the previous config and reports failure
 *   - destructive candidates are still blocked before any live apply
 *
 * Everything runs against stub `wg`, `wg-quick`, `ip`, `flock` and
 * `python3` binaries in a temp fixture directory selected with
 * HB_WG_PREFIX. Real WireGuard commands are never invoked and no host
 * networking is touched. (No `mv` stub: Git Bash puts /usr/bin first in
 * PATH, which would shadow it; the persistence-failure case instead
 * deletes the candidate during the live apply -- see that test.)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repo = path.join(__dirname, '..');
const watcher = path.join(repo, 'scripts', 'hotbando-wg-apply');

const bashCandidates = [
    '/bin/bash',
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe'
];
const BASH = bashCandidates.find((candidate) => fs.existsSync(candidate));

const KEY2 = 'PUBKEY2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const KEY4 = 'PUBKEY4BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=';
const KEY5 = 'PUBKEY5CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=';
const KEY6 = 'NEWKEY6DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD=';
const SENTINEL_APPLIED_AT = '1111111111\n';

const liveAllowedIps = [
    `${KEY2}\t10.7.0.2/32`,
    `${KEY4}\t10.7.0.4/32`,
    `${KEY5}\t10.7.0.5/32`
].join('\n') + '\n';
const livePeers = `${KEY2}\n${KEY4}\n${KEY5}\n`;

function peerBlock(key, ip) {
    return `[Peer]\nPublicKey = ${key}\nAllowedIPs = ${ip}/32\n`;
}

function configWith(peers) {
    let conf = '# WireGuard hub\n[Interface]\nListenPort = 443\nPrivateKey = <NEVER-PRINTED>\n\n';
    for (const p of peers) conf += peerBlock(p.key, p.ip);
    return conf;
}

const preservedPeers = [
    { key: KEY2, ip: '10.7.0.2' },
    { key: KEY4, ip: '10.7.0.4' },
    { key: KEY5, ip: '10.7.0.5' }
];
const productionConf = configWith(preservedPeers);
// Candidate: all live peers preserved, one new peer added.
const nextConf = configWith([...preservedPeers, { key: KEY6, ip: '10.7.0.6' }]);
// Candidate without the interface PrivateKey: must fail validation.
const invalidNextConf = nextConf.replace('PrivateKey = <NEVER-PRINTED>\n', '');

function stub(name, body) {
    return { name, body: `#!/bin/sh\n${body}\n` };
}

function setupFixture(opts = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-applyfail-'));
    const prefix = dir.replace(/\\/g, '/');
    const confDir = path.join(dir, 'etc', 'wireguard');
    const peersDir = path.join(confDir, 'hotbando-peers');
    const bin = path.join(dir, 'bin');
    const fixtureDir = path.join(dir, 'fixture');
    const tmpdir = path.join(dir, 'tmp');
    for (const d of [confDir, peersDir, bin, fixtureDir, tmpdir, path.join(dir, 'run')]) {
        fs.mkdirSync(d, { recursive: true });
    }

    const confPath = path.join(confDir, 'wg0.conf');
    fs.writeFileSync(confPath, opts.conf !== undefined ? opts.conf : productionConf, 'utf8');
    fs.writeFileSync(path.join(fixtureDir, 'allowed-ips'), liveAllowedIps, 'utf8');
    fs.writeFileSync(path.join(fixtureDir, 'peers'), livePeers, 'utf8');
    if (opts.interfaceUp !== false) {
        fs.writeFileSync(path.join(fixtureDir, 'interface-up'), '', 'utf8');
    }
    if (opts.appliedAt !== undefined) {
        fs.writeFileSync(path.join(confDir, '.wg-applied-at'), opts.appliedAt, 'utf8');
    }
    if (opts.applyMarker !== false) {
        fs.writeFileSync(path.join(peersDir, '.apply'), '1234567890', 'utf8');
    }
    if (opts.statusSeed !== undefined) {
        fs.writeFileSync(path.join(confDir, '.wg-status-result'), opts.statusSeed, 'utf8');
    }

    const candidate = path.join(fixtureDir, 'next.conf');
    fs.writeFileSync(candidate, opts.next !== undefined ? opts.next : nextConf, 'utf8');

    const stubs = [
        stub('flock', opts.flockHeld ? 'exit 1' : 'exit 0'),
        stub('ip', '[ -f "$HB_FIXTURE/interface-up" ] && exit 0 || exit 1'),
        stub('wg', [
            'if [ "$1" = "syncconf" ]; then',
            '  input=$(cat)',
            '  printf "%s\\n---SYNCCONF---\\n" "$input" >> "$HB_FIXTURE/syncconf.log"',
            '  count=0; [ -f "$HB_FIXTURE/syncconf.count" ] && count=$(cat "$HB_FIXTURE/syncconf.count")',
            '  count=$((count + 1)); printf "%s" "$count" > "$HB_FIXTURE/syncconf.count"',
            '  if [ "${HB_SYNC_FAIL_ALWAYS:-0}" = "1" ]; then exit 1; fi',
            '  if [ "${HB_SYNC_FAIL_FIRST:-0}" = "1" ] && [ "$count" -eq 1 ]; then exit 1; fi',
            '  if [ -n "${HB_SYNC_FAIL_CONTAINS:-}" ]; then case "$input" in *"$HB_SYNC_FAIL_CONTAINS"*) exit 1;; esac; fi',
            // Persistence-failure injection: when the applied input matches,
            // delete the candidate file so the watcher's persist step cannot
            // succeed after the live apply did (see persist test below).
            '  if [ -n "${HB_DELETE_CANDIDATE_ON_SYNC:-}" ]; then case "$input" in *"$HB_DELETE_CANDIDATE_ON_SYNC"*) rm -f "$HB_WG_PREFIX/etc/wireguard/wg0.conf.tmp" ;; esac; fi',
            '  exit 0',
            'fi',
            // `wg show ...` only works while the stub interface exists.
            'if [ ! -f "$HB_FIXTURE/interface-up" ]; then exit 1; fi',
            'case "$3" in',
            '  allowed-ips) cat "$HB_FIXTURE/allowed-ips" ;;',
            '  peers) cat "$HB_FIXTURE/peers" ;;',
            '  listen-port) echo "${HB_FIXTURE_PORT:-443}" ;;',
            '  *) exit 0 ;;',
            'esac'
        ].join('\n')),
        stub('wg-quick', [
            'if [ "$1" = "strip" ]; then cat "$2" || exit 1; exit 0; fi',
            'if [ "$1" = "up" ]; then',
            '  if [ "${HB_UP_FAIL:-0}" = "1" ]; then exit 1; fi',
            '  : > "$HB_FIXTURE/interface-up"',
            '  exit 0',
            'fi',
            'exit 0'
        ].join('\n')),
        stub('python3', [
            'conf="$2"',
            'cand="$4"',
            'if [ "${HB_FIXTURE_CHANGED:-0}" = "1" ]; then',
            '  cp "$HB_FIXTURE_NEXT" "$cand"',
            '  echo 1',
            'else',
            '  echo 0',
            'fi'
        ].join('\n'))
    ];
    for (const s of stubs) {
        const p = path.join(bin, s.name);
        fs.writeFileSync(p, s.body, 'utf8');
        fs.chmodSync(p, 0o755);
    }

    const env = {
        ...process.env,
        HB_WG_PREFIX: prefix,
        HB_FIXTURE: fixtureDir.replace(/\\/g, '/'),
        HB_FIXTURE_NEXT: candidate.replace(/\\/g, '/'),
        HB_FIXTURE_CHANGED: opts.changed === false ? '0' : '1',
        TMPDIR: tmpdir.replace(/\\/g, '/'),
        PATH: `${bin.replace(/\\/g, '/')}:/usr/bin:/bin`
    };

    return { dir, prefix, confDir, peersDir, fixtureDir, tmpdir, confPath, env };
}

function runWatcher(fx, extraEnv = {}, mode = 'apply') {
    return spawnSync(BASH, [watcher.replace(/\\/g, '/'), mode], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...fx.env, ...extraEnv }
    });
}

function readStatus(fx) {
    return JSON.parse(fs.readFileSync(path.join(fx.confDir, '.wg-status-result'), 'utf8'));
}

function syncconfInputs(fx) {
    const logPath = path.join(fx.fixtureDir, 'syncconf.log');
    if (!fs.existsSync(logPath)) return [];
    return fs.readFileSync(logPath, 'utf8').split('---SYNCCONF---\n').filter((s) => s.length > 0);
}

function withFixture(opts, fn) {
    const fx = setupFixture(opts);
    try {
        fn(fx);
    } finally {
        fs.rmSync(fx.dir, { recursive: true, force: true });
    }
}

describe.each(BASH ? ['bash'] : [])('watcher apply transaction (%s)', () => {
    test('first wg syncconf fails and the fallback retry succeeds', () => {
        withFixture({ appliedAt: SENTINEL_APPLIED_AT }, (fx) => {
            const r = runWatcher(fx, { HB_SYNC_FAIL_FIRST: '1' });
            expect(r.status).toBe(0);

            const inputs = syncconfInputs(fx);
            expect(inputs.length).toBeGreaterThanOrEqual(2);
            expect(inputs[0]).toContain(KEY6);
            expect(inputs[1]).toContain(KEY6);

            expect(fs.readFileSync(fx.confPath, 'utf8')).toBe(nextConf);
            const appliedAt = fs.readFileSync(path.join(fx.confDir, '.wg-applied-at'), 'utf8');
            expect(appliedAt).not.toBe(SENTINEL_APPLIED_AT);
            expect(appliedAt.trim()).toMatch(/^\d+$/);
            expect(fs.existsSync(path.join(fx.peersDir, '.apply'))).toBe(false);

            const status = readStatus(fx);
            expect(status.applyBlocked).toBe(false);
            expect(status.applyFailed).toBe(false);
            expect(status.listenPort).toBe(443);
            expect(fs.readdirSync(fx.tmpdir)).toEqual([]);
        });
    });

    test('successful apply updates the timestamp and publishes success', () => {
        withFixture({ appliedAt: SENTINEL_APPLIED_AT }, (fx) => {
            const r = runWatcher(fx);
            expect(r.status).toBe(0);

            const inputs = syncconfInputs(fx);
            expect(inputs).toHaveLength(1);
            expect(inputs[0]).toContain(KEY6);
            expect(fs.readFileSync(fx.confPath, 'utf8')).toBe(nextConf);

            const appliedAt = fs.readFileSync(path.join(fx.confDir, '.wg-applied-at'), 'utf8');
            expect(appliedAt).not.toBe(SENTINEL_APPLIED_AT);
            expect(appliedAt.trim()).toMatch(/^\d+$/);

            const status = readStatus(fx);
            expect(status.applyBlocked).toBe(false);
            expect(status.applyFailed).toBe(false);
            expect(status.applyError).toBe('');
            expect(status.running).toBe(true);
        });
    });

    test('both wg syncconf attempts fail: exit 4, previous config rolled back, no success recorded', () => {
        withFixture({ appliedAt: SENTINEL_APPLIED_AT }, (fx) => {
            // Candidate (contains KEY6) fails both attempts; the rollback
            // config (previous wg0.conf) does not contain KEY6 and succeeds.
            const r = runWatcher(fx, { HB_SYNC_FAIL_CONTAINS: 'NEWKEY6' });
            expect(r.status).toBe(4);
            expect(r.stderr).toContain('syncconf-failed');
            expect(r.stderr).not.toContain('NEVER-PRINTED');
            expect(r.stdout || '').not.toContain('NEVER-PRINTED');

            const inputs = syncconfInputs(fx);
            expect(inputs.filter((i) => i.includes(KEY6))).toHaveLength(2);
            const last = inputs[inputs.length - 1];
            expect(last).not.toContain(KEY6);
            expect(last).toContain(KEY2);

            // Failed apply leaves saved config, timestamp and retry intact.
            expect(fs.readFileSync(fx.confPath, 'utf8')).toBe(productionConf);
            expect(fs.readFileSync(path.join(fx.confDir, '.wg-applied-at'), 'utf8')).toBe(SENTINEL_APPLIED_AT);
            expect(fs.existsSync(path.join(fx.peersDir, '.apply'))).toBe(true);
            expect(fs.existsSync(path.join(fx.confDir, 'wg0.conf.tmp'))).toBe(false);
            expect(fs.readdirSync(fx.tmpdir)).toEqual([]);

            const status = readStatus(fx);
            expect(status.applyFailed).toBe(true);
            expect(status.applyError).toBe('syncconf-failed');
            expect(status.applyBlocked).toBe(false);
        });
    });

    test('failed apply leaves .wg-applied-at absent when it never existed', () => {
        withFixture({}, (fx) => {
            const r = runWatcher(fx, { HB_SYNC_FAIL_CONTAINS: 'NEWKEY6' });
            expect(r.status).toBe(4);
            expect(fs.existsSync(path.join(fx.confDir, '.wg-applied-at'))).toBe(false);
            expect(readStatus(fx).applyFailed).toBe(true);
        });
    });

    test('failed apply never publishes a successful status', () => {
        const successSeed = '{"running":true,"listenPort":443,"wgPeers":3,"activePeers":1,"peerHandshakes":{},"allowedIps":[],"applyBlocked":false,"applyBlockedPeers":[],"updatedAt":111}\n';
        withFixture({ appliedAt: SENTINEL_APPLIED_AT, statusSeed: successSeed }, (fx) => {
            const r = runWatcher(fx, { HB_SYNC_FAIL_ALWAYS: '1' });
            expect(r.status).toBe(4);

            const status = readStatus(fx);
            // The stale success JSON is gone, replaced by a distinguishable
            // failure even though the (old) interface is still running.
            expect(status.applyFailed).toBe(true);
            expect(status.applyError).toBe('rollback-failed');
            expect(status.applyBlocked).toBe(false);
            expect(fs.readFileSync(path.join(fx.confDir, '.wg-applied-at'), 'utf8')).toBe(SENTINEL_APPLIED_AT);
        });
    });

    test('failed apply preserves retry capability: a later run converges', () => {
        withFixture({ appliedAt: SENTINEL_APPLIED_AT }, (fx) => {
            const failed = runWatcher(fx, { HB_SYNC_FAIL_CONTAINS: 'NEWKEY6' });
            expect(failed.status).toBe(4);
            expect(fs.existsSync(path.join(fx.peersDir, '.apply'))).toBe(true);
            expect(fs.readFileSync(fx.confPath, 'utf8')).toBe(productionConf);

            // Timer/path retry with healthy commands: same fixture state.
            const retried = runWatcher(fx);
            expect(retried.status).toBe(0);
            expect(fs.readFileSync(fx.confPath, 'utf8')).toBe(nextConf);
            expect(fs.existsSync(path.join(fx.peersDir, '.apply'))).toBe(false);
            expect(readStatus(fx).applyFailed).toBe(false);
        });
    });

    test('wg-quick up failure when wg0 does not exist: exit 4, nothing recorded as success', () => {
        withFixture({ interfaceUp: false, appliedAt: SENTINEL_APPLIED_AT }, (fx) => {
            const r = runWatcher(fx, { HB_UP_FAIL: '1' });
            expect(r.status).toBe(4);
            expect(r.stderr).toContain('wg-quick-up-failed');
            expect(r.stderr).not.toContain('NEVER-PRINTED');

            expect(syncconfInputs(fx)).toEqual([]);
            expect(fs.readFileSync(fx.confPath, 'utf8')).toBe(productionConf);
            expect(fs.readFileSync(path.join(fx.confDir, '.wg-applied-at'), 'utf8')).toBe(SENTINEL_APPLIED_AT);
            expect(fs.existsSync(path.join(fx.peersDir, '.apply'))).toBe(true);

            const status = readStatus(fx);
            expect(status.applyFailed).toBe(true);
            expect(status.applyError).toBe('wg-quick-up-failed');
            expect(status.running).toBe(false);
        });
    });

    test('wg0 missing at start: wg-quick up succeeds, candidate is applied live and persisted', () => {
        withFixture({ interfaceUp: false, appliedAt: SENTINEL_APPLIED_AT }, (fx) => {
            const r = runWatcher(fx);
            expect(r.status).toBe(0);

            const inputs = syncconfInputs(fx);
            expect(inputs).toHaveLength(1);
            expect(inputs[0]).toContain(KEY6);
            expect(fs.readFileSync(fx.confPath, 'utf8')).toBe(nextConf);

            const appliedAt = fs.readFileSync(path.join(fx.confDir, '.wg-applied-at'), 'utf8');
            expect(appliedAt).not.toBe(SENTINEL_APPLIED_AT);
            const status = readStatus(fx);
            expect(status.applyFailed).toBe(false);
            expect(status.running).toBe(true);
            expect(fs.existsSync(path.join(fx.peersDir, '.apply'))).toBe(false);
        });
    });

    test('persistence failure after successful live apply rolls back live config and reports failure', () => {
        withFixture({ appliedAt: SENTINEL_APPLIED_AT }, (fx) => {
            // The wg stub deletes the candidate file during the successful
            // live apply, so persistence afterwards cannot succeed -- the
            // same failure class as a failed rename (full/read-only dir).
            const r = runWatcher(fx, { HB_DELETE_CANDIDATE_ON_SYNC: 'NEWKEY6' });
            expect(r.status).toBe(4);
            expect(r.stderr).toContain('persist-failed');
            expect(r.stderr).not.toContain('NEVER-PRINTED');

            const inputs = syncconfInputs(fx);
            // 1) candidate applied live (contains the new peer)...
            expect(inputs[0]).toContain(KEY6);
            // 2) ...then rolled back to the previous config.
            const last = inputs[inputs.length - 1];
            expect(last).not.toContain(KEY6);
            expect(last).toContain(KEY2);

            // Saved and live states agree again (previous config); no
            // timestamp/success was recorded and retry is preserved.
            expect(fs.readFileSync(fx.confPath, 'utf8')).toBe(productionConf);
            expect(fs.readFileSync(path.join(fx.confDir, '.wg-applied-at'), 'utf8')).toBe(SENTINEL_APPLIED_AT);
            expect(fs.existsSync(path.join(fx.peersDir, '.apply'))).toBe(true);
            expect(fs.existsSync(path.join(fx.confDir, 'wg0.conf.tmp'))).toBe(false);
            expect(fs.readdirSync(fx.tmpdir)).toEqual([]);

            const status = readStatus(fx);
            expect(status.applyFailed).toBe(true);
            expect(status.applyError).toBe('persist-failed');
        });
    });

    test('invalid candidate (missing PrivateKey) is refused before any live apply', () => {
        withFixture({ appliedAt: SENTINEL_APPLIED_AT, next: invalidNextConf }, (fx) => {
            const r = runWatcher(fx);
            expect(r.status).toBe(4);
            expect(r.stderr).toContain('invalid-candidate');
            expect(syncconfInputs(fx)).toEqual([]);
            expect(fs.readFileSync(fx.confPath, 'utf8')).toBe(productionConf);
            expect(fs.readFileSync(path.join(fx.confDir, '.wg-applied-at'), 'utf8')).toBe(SENTINEL_APPLIED_AT);
            expect(readStatus(fx).applyError).toBe('invalid-candidate');
        });
    });

    test('existing live peers stay protected in apply mode: destructive candidate never reaches syncconf', () => {
        const destructive = configWith([{ key: KEY5, ip: '10.7.0.5' }]);
        withFixture({ next: destructive }, (fx) => {
            const r = runWatcher(fx);
            expect(r.status).toBe(2);
            expect(syncconfInputs(fx)).toEqual([]);
            expect(fs.readFileSync(fx.confPath, 'utf8')).toBe(productionConf);
            expect(fs.existsSync(path.join(fx.confDir, 'wg0.conf.tmp'))).toBe(false);

            const status = readStatus(fx);
            expect(status.applyBlocked).toBe(true);
            expect(status.applyBlockedPeers).toEqual(expect.arrayContaining([KEY2, KEY4]));
        });
    });

    test('lock contention in apply mode skips safely (timer/path will re-run)', () => {
        withFixture({ flockHeld: true, appliedAt: SENTINEL_APPLIED_AT }, (fx) => {
            const r = runWatcher(fx);
            expect(r.status).toBe(0);
            expect(fs.readFileSync(fx.confPath, 'utf8')).toBe(productionConf);
            expect(fs.existsSync(path.join(fx.confDir, '.wg-status-result'))).toBe(false);
            expect(syncconfInputs(fx)).toEqual([]);
        });
    });
});

if (!BASH) {
    test.skip('bash is unavailable — executable watcher apply tests skipped', () => {});
}
