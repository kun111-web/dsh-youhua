// Shared by the desktop plugins. No timers or network work during module loading.
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const cache = dir => join(dir, '.dsh-plugin-updates');
const installed = (dir, name) => json(join(dir, 'node_modules', name, 'package.json'));
const key = Symbol.for('kun111-web.dsh.startup-updates.v1');
const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const limit = 512 * 1024 * 1024;
const systemTool = name => process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', name + '.exe') : name;

function newer(a, b) {
  if (!stable.test(a) || !stable.test(b)) return false;
  const parts = b.split('.').map(Number);
  for (const [index, value] of a.split('.').entries()) {
    if (+value !== parts[index]) return +value > parts[index];
  }
  return false;
}

export function latest(releases, name, current) {
  const prefix = name + '-v';
  let best;
  for (const release of releases) {
    if (release.draft || release.prerelease || !release.tag_name?.startsWith(prefix)) continue;
    const version = release.tag_name.slice(prefix.length);
    if (newer(version, best?.version ?? current)) best = { version, release };
  }
  return best;
}

function checksum(text, file) {
  const rows = text.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(row => row[1] === file);
  if (rows.length !== 1 || rows[0].length !== 2 || !/^[a-f0-9]{64}$/.test(rows[0][0])) throw Error('校验记录缺失或重复');
  return rows[0][0];
}

async function request(url, timeout) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { 'User-Agent': 'DSH-startup-update' } });
  if (!response.ok || !response.url.startsWith('https://')) throw Error('下载失败 HTTP ' + response.status);
  return response;
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verify(file, plan, host) {
  if (await digest(file) !== plan.hash) throw Error('SHA-256 不匹配');
  const { stdout } = await run(systemTool('tar'), ['-xOf', file, 'package/package.json'],
    { windowsHide: true, timeout: 45000, maxBuffer: 256 * 1024 });
  const pkg = JSON.parse(stdout);
  if (pkg.name !== plan.name || pkg.version !== plan.version || !pkg.dsh?.bundle) throw Error('安装包身份不匹配');
  // Require an explicit match for the running DSH release candidate.
  if (!pkg.engines?.dsh?.split('||').some(range => range.trim() === host)) {
    throw Object.assign(Error('新版暂不支持当前 DSH'), { code:'DSH_INCOMPATIBLE' });
  }
}

async function enabled(dir, name, from, report) {
  const manifest = await json(join(dir, 'package.json'));
  if (!manifest.dsh?.profile?.bundles?.includes(name)) return;
  try {
    if (await json(join(dir, name + '.auto-update.json')) !== true) {
      report?.('disabled');
      return;
    }
  }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const pkg = await installed(dir, name);
  if (pkg.name !== name || pkg.version !== from) return;
  return manifest.dependencies?.[name];
}

export async function check({dir, runtimeVersion}, {name, from, repo, report}, queries, get = request) {
  const source = await enabled(dir, name, from, report);
  if (!source) return;
  if (!stable.test(from)) { report?.('unsupported'); return; }
  const local = source.startsWith('file:') ? resolve(dir, source.slice(5)) : undefined;
  const current = name + '-' + from + '.tgz';
  const root = 'https://github.com/kun111-web/' + repo + '/releases/download/';
  if (local ? basename(local) !== current : !repo || source !== root + name + '-v' + from + '/' + current) {
    report?.('unsupported');
    return;
  }
  const plan = { name, from, source, host: runtimeVersion };
  if (!repo) {
    // Local-only distribution. Never consult a network registry.
    const sums = await readFile(join(dirname(local), 'SHA256SUMS.txt'), 'utf8');
    let version = from;
    for (const row of sums.split(/\r?\n/)) {
      const file = row.trim().split(/\s+/)[1];
      if (!file?.startsWith(name + '-') || !file.endsWith('.tgz')) continue;
      const candidate = file.slice(name.length + 1, -4);
      if (newer(candidate, version)) version = candidate;
    }
    if (version === from) { report?.('checked', from); return; }
    report?.('verifying', version);
    const file = name + '-' + version + '.tgz';
    Object.assign(plan, { version, hash: checksum(sums, file), file: join(dirname(local), file) });
    await verify(plan.file, plan, runtimeVersion);
    return plan;
  }
  if (!queries.has(repo)) queries.set(repo, get('https://api.github.com/repos/kun111-web/' + repo +
    '/releases?per_page=100', 15000).then(response => response.json()));
  const releases = await queries.get(repo);
  const next = latest(releases, name, from);
  if (!next) {
    const listed = releases.some(r => !r.draft && !r.prerelease && r.tag_name === name + '-v' + from);
    report?.(listed ? 'checked' : 'unlisted', from);
    return;
  }
  const {version, release} = next;
  report?.('downloading', version);
  const file = name + '-' + version + '.tgz';
  function asset(filename) {
    const url = root + release.tag_name + '/' + filename;
    const found = release.assets.find(a => a.name === filename && a.browser_download_url === url && a.state === 'uploaded');
    if (!found || !/^sha256:[a-f0-9]{64}$/.test(found.digest)) throw Error('发布附件不完整');
    return found;
  }
  const tgz = asset(file);
  const sums = asset('SHA256SUMS.txt');
  if (!(tgz.size > 0 && tgz.size <= limit && sums.size <= 1024 * 1024)) throw Error('附件大小异常');
  const bytes = Buffer.from(await (await get(sums.browser_download_url, 15000)).arrayBuffer());
  if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== sums.digest) throw Error('校验清单不匹配');
  const hash = checksum(bytes.toString(), file);
  if ('sha256:' + hash !== tgz.digest) throw Error('发布摘要不匹配');
  await mkdir(cache(dir), {recursive:true});
  Object.assign(plan, { version, hash, file: join(cache(dir), file) });
  try { await verify(plan.file, plan, runtimeVersion); return plan; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temp = plan.file + '.' + randomUUID() + '.part';
  try {
    const response = await get(tgz.browser_download_url, 300000);
    let size = 0;
    await pipeline(response.body, async function* (stream) {
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > tgz.size) throw Error('下载大小异常');
        yield chunk;
      }
    }, createWriteStream(temp, {flags:'wx'}));
    if (size !== tgz.size) throw Error('下载不完整');
    report?.('verifying', version);
    await verify(temp, plan, runtimeVersion);
    await rename(temp, plan.file);
    return plan;
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function status(dir, name, state, version, message) {
  await mkdir(cache(dir), { recursive: true });
  await writeFile(join(cache(dir), name + '.json'), JSON.stringify({
    time: new Date().toISOString(), state, version, message
  }, null, 2));
}

async function desktopBusy() {
  const { stdout } = await run(systemTool('tasklist'),
    ['/NH', '/FO', 'CSV', '/FI', 'IMAGENAME eq ' + basename(process.execPath)], { windowsHide:true, timeout:8000 });
  const pids = [...stdout.matchAll(/^"[^"\r\n]+","(\d+)"/gm)].map(m => +m[1]);
  return !pids.includes(process.pid) || pids.some(pid => pid !== process.pid);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

export async function applyUpdates({dir, installAnchor}, plans, busy = desktopBusy) {
  const host = (await json(installAnchor)).version;
  const ready = [];
  for (const plan of plans) {
    try {
      if (host !== plan.host || !newer(plan.version, plan.from) ||
          await enabled(dir, plan.name, plan.from) !== plan.source) continue;
      await verify(plan.file, plan, host);
      ready.push(plan);
    } catch (error) {
      await status(dir, plan.name, 'skipped', plan.version, error.message);
    }
  }
  if (!ready.length) return;
  if (await busy()) {
    for (const p of ready) await status(dir, p.name, 'deferred', p.version, '桌面端仍在运行');
    return;
  }
  const cli = join(dirname(dirname(installAnchor)), 'dsh-desktop-host', 'lib', 'cli.js');
  const home = dirname(dirname(dir));
  // Only DSH writes the profile. Use its lock and the exact files we checked.
  try {
    await run(process.execPath, ['--expose-internals', cli, 'plugin', '--profile', 'desktop', 'add',
      ...ready.map(plan => plan.file)], {
      cwd: dir, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      env: {...process.env, ELECTRON_RUN_AS_NODE:'1', DSH_HOME:home}
    });
  } catch {
    for (const p of ready) await status(dir, p.name, 'failed', p.version, 'DSH 安装失败，请检查插件管理日志');
    return;
  }
  const manifest = await json(join(dir, 'package.json'));
  for (const p of ready) {
    const spec = manifest.dependencies?.[p.name];
    const ok = spec?.startsWith('file:') && resolve(dir, spec.slice(5)) === p.file &&
      await enabled(dir, p.name, p.version) === spec;
    await status(dir, p.name, ok ? 'installed' : 'failed', p.version);
  }
}

function handoff(profile, plans) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--apply-after-exit',
    JSON.stringify({profile, plans, hostPid:process.pid, desktopPid:process.ppid})], {
    detached: true, windowsHide: true, stdio: 'ignore', cwd: profile.dir,
    env: {...process.env, ELECTRON_RUN_AS_NODE:'1'}
  });
  child.on('error', () => {});
  child.unref();
}

if (import.meta.main && process.argv[2] === '--apply-after-exit') {
  const {profile, plans, hostPid, desktopPid} = JSON.parse(process.argv[3]);
  const deadline = Date.now() + 60000;
  while (alive(hostPid) || alive(desktopPid)) {
    if (Date.now() >= deadline) process.exit(0);
    await delay(500);
  }
  await applyUpdates(profile, plans);
}

export function startCheck(profile, spec, state, onExit, get) {
  if (state.seen.has(spec.name)) return;
  state.seen.add(spec.name);
  let result = 'skipped';
  let target = spec.from;
  const report = (phase, version) => {
    result = phase;
    if (version) target = version;
    spec.report?.(phase, target);
  };
  return check(profile, {...spec, report}, state.queries, get).then(async plan => {
    if (plan) {
      if (!state.plans.length) onExit(state.plans);
      state.plans.push(plan);
      report('pending', plan.version);
    }
    if (result === 'skipped') report('skipped');
    return status(profile.dir, spec.name, result, target);
  }, error => {
    report(error.code === 'DSH_INCOMPATIBLE' ? 'incompatible' : 'skipped');
    return status(profile.dir, spec.name, result, target, error.message);
  });
}

// The badge only reads this launch's public state. Never expose paths, URLs or diagnostics.
export function statusHandler(read) {
  return (req, res) => {
    const loopback = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
    if (req.method !== 'GET' || !loopback || req.headers['x-dsh-update-status'] !== '1' ||
        !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(req.headers.host ?? '') ||
        (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) ||
        !['same-origin','none',undefined].includes(req.headers['sec-fetch-site'])) {
      res.writeHead(403);
      return res.end();
    }
    const {state, version, time} = read();
    res.writeHead(200, {'Content-Type':'application/json', 'Cache-Control':'no-store'});
    res.end(JSON.stringify({state, version, time}));
  };
}

export function registerStartupUpdate(ctx, name, from, repo) {
  const p = ctx?.get?.('profileContext');
  const state = globalThis[key] ??= { seen:new Set(), queries:new Map(), plans:[] };
  const views = state.views ??= new Map();
  let previous;
  const report = (phase, version) => {
    if (phase === 'checked' && previous?.state === 'installed' && previous.version === from) phase = 'updated';
    views.set(name, {state:phase, version, time:Date.now()});
  };
  if (ctx?.webServer?.register) {
    ctx.effect(() => ctx.webServer.register({
      kind:'exact', path:'/api/' + name + '/update-status',
      handler: statusHandler(() => views.get(name) ?? {state:'inactive'})
    }), name + ': update status');
  }
  if (process.platform !== 'win32' || p?.name !== 'desktop' || !p.startedBundles?.includes(name) ||
      !p.installAnchor || !p.runtimeVersion || !p.home || !p.dir ||
      resolve(p.dir) !== resolve(p.home, 'profiles', 'desktop')) return;
  const host = join(dirname(dirname(p.installAnchor)), 'dsh-desktop-host', 'lib', 'index.js');
  if (!process.argv[1] || resolve(process.argv[1]).toLowerCase() !== host.toLowerCase()) return;
  const profile = {dir:p.dir, installAnchor:p.installAnchor, runtimeVersion:p.runtimeVersion};
  if (state.seen.has(name)) return;
  report('checking', from);
  // Share the release index across bundles, even if Cordis reloads a plugin.
  const timer = setTimeout(async () => {
    previous = await json(join(cache(profile.dir), name + '.json')).catch(() => undefined);
    startCheck(profile, {name, from, repo, report}, state, plans => {
      process.once('exit', code => {
        if (code === 0 && plans.length) handoff(profile, plans);
      });
    })?.catch(() => console.warn('[' + name + '] 无法写入更新状态'));
  }, 3000);
  timer.unref();
}
