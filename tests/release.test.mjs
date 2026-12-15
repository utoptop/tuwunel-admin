import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
test("release cleanup keeps current, container-referenced and unrelated images", () => {
  const result = spawnSync(
    "python3",
    [
      "-c",
      `
import importlib.util
spec=importlib.util.spec_from_file_location('release','scripts/release.py')
r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)
def img(id='old',tags=None,source=r.SOURCE):
 return {'Id':id,'RepoTags':tags if tags is not None else [r.IMAGE+':1.2'],'Config':{'Labels':{'org.opencontainers.image.source':source}}}
assert r.removable(img(),{'current','used'})
assert r.removable(img(tags=[]),set())
assert not r.removable(img(id='current'),{'current','used'})
assert not r.removable(img(id='used'),{'current','used'})
assert not r.removable(img(tags=['another-app:latest']),set())
assert not r.removable(img(source='other-project'),set())
`,
    ],
    { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("release uses only native Mac and Tailscale utop workers and verifies all tags", () => {
  const result = spawnSync("python3", ["-c", `
import json, importlib.util
spec=importlib.util.spec_from_file_location('release','scripts/release.py')
r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)
report="""Name: hybrid
Driver: docker-container
Nodes:
Name: mac-arm
Endpoint: desktop-linux
Status: running
Platforms: linux/arm64*, linux/amd64
Name: utop-amd64
Endpoint: utop
Status: running
Platforms: linux/amd64*, linux/arm64
"""
def must_stop(f):
    try: f()
    except SystemExit: return
    raise AssertionError("unexpected release fallback")
for altered in [report.replace('Endpoint: utop','Endpoint: r'), report.replace('running','stopped'),
                report.replace('arm64*','amd64*'), report.replace('amd64*','amd64'),
                report.split('Name: utop-amd64')[0], report + 'Name: extra']:
    must_stop(lambda: r.check_builder(altered))
seen=[]
online=True
arches=['arm64','amd64']
def fake(*args,capture=False):
    seen.append(args)
    if args[1:3]==('context','inspect'):
        return json.dumps([{'Name':n,'Endpoints':{'docker':{'Host':h}}} for n,h in [
          ('desktop-linux','unix:///docker.sock'),('utop','ssh://utop')]])
    if args[0]=='ssh': return 'hostname 100.64.0.10'
    if args[0]=='tailscale': return json.dumps({'Peer':{'test':{'HostName':'utop-test','Online':online,'TailscaleIPs':['100.64.0.10']}}})
    if args[1:3]==('buildx','inspect'): return report
    if 'imagetools' in args:
        return json.dumps({'manifests':[{'platform':{'os':'linux','architecture':a}} for a in arches]})
r.run=fake
r.publish('1.7.5')
builds=[cmd for cmd in seen if cmd[:3]==('docker','buildx','build')]
assert len(builds)==1
b=builds[0]
assert b[b.index('--builder')+1]=='hybrid' and b[b.index('--platform')+1]=='linux/arm64,linux/amd64'
assert 'webdist=./dist' in b and '--push' in b
assert sorted(cmd[-1] for cmd in seen if 'imagetools' in cmd)==sorted(r.IMAGE+':'+t for t in ['1.0','1.7','1.7.5'])
online=False
seen.clear()
must_stop(lambda: r.publish('1.7.5'))
assert not any('build' in cmd or '--push' in cmd for cmd in seen)
arches.pop()
must_stop(lambda: r.manifest('1.7.5'))
`], { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
  assert.equal(result.status, 0, result.stderr);
});
