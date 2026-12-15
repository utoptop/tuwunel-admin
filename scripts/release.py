#!/usr/bin/env python3
"""Build/push this project, verify its manifest, then remove its local leftovers."""
import argparse
import hashlib
import json
import re
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
IMAGE = 'utoptop/tuwunel-admin'
SOURCE = 'https://github.com/utoptop/tuwunel-admin'
BUILDER = 'hybrid'
NODES = {'mac-arm': ('desktop-linux', 'linux/arm64'), 'utop-amd64': ('utop', 'linux/amd64')}


def run(*args, capture=False):
    if args[0] == 'docker' and args[1] != '--context':
        args = ('docker', '--context', 'desktop-linux', *args[1:])
    return subprocess.run(args, cwd=ROOT, check=True, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def check_builder(report):
    # A star marks an explicitly assigned platform. Ignore QEMU capabilities.
    nodes = {}
    for block in re.split(r'(?m)^Name:\s+', report)[2:]:
        fields = dict(re.findall(r'(?m)^(\w+):[ \t]*(.*)$', block))
        name = block.splitlines()[0].strip()
        pinned = [p.strip()[:-1] for p in fields.get('Platforms', '').split(',') if p.strip().endswith('*')]
        if fields.get('Status', '').strip() != 'running' or len(pinned) != 1 or name in nodes:
            raise SystemExit('Expected two running native workers with explicit platforms')
        nodes[name] = (fields.get('Endpoint', '').strip(), pinned[0])
    if nodes != NODES:
        raise SystemExit('Expected hybrid: mac-arm → desktop-linux/arm64, utop-amd64 → utop/amd64')


def check_nodes():
    endpoints = json.loads(run('docker', 'context', 'inspect', 'desktop-linux', 'utop', capture=True))
    hosts = {c['Name']: c['Endpoints']['docker']['Host'] for c in endpoints}
    if not hosts['desktop-linux'].startswith('unix://') or hosts['utop'] != 'ssh://utop':
        raise SystemExit('Expected the local Docker socket and ssh://utop')
    config = run('ssh', '-G', '-T', 'utop', capture=True)
    host = next(line.split()[1] for line in config.splitlines() if line.startswith('hostname '))
    peers = json.loads(run('tailscale', 'status', '--json', capture=True)).get('Peer') or {}
    if not any(p.get('Online') and host in p.get('TailscaleIPs', []) and
               re.fullmatch(r'utop(?:-.*)?', p.get('HostName', ''), re.I) for p in peers.values()):
        raise SystemExit('SSH alias utop must point to the online Tailscale utop peer')
    check_builder(run('docker', 'buildx', 'inspect', BUILDER, capture=True))
    print('Mac → linux/arm64 | Tailscale utop → linux/amd64', flush=True)


def manifest(tag):
    raw = run('docker', 'buildx', 'imagetools', 'inspect', '--raw', IMAGE + ':' + tag, capture=True)
    platforms = [m.get('platform', {}) for m in json.loads(raw)['manifests']]
    arches = sorted(p.get('architecture') for p in platforms if p.get('os') == 'linux')
    if arches != ['amd64', 'arm64']:
        raise SystemExit('Incomplete multi-platform tag: ' + tag)
    return hashlib.sha256(raw.encode()).hexdigest()


def publish(version):
    check_nodes()
    run('npm', 'run', 'build')
    tags = list(dict.fromkeys([version, '.'.join(version.split('.')[:2]), '1.0']))
    run('docker', 'buildx', 'build', '--builder', BUILDER, '--platform', 'linux/arm64,linux/amd64',
        '--build-context', 'webdist=./dist', *(part for tag in tags for part in ('--tag', IMAGE + ':' + tag)),
        '--push', '.')
    with ThreadPoolExecutor(max_workers=3) as pool:
        if len(set(pool.map(manifest, tags))) != 1:
            raise SystemExit('Published tags point to different manifests')
    for tag in tags:
        run('docker', 'pull', IMAGE + ':' + tag)


def image_ids(ref):
    return set(run('docker', 'image', 'ls', '-aq', '--no-trunc', '--filter', ref, capture=True).split())


def removable(image, protected):
    tags = image.get('RepoTags') or []
    labels = image.get('Config', {}).get('Labels') or {}
    return (image['Id'] not in protected
            and labels.get('org.opencontainers.image.source') == SOURCE
            and all(tag.startswith(IMAGE + ':') for tag in tags))


def cleanup(version, legacy_builder=None, dry_run=False):
    protected = image_ids('reference=' + IMAGE + ':1.0') | image_ids('reference=' + IMAGE + ':' + version)
    containers = run('docker', 'ps', '-aq', capture=True).split()
    if containers:
        protected |= {c['Image'] for c in json.loads(run('docker', 'inspect', *containers, capture=True))}
    candidates = image_ids('label=org.opencontainers.image.source=' + SOURCE)
    if candidates:
        for image in json.loads(run('docker', 'image', 'inspect', *sorted(candidates), capture=True)):
            if not removable(image, protected):
                print('Keep image:', image['Id'][:19], image.get('RepoTags'), flush=True)
                continue
            refs = image.get('RepoTags') or [image['Id']]
            print('Remove project image:', ', '.join(refs), flush=True)
            if not dry_run:
                # No --force: Docker retains any image that acquires a container reference.
                run('docker', 'image', 'rm', *refs)
    if legacy_builder:
        print('Remove identifiable legacy cache only:', legacy_builder, flush=True)
        if not dry_run:
            run('docker', 'buildx', 'prune', '--builder', legacy_builder, '--force',
                '--filter', 'description~=tuwunel-admin', '--filter', 'inuse=false')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--version', default='1.7.8')
    parser.add_argument('--cleanup-only', action='store_true')
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--check-nodes', action='store_true')
    parser.add_argument('--legacy-builder', help='Only prune cache explicitly mentioning tuwunel-admin in this shared builder')
    args = parser.parse_args()
    if not re.fullmatch(r'\d+\.\d+(?:\.\d+)?', args.version):
        parser.error('version must be numeric major.minor[.patch]')
    if args.check_nodes:
        check_nodes()
        return
    if args.cleanup_only or args.dry_run:
        cleanup(args.version, args.legacy_builder, args.dry_run)
        return
    publish(args.version)
    cleanup(args.version, args.legacy_builder)


if __name__ == '__main__':
    main()
