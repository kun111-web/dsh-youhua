import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { latest, check, startCheck, applyUpdates, statusHandler } from '../src/startup-update.mjs';

const name = 'dsh-usage-stats-local', repo = 'dsh-youhua', from = '1.2.9', version = '1.2.10';
const spec = { name, repo, from };
const host = '0.4.0-rc.2';
const release = (v, extra) => ({ tag_name:name + '-v' + v, ...extra });
const url = v => 'https://github.com/kun111-web/dsh-youhua/releases/download/' + name + '-v' + v + '/';
const file = v => name + '-' + v + '.tgz';
const sha = data => hash('sha256', data);

async function fixture(t, local = false) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-startup-test-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const installAnchor = join(dir, 'anchor.json');
  await writeFile(installAnchor, JSON.stringify({ version:host }));
  const installed = join(dir,'node_modules',name);
  await mkdir(installed,{recursive:true});
  await writeFile(join(installed,'package.json'),JSON.stringify({name,version:from}));
  const source = local ? 'file:' + join(dir,file(from)) : url(from) + file(from);
  const manifest = {dependencies:{[name]:source},dsh:{profile:{bundles:[name]}}};
  const save = () => writeFile(join(dir,'package.json'), JSON.stringify(manifest));
  await save();
  await mkdir(join(dir,'package'));
  const pack = async (overrides = {}) => {
    const pkg = { name,version,dsh:{bundle:{}},engines:{dsh:'0.4.0-rc.1 || ' + host}, ...overrides };
    await writeFile(join(dir,'package/package.json'), JSON.stringify(pkg));
    execFileSync('tar',['-czf',file(version),'package/package.json'],{cwd:dir,windowsHide:true});
    const data = await readFile(join(dir,file(version)));
    const sums = sha(data) + '  ' + file(version) + '\n';
    await writeFile(join(dir,'SHA256SUMS.txt'),sums);
    const asset = (filename,body) => ({name:filename,state:'uploaded',digest:'sha256:'+sha(body),
      size:body.length,browser_download_url:url(version)+filename});
    const assets = [asset(file(version),data),asset('SHA256SUMS.txt',sums)];
    const get = async address => {
      if (address.startsWith('https://api.github.com/repos/kun111-web/dsh-youhua/releases?')) return Response.json([release(version,{assets})]);
      if (address === assets[1].browser_download_url) return new Response(sums);
      assert.equal(address,url(version)+file(version));
      return new Response(data);
    };
    return { get,assets };
  };
  return {dir,installAnchor,runtimeVersion:host,pack,manifest,save,source};
}

test('badge only returns the local public snapshot to a same-origin reader', () => {
  let reads = 0;
  const handler = statusHandler(() => {
    reads++;
    return {state:'pending', version, time:42, file:'private path', message:'private error'};
  });
  const req = {method:'GET', socket:{remoteAddress:'127.0.0.1'},
    headers:{host:'127.0.0.1:8123', 'x-dsh-update-status':'1'}};
  let code, body;
  const res = {writeHead(c){code=c;}, end(b){body=b;}};
  for (const change of [{method:'POST'}, {socket:{remoteAddress:'192.168.1.4'}},
      {headers:{host:req.headers.host}}, {headers:{...req.headers, origin:'https://other.example'}}]) {
    handler({...req,...change},res);
    assert.equal(code,403);
  }
  assert.equal(reads,0);
  handler(req,res);
  assert.equal(code,200);
  assert.deepEqual(JSON.parse(body), {state:'pending', version, time:42});
});

test('badge reports pending only after successful verification and queueing', async t => {
  const p = await fixture(t);
  for (const compatible of [false,true]) {
    const {get} = await p.pack({engines:{dsh:compatible ? host : '0.0.1'}});
    const state = {seen:new Set(), queries:new Map(), plans:[]};
    const views = [];
    const report = (phase,v) => views.push([phase,v,state.plans.length]);
    await startCheck(p,{...spec,report},state,()=>{},get);
    assert.deepEqual(views, [['downloading',version,0],['verifying',version,0],
      compatible ? ['pending',version,1] : ['incompatible',version,0]]);
  }
});

test('select only newer stable releases of this plugin, by numeric version', () => {
  const releases = [release('1.2.8'),release('3.0.0',{draft:true}),release('2.0.0',{prerelease:true}),
    release('2.0.0-beta.1'),release('1.2.09'),release(version),release('1.2.9'),{tag_name:'another-v9.0.0'}];
  assert.equal(latest(releases,name,from).version,version);
  assert.equal(latest(releases,name,version),undefined);
});

test('one startup lookup per repository and no duplicate handoff after reload', async t => {
  const p = await fixture(t);
  const { get } = await p.pack();
  const state={seen:new Set(),queries:new Map(),plans:[]};
  let calls=0, hooks=0;
  const run=() => startCheck(p,spec,state,() => hooks++,address => {calls++; return get(address)});
  await Promise.all([run(),run(),run()]);
  assert.equal(calls,3);
  assert.equal(hooks,1);
  assert.equal(state.plans.length,1);
  assert.equal(state.plans[0].version,version);
  await check(p,spec,state.queries,address => {calls++; return get(address)});
  assert.equal(calls,4); // reuse release list and checked tarball
});

test('unchanged version, opt-out, disabled and custom sources do not install', async t => {
  const p = await fixture(t);
  const never = () => assert.fail('unexpected network access');
  assert.equal(await check(p,spec,new Map(),async()=>Response.json([release(from)])),undefined);
  p.manifest.dependencies[name]='link:../dev';
  await p.save();
  assert.equal(await check(p,spec,new Map(),never),undefined);
  p.manifest.dependencies[name]=p.source;
  p.manifest.dsh.profile.bundles=[];
  await p.save();
  assert.equal(await check(p,spec,new Map(),never),undefined);
  p.manifest.dsh.profile.bundles=[name];
  await p.save();
  await writeFile(join(p.dir,name+'.auto-update.json'),'false');
  assert.equal(await check(p,spec,new Map(),never),undefined);
});

test('offline mode stays local and rejects incompatible or misnamed packages', async t => {
  const p = await fixture(t,true);
  const run=()=>check(p,{...spec,repo:null},new Map(),()=>assert.fail('network'));
  await p.pack({name:'different-plugin'});
  await assert.rejects(run(),/身份/);
  await p.pack({engines:{dsh:host+'0'}});
  await assert.rejects(run(),/不支持/);
  await p.pack();
  assert.equal((await run()).file,join(p.dir,file(version)));
});

test('untrusted download links and checksum substitution are rejected',async t=>{
  const p = await fixture(t);
  const { get,assets }=await p.pack();
  assets[0].browser_download_url='https://example.org/other.tgz';
  await assert.rejects(check(p,spec,new Map(),get),/不完整/);
  assets[0].browser_download_url=url(version)+file(version);
  assets[0].digest='sha256:'+'0'.repeat(64);
  await assert.rejects(check(p,spec,new Map(),get),/摘要/);
});

test('corrupt downloads leave no runnable package or partial cache file',async t=>{
  const p=await fixture(t);
  const {get,assets}=await p.pack();
  await assert.rejects(check(p,spec,new Map(),address=>address.endsWith('.tgz') ?
    new Response(Buffer.alloc(assets[0].size)) : get(address)),/SHA-256/);
  assert.deepEqual(await readdir(join(p.dir,'.dsh-plugin-updates')),[]);
});

test('exit rechecks source, host, running desktop and bytes before install',async t=>{
  const p=await fixture(t);
  const plan=await check(p,spec,new Map(),(await p.pack()).get);
  let attempts=0;
  const busy=async()=>{attempts++;return true};
  await applyUpdates(p,[plan],busy);
  await applyUpdates(p,[{...plan,host:'different'}],busy);
  await applyUpdates(p,[{...plan,source:'different'}],busy);
  await writeFile(plan.file,'tampered');
  await applyUpdates(p,[plan],busy);
  assert.equal(attempts,1);
  assert.equal(JSON.parse(await readFile(join(p.dir,'.dsh-plugin-updates',name+'.json'))).state,'skipped');
});

test('network failure is contained and is not retried in the same launch',async t=>{
  const p=await fixture(t);
  const state={seen:new Set(),queries:new Map(),plans:[]};
  let calls=0;
  const run=()=>startCheck(p,spec,state,()=>assert.fail('exit hook'),async()=>{calls++;throw Error('offline')});
  await run();
  await run();
  assert.equal(calls,1);
  assert.equal(state.plans.length,0);
  assert.equal(JSON.parse(await readFile(join(p.dir,'.dsh-plugin-updates',name+'.json'))).state,'skipped');
});
