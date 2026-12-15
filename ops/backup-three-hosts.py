#!/usr/bin/env python3
"""ContextKeep: consistent snapshots, recovery kits and verified independent copies."""
import argparse, contextlib, datetime as dt, fcntl, gzip, hashlib, json, os, pathlib, posixpath, shlex, shutil, sqlite3, subprocess, tarfile, tempfile
from contextkeep_ops_config import load_profile, space_report, validate_runtime_identity, verify_running_process
P=pathlib.Path
BASE=P('/storage/backups/contextkeep')
HOME=P('/home/operator')
REPO=P('/opt/contextkeep')
STATUS=BASE/'status.json'
def run(args, **kw):
    return subprocess.run(args,check=True,capture_output=True,text=True,timeout=180,**kw).stdout.strip()
def digest(p):
    h=hashlib.sha256()
    with open(p,'rb') as f:
        for b in iter(lambda:f.read(1048576),b''): h.update(b)
    return h.hexdigest()
def write(p,v):
    fd,name=tempfile.mkstemp(prefix=p.name+'.tmp-',dir=p.parent)
    tmp=P(name)
    try:
        with os.fdopen(fd,'w') as f:
            json.dump(v,f,indent=2)
            f.flush();os.fsync(f.fileno())
        os.replace(tmp,p)
    finally:
        tmp.unlink(missing_ok=True)

def validate_runtime_kit(kit, *, expected_tunnel=True):
    """Validate legacy kits or an explicitly declared application-only kit.

    The default preserves the legacy tunnel requirement. An application-only
    consumer must opt in and receives the validated identity manifest, which it
    must also compare with the trusted snapshot/runtime receipt.
    """
    if type(expected_tunnel) is not bool:
        raise ValueError('Expected tunnel presence must be a boolean')
    required={'release/package.json','release/apps/server/dist/cli/restore.js','node'}
    files=set();seen=set();has_tunnel=False;tunnel_members=False
    manifest_bytes=None;source_sha=None;node_sha=None
    with tarfile.open(kit,'r:gz') as archive:
        for member in archive:
            name=member.name.rstrip('/')
            parts=pathlib.PurePosixPath(name).parts
            if (not parts or name.startswith('/') or '..' in parts or '\\' in name
                    or name!=str(pathlib.PurePosixPath(name))
                    or name in seen or parts[0] not in {'release','node','tunnel','runtime-kit.json'}
                    or (parts[0]=='runtime-kit.json' and (name!='runtime-kit.json' or not member.isfile()))):
                raise ValueError('Unsafe or duplicate runtime member: '+member.name)
            seen.add(name)
            tunnel_members=tunnel_members or parts[0]=='tunnel'
            if member.issym() or member.islnk():
                link=member.linkname
                target=posixpath.normpath(posixpath.join(posixpath.dirname(name),link) if member.issym() else link)
                if (not link or link.startswith('/') or '\\' in link
                        or target.split('/')[0] not in {'release','node','tunnel'}):
                    raise ValueError('Runtime link escapes the kit: '+name)
            elif member.isfile():
                identity_member=name in {'runtime-kit.json','release/SOURCE_SHA'}
                if identity_member and member.size>4096:
                    raise ValueError('Runtime identity member is too large: '+name)
                source=archive.extractfile(member)
                if source is None:raise ValueError('Unreadable runtime member: '+name)
                captured=bytearray();node_digest=hashlib.sha256() if name=='node' else None
                size=0
                with source:
                    for chunk in iter(lambda:source.read(1048576),b''):
                        size+=len(chunk)
                        if identity_member:captured.extend(chunk)
                        if node_digest is not None:node_digest.update(chunk)
                if size!=member.size:raise ValueError('Truncated runtime member: '+name)
                if size>0:files.add(name)
                if name=='runtime-kit.json':manifest_bytes=bytes(captured)
                if name=='release/SOURCE_SHA':source_sha=bytes(captured)
                if node_digest is not None:node_sha=node_digest.hexdigest()
            elif not member.isdir():
                raise ValueError('Unsupported runtime member: '+name)
            if name=='tunnel' and member.isdir():has_tunnel=True
    # Read through the gzip trailer too; tar EOF alone need not validate its CRC.
    with gzip.open(kit,'rb') as stream:
        for _ in iter(lambda:stream.read(1048576),b''):pass
    if not required.issubset(files) or (expected_tunnel and not has_tunnel):
        raise ValueError('Runtime kit is missing required runtime files')
    if not expected_tunnel and tunnel_members:
        raise ValueError('Application-only runtime kit contains unexpected tunnel members')
    if manifest_bytes is None:
        if not expected_tunnel:
            raise ValueError('Application-only runtime kit requires an explicit manifest')
        return None

    def unique_object(pairs):
        value={}
        for key,item in pairs:
            if key in value:raise ValueError('Duplicate runtime manifest key: '+key)
            value[key]=item
        return value

    import re
    try:
        manifest=json.loads(manifest_bytes,object_pairs_hook=unique_object)
    except (UnicodeDecodeError,json.JSONDecodeError) as error:
        raise ValueError('Invalid runtime kit manifest') from error
    if (not isinstance(manifest,dict)
            or set(manifest)!={'schemaVersion','release','nodeSha256','components'}
            or type(manifest['schemaVersion']) is not int or manifest['schemaVersion']!=1
            or not isinstance(manifest['release'],str)
            or re.fullmatch(r'[a-f0-9]{40}',manifest['release']) is None
            or not isinstance(manifest['nodeSha256'],str)
            or re.fullmatch(r'[a-f0-9]{64}',manifest['nodeSha256']) is None):
        raise ValueError('Invalid runtime kit manifest contract')
    components=manifest['components']
    if (not isinstance(components,dict) or set(components)!={'release','node','tunnel'}
            or components['release'] is not True or components['node'] is not True
            or type(components['tunnel']) is not bool
            or components['tunnel'] is not expected_tunnel):
        raise ValueError('Runtime kit manifest component expectation differs')
    if source_sha is None or source_sha.strip()!=manifest['release'].encode('ascii'):
        raise ValueError('Runtime kit manifest release differs from SOURCE_SHA')
    if manifest['nodeSha256']!=node_sha:
        raise ValueError('Runtime kit manifest Node hash mismatch')
    return manifest


def ensure_runtime_kit(kit,release,home,node, *, include_tunnel=True):
    """Create one immutable kit; application-only kits declare their identity."""
    if type(include_tunnel) is not bool:
        raise ValueError('Included tunnel presence must be a boolean')
    manifest=None
    if not include_tunnel:
        import re
        release=P(release).resolve(strict=True)
        source=release/'SOURCE_SHA'
        if (re.fullmatch(r'[a-f0-9]{40}',release.name) is None
                or source.is_symlink() or not source.is_file() or source.stat().st_size>4096
                or source.read_bytes().strip()!=release.name.encode('ascii')):
            raise ValueError('Application-only runtime requires its exact release SOURCE_SHA')
        manifest={'schemaVersion':1,'release':release.name,
                  'nodeSha256':digest(P(node).resolve(strict=True)),
                  'components':{'release':True,'node':True,'tunnel':False}}
    if kit.exists():
        existing=validate_runtime_kit(kit,expected_tunnel=include_tunnel)
        if manifest is not None and existing!=manifest:
            raise ValueError('Existing runtime kit differs from the requested release or Node')
        return
    part=kit.with_suffix('.partial')
    try:
        with tarfile.open(part,'w:gz',compresslevel=1,dereference=False) as archive:
            archive.add(release,arcname='release')
            archive.add(P(node).resolve(strict=True),arcname='node')
            if include_tunnel:
                archive.add(home/'.local/lib/contextkeep-tunnel',arcname='tunnel')
            else:
                import io
                payload=json.dumps(manifest,sort_keys=True).encode()
                member=tarfile.TarInfo('runtime-kit.json');member.size=len(payload);member.mode=0o600
                archive.addfile(member,io.BytesIO(payload))
        captured=validate_runtime_kit(part,expected_tunnel=include_tunnel)
        if manifest is not None and captured!=manifest:
            raise ValueError('Captured runtime kit identity changed')
        os.replace(part,kit)
    finally:
        part.unlink(missing_ok=True)
def prune(root, single=False, runtime_root=None):
    runtime_root = runtime_root or root
    import hashlib, json, re, tarfile
    if single:
        # Only NAS: one complete snapshot and its matching runtime kit.
        rows=sorted(root.glob('snapshot-????????T??????Z.tar.gz'),reverse=True)
        if not rows:raise ValueError('No NAS snapshot; retention aborted')
        current=rows[0]
        if current.is_symlink():raise ValueError('Unsafe NAS snapshot')
        with tarfile.open(current,'r:gz') as archive:
            manifest=json.load(archive.extractfile('manifest.json'))
            with archive.extractfile('store.sqlite') as stream:
                if hashlib.file_digest(stream,'sha256').hexdigest()!=manifest['db_sha256']:
                    raise ValueError('NAS snapshot database hash mismatch')
        kit_name=manifest['runtime_kit']
        if not re.fullmatch(r'runtime-[A-Za-z0-9._-]+\.tar\.gz',kit_name):
            raise ValueError('Unsafe runtime kit name')
        kit=runtime_root/kit_name
        if kit.is_symlink():raise ValueError('Unsafe runtime kit')
        with kit.open('rb') as stream:
            if hashlib.file_digest(stream,'sha256').hexdigest()!=manifest['runtime_sha256']:
                raise ValueError('NAS runtime kit hash mismatch')
        for old in rows[1:]:
            if not old.is_symlink():old.unlink()
        for old in runtime_root.glob('runtime-*.tar.gz'):
            if old!=kit and not old.is_symlink() and old.stat().st_mtime<=current.stat().st_mtime:
                old.unlink()
        return
    rows=sorted(root.glob('snapshot-*.tar.gz'),reverse=True)
    keep=set(rows[:96]);days=set()
    for p in rows:
        day=p.name[9:17]
        if day not in days and len(days)<30: keep.add(p);days.add(day)
    expired=[p for p in rows if p not in keep]
    # The daily marker governs runtime garbage collection only. An older
    # successful sweep cannot validate today's retained snapshot set.
    import time
    marker=root/'.runtime-prune-last'
    recent=marker.exists() and 0 <= time.time()-marker.stat().st_mtime < 86400
    if recent and not expired:
        return
    # Keep this helper inside prune: the standby receives only this function.
    # Match restore-snapshot.unpack_snapshot without extracting files to disk.
    def retained_manifest(snapshot):
        from pathlib import PurePosixPath
        if snapshot.is_symlink() or not snapshot.is_file():
            raise ValueError('Unsafe retained snapshot')
        seen=set();manifest=None;db_hash=None
        # Extract by member as we iterate. Looking up members by name can
        # force a second gzip pass through the database.
        with tarfile.open(snapshot,'r:gz') as archive:
            for member in archive:
                name=member.name.rstrip('/')
                path=PurePosixPath(name)
                if (not path.parts or name.startswith('/') or '..' in path.parts or '\\' in name
                        or name!=str(path) or name in seen
                        or not (member.isfile() or member.isdir() or member.issym() or member.islnk())):
                    raise ValueError('Unsafe or duplicate retained snapshot member')
                seen.add(name)
                if name not in {'store.sqlite','manifest.json'}:continue
                if not member.isfile() or (name=='manifest.json' and member.size>1048576):
                    raise ValueError('Unsafe retained snapshot file')
                stream=archive.extractfile(member)
                if stream is None:raise ValueError('Unreadable retained snapshot file')
                with stream:
                    if name=='manifest.json':
                        payload=stream.read()
                        if len(payload)!=member.size:raise ValueError('Truncated retained manifest')
                        manifest=json.loads(payload.decode('utf-8'))
                    else:
                        digest=hashlib.sha256();size=0
                        for block in iter(lambda:stream.read(1048576),b''):
                            digest.update(block);size+=len(block)
                        if size!=member.size:raise ValueError('Truncated retained database')
                        db_hash=digest.hexdigest()
        if not isinstance(manifest,dict):raise ValueError('Missing or invalid retained manifest')
        if db_hash is None or manifest.get('db_sha256')!=db_hash:
            raise ValueError('Missing retained database or hash mismatch')
        counts=manifest.get('counts')
        if (not isinstance(counts,dict) or set(counts)!={'projects','records','sources'}
                or any(type(n) is not int or n<0 for n in counts.values())):
            raise ValueError('Invalid retained snapshot counts')
        release=manifest.get('release')
        if not isinstance(release,str) or not release or release in {'.','..'} or '/' in release or '\\' in release:
            raise ValueError('Invalid retained snapshot release')
        return manifest

    # Runtime archives are shared by many snapshots. Remove only unreferenced
    # archives after every retained snapshot has a matching, verified runtime.
    runtime_refs={}
    for snapshot in keep:
        manifest=retained_manifest(snapshot)
        name=manifest.get('runtime_kit')
        if not isinstance(name,str) or not re.fullmatch(r'runtime-[A-Za-z0-9._-]+\.tar\.gz',name):
            raise ValueError('Unsafe retained runtime kit name')
        expected=manifest.get('runtime_sha256')
        if not isinstance(expected,str) or not re.fullmatch('[0-9a-f]{64}',expected):
            raise ValueError('Invalid retained runtime digest')
        if name in runtime_refs and runtime_refs[name]!=expected:
            raise ValueError('Conflicting retained runtime identity')
        runtime_refs[name]=expected
    for name,expected in runtime_refs.items():
        kit=runtime_root/name
        if kit.is_symlink() or not kit.is_file():raise ValueError('Unsafe retained runtime kit')
        with kit.open('rb') as stream:
            if hashlib.file_digest(stream,'sha256').hexdigest()!=expected:
                raise ValueError('Retained runtime kit hash mismatch')
    for snapshot in expired:
        snapshot.unlink()
    if recent:
        return
    if keep:
        cutoff=max(p.stat().st_mtime for p in keep)
        for kit in runtime_root.glob('runtime-*.tar.gz'):
            if kit.name not in runtime_refs and not kit.is_symlink() and kit.stat().st_mtime<=cutoff:
                kit.unlink()
    marker.touch()
def running_node(run,proc_root=P('/proc')):
    """Bundle the actual service interpreter, never an unrelated PATH default."""
    pid=run(['systemctl','--user','show','contextkeep.service','--property=MainPID','--value'])
    if not pid.isdecimal() or int(pid)<=1:raise RuntimeError('Active ContextKeep MainPID is unavailable')
    executable=(P(proc_root)/pid/'exe').resolve(strict=True)
    if not executable.is_file():raise RuntimeError('Service interpreter is not a regular file')
    return executable

def main(*,base=BASE,home=HOME,repo=REPO,node=None,nas_mount='/mnt/nas',nas_dir=None,runner=None,mounted=None,now=None,config=None,dry_run=False,report_space=False,runtime_observer=None,proc_root=P('/proc')):
    profile_file=config or os.environ.get('CONTEXTKEEP_OPS_CONFIG')
    configured=bool(profile_file)
    profile=load_profile(config)
    profile_path=P(profile_file).expanduser() if configured else None
    if profile_path is not None and (profile_path.is_symlink() or not profile_path.is_file()):
        raise RuntimeError('Configured operations profile must be a regular file')
    if not configured:
        # Preserve the installed script's defaults when tests or an existing
        # unit invokes main with explicit legacy paths.
        profile.update({'home_dir':str(P(home).resolve()),'repo_dir':str(P(repo).resolve()),
                        'backup_dir':str(P(base).resolve()),'runtime_kit_dir':str(P(base).resolve()),
                        'data_dir':str((P(repo)/'apps/server/data').resolve()),
                        'release_dir':str((P(home)/'releases/contextkeep/current').resolve()),
                        'nas_mount':str(P(nas_mount).resolve()),
                        'nas_dir':str(P(nas_dir).resolve() if nas_dir is not None else P(nas_mount).resolve()/'backups/contextkeep')})
    base=P(profile['backup_dir']);home=P(profile['home_dir']);repo=P(profile['repo_dir'])
    nas_mount=profile['nas_mount'];nas_dir=P(profile['nas_dir'])
    runner=runner or run
    observed=runner(['hostname'])
    if not isinstance(observed,str):observed=getattr(observed,'stdout','')
    observed=observed.strip()
    runtime=None
    if configured:
        if observed != profile['primary_host']:
            raise RuntimeError('Configured primary host does not match this host')
        runtime=runtime_observer(profile,runner) if runtime_observer is not None else verify_running_process(runner,proc_root=proc_root)
        identity=validate_runtime_identity(profile,observed,runtime.get('data_dir'),runtime.get('release_dir'))
        identity.update({'verification':'running_process',**runtime})
        if node is None:node=runtime['node']
    else:
        identity=validate_runtime_identity(profile,observed,profile['data_dir'],profile['release_dir'],require_observed=False)
        identity['verification']='legacy_configured_paths_only'
    report=space_report(profile)
    if report_space or dry_run:
        result={'dry_run':bool(dry_run),'identity':identity,'space':report,'backup_dir':str(base)}
        print(json.dumps(result))
        return result
    old_umask=os.umask(0o077)
    try:
        base.mkdir(parents=True,exist_ok=True)
        with open(base/'backup.lock','a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            return backup(base,home,repo,base/'status.json',node,nas_mount,
                          nas_dir,runner,mounted or os.path.ismount,now,
                          profile=profile if configured else None,runtime=runtime,profile_path=profile_path)
    finally:
        os.umask(old_umask)

def backup(BASE,HOME,REPO,STATUS,node,nas_mount,NAS,run,mounted,now,profile=None,runtime=None,profile_path=None):
    if profile is not None:
        runtime=runtime or verify_running_process(run)
        validate_runtime_identity(profile,run(['hostname']).strip(),runtime.get('data_dir'),runtime.get('release_dir'))
    elif run(['hostname'])!='server':
        raise RuntimeError('Only the active primary may run this job')
    run(['systemctl','--user','is-active','contextkeep.service'])
    node=P(runtime['node']) if runtime is not None and node is None else (running_node(run) if node is None else P(node))
    now=now or dt.datetime.now(dt.timezone.utc);stamp=now.strftime('%Y%m%dT%H%M%SZ')
    release=(P(profile['release_dir']) if profile is not None else HOME/'releases/contextkeep/current').resolve(strict=True)
    data_dir=P(profile['data_dir']) if profile is not None else REPO/'apps/server/data'
    kit_dir=P(profile['runtime_kit_dir']) if profile is not None else BASE
    kit_dir.mkdir(parents=True,exist_ok=True)
    kit=kit_dir/('runtime-'+release.name+'.tar.gz')
    ensure_runtime_kit(kit,release,HOME,node)
    kit_hash=digest(kit)
    with tempfile.TemporaryDirectory(prefix='ck-snapshot-',dir=BASE) as tmp:
        tmp=P(tmp);db=tmp/'store.sqlite'
        with contextlib.closing(sqlite3.connect((data_dir/'store.sqlite').resolve().as_uri()+'?mode=ro',uri=True)) as src:
            with contextlib.closing(sqlite3.connect(db)) as dst:
                src.backup(dst)
                if dst.execute('pragma integrity_check').fetchall()!=[('ok',)]:raise ValueError('Snapshot integrity check failed')
                if dst.execute('pragma foreign_key_check').fetchall():raise ValueError('Snapshot foreign-key check failed')
                counts={t:dst.execute('select count(*) from '+t).fetchone()[0] for t in ['projects','records','sources']}
        manifest={'created_at':now.isoformat(),'primary':profile['primary_host'] if profile is not None else 'server','release':release.name,'db_sha256':digest(db),'runtime_kit':kit.name,'runtime_sha256':kit_hash,'counts':counts,'integrity':'ok'}
        write(tmp/'manifest.json',manifest)
        archive=BASE/('snapshot-'+stamp+'.tar.gz')
        part=archive.with_suffix('.partial')
        try:
            with tarfile.open(part,'w:gz',compresslevel=1) as t:
                t.add(db,arcname='store.sqlite');t.add(tmp/'manifest.json',arcname='manifest.json')
                t.add(REPO/'apps/server/.env',arcname='config/app.env')
                for n in ['mcp.env','secrets.env','release.env','tunnel.env','mcp-authorization','mcp-tunnel.yaml','codex-env.sh']:
                    t.add(HOME/'.config/contextkeep'/n,arcname='config/'+n)
                # Optional integrations must travel with the unit drop-ins that load them.
                for n in ['oidc.env','glitchtip.env','metrics.env']:
                    p=HOME/'.config/contextkeep'/n
                    if p.is_file():t.add(p,arcname='config/'+n)
                if profile_path is not None:
                    t.add(profile_path,arcname='config/contextkeep-ops-profile.json',recursive=False)
                for n in ['contextkeep.service','contextkeep.service.d','contextkeep-mcp-tunnel.service','contextkeep-backup.service','contextkeep-backup.timer']:
                    p=HOME/'.config/systemd/user'/n
                    if p.exists():t.add(p,arcname='systemd/'+n)
                # Keep the installed retention hook and unit drop-in in the
                # recovery archive. A fresh host must be able to reproduce the
                # effective 4-recent + 3-daily policy, not the pre-hook default.
                for name, archive_name in [
                    ('.local/bin/contextkeep-minimal-retention.py', 'ops/contextkeep-minimal-retention.py'),
                    ('.config/systemd/user/contextkeep-backup.service.d/minimal-retention.conf',
                     'systemd/contextkeep-backup.service.d/minimal-retention.conf'),
                ]:
                    installed=HOME/name
                    if installed.exists():
                        if not installed.is_file() or installed.is_symlink():
                            raise ValueError('Unsafe installed retention component: '+str(installed))
                        t.add(installed,arcname=archive_name,recursive=False)
                for n in ['ops','docs/operations','docs/archive/trackers/CK_DR_TRACKER-2026-09-24.md']:
                    p=REPO/n
                    if p.exists():t.add(p,arcname='source/'+n)
            os.replace(part,archive)
        finally:
            part.unlink(missing_ok=True)
    ah=digest(archive)
    # Intermediate reports cannot claim primary success before retention completes.
    status={**manifest,'snapshot':archive.name,'snapshot_sha256':ah,'cadence_minutes':15,'retention':'NAS: one verified snapshot and matching runtime; server/Dell: 96 recent + 30 daily snapshots','copies':{'server':{'ok':False,'verified_at':now.isoformat(),'path':str(archive),'sha256':ah}}}
    if STATUS.exists():
        old=json.loads(STATUS.read_text())
        if 'restore_test' in old:status['restore_test']=old['restore_test']
    remote_target=profile['dell_target'] if profile is not None else 'operator@100.64.0.142'
    remote_dir=profile['dell_dir'] if profile is not None else '/home/operator/backups/contextkeep'
    # Only controlled error categories belong in replicated status files.
    # SSH, rsync and filesystem exceptions can carry private arguments.
    class CopyFailure(Exception):pass
    for target in ['dell','nas']:
        try:
            if target=='dell':
                remote=remote_target;dest=remote_dir
                quoted_dest=shlex.quote(dest)
                run(['ssh','-o','BatchMode=yes','-o','ConnectTimeout=8',remote,'mkdir -p -- '+quoted_dest+' && chmod 700 -- '+quoted_dest])
                run(['rsync','-a','--timeout=60',str(kit),str(archive),remote+':'+shlex.quote(dest+'/')])
                for p,h in [(kit,kit_hash),(archive,ah)]:
                    actual=run(['ssh','-o','BatchMode=yes','-o','ConnectTimeout=8',remote,'sha256sum -- '+shlex.quote(dest+'/'+p.name)]).split()[0]
                    if actual!=h:raise CopyFailure('Dell hash mismatch')
                path=dest+'/'+archive.name
            else:
                if not mounted(nas_mount):raise CopyFailure('NAS mount missing')
                dest=NAS;dest.mkdir(parents=True,exist_ok=True)
                for p,h in [(kit,kit_hash),(archive,ah)]:
                    out=dest/p.name
                    if not out.exists() or digest(out)!=h:
                        part=out.with_suffix('.partial')
                        try:
                            shutil.copyfile(p,part);os.replace(part,out)
                        finally:
                            part.unlink(missing_ok=True)
                    if digest(out)!=h:raise CopyFailure('NAS hash mismatch')
                path=str(dest/archive.name);prune(dest,single=True)
            status['copies'][target]={'ok':True,'verified_at':now.isoformat(),'path':path,'sha256':ah,'runtime_sha256':kit_hash}
        except CopyFailure as e:
            status['copies'][target]={'ok':False,'error':str(e)}
        except Exception:
            status['copies'][target]={'ok':False,'error':'Backup transfer or verification failed'}
        write(STATUS,status)
    try:
        prune(BASE,runtime_root=kit_dir)
    except Exception:
        # Publish the failed outcome without leaking private paths or diagnostics.
        status['copies']['server'].update(ok=False,error='Retention failed')
    else:
        status['copies']['server']['ok']=True
    # Retention only affects this job's timestamped snapshots, never live data.
    if status['copies']['server']['ok'] and status['copies'].get('dell',{}).get('ok'):
        try:
            code="from pathlib import Path\n"+__import__('inspect').getsource(prune)+f"\nprune(Path({remote_dir!r}))"
            run(['ssh','-o','BatchMode=yes','-o','ConnectTimeout=8',remote_target,'python3 -'],input=code)
        except Exception:
            status['copies']['dell'].update(ok=False,error='Retention failed')
    targets=['dell','nas']
    status['publication']={target:{'ok':True} for target in ['server',*targets]}
    # Outcomes only move from success to failure. If a later publication fails,
    # restart with the corrected document so earlier reachable replicas cannot
    # retain green claims about that failure. At most N+1 rounds are necessary.
    for _ in range(len(targets)+1):
        write(STATUS,status)
        changed=False
        for target in targets:
            if not status['publication'][target]['ok']:continue
            try:
                if target=='dell':
                    run(['rsync','-a','--timeout=60',str(STATUS),remote_target+':'+shlex.quote(remote_dir+'/')])
                else:
                    if not mounted(nas_mount):raise RuntimeError('NAS mount missing for status publication')
                    write(NAS/'status.json',status)
            except Exception:
                message='Status publication failed'
                status['publication'][target].update(ok=False,error=message)
                status['copies'][target]['ok']=False
                status['copies'][target].setdefault('error',message)
                changed=True
                break
        if not changed:break
    # Unreachable replicas cannot be updated; primary explicitly marks them
    # failed. Every reachable status destination received the same final document,
    # even when its snapshot/runtime verification or retention failed.
    write(STATUS,status)
    print(json.dumps({'snapshot':archive.name,'counts':counts,'copies':{k:v['ok'] for k,v in status['copies'].items()}}))
    if not all(v['ok'] for v in status['copies'].values()):raise SystemExit(1)
    return status
if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--config',help='Private JSON operations profile; CONTEXTKEEP_OPS_CONFIG is also supported')
    parser.add_argument('--dry-run',action='store_true',help='Validate primary/data/runtime identity and report space without mutation')
    parser.add_argument('--report-space',action='store_true',help='Report runtime-kit capacity without running a backup')
    args=parser.parse_args()
    main(config=args.config,dry_run=args.dry_run,report_space=args.report_space)
