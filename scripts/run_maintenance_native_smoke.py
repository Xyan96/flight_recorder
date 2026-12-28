#!/usr/bin/env python3
"""One fresh, fictional-only native smoke of the original unsigned Release.

This does not force network disconnection or inspect the live JavaScript heap.
Native no-SW behavior is supported separately by the version-bound dedicated
SW tests; this smoke verifies packaged native startup, text/ink durability and
actual Release identity. No old simulator or physical device is accepted.
"""
import hashlib,json,os,plistlib,shutil,sqlite3,subprocess
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1];os.chdir(ROOT)
OUT=ROOT/'build/maintenance/native-smoke';OUT.mkdir(parents=True,exist_ok=True)
REG=OUT/'owned-simulator.json';NAME='FlightRecorder Maintenance R15 Smoke 26.5 20261106';RUNTIME='com.apple.CoreSimulator.SimRuntime.iOS-26-5'
BUNDLE='com.xiazhiyuan.flightrecorder';APP=ROOT/'build/ReleaseSimulator/Build/Products/Release-iphonesimulator/App.app'
DRIVER=ROOT/'scripts/test_maintenance_release_ui.py';TEST=ROOT/'tests/maintenance/MaintenanceSmokeUITests.swift'

def capture(*args):return subprocess.check_output(args,text=True).strip()
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def dump(name,value):
 with (OUT/name).open('x') as file:json.dump(value,file,ensure_ascii=False,indent=2);file.write('\n')
def devices():return {d['udid']:(runtime,d) for runtime,group in json.loads(capture('xcrun','simctl','list','devices','-j'))['devices'].items() for d in group}
def source_hashes():return {p:sha(ROOT/p) for p in json.loads((ROOT/'SOURCE_ORIGIN.json').read_text())['copiedProductFiles']}
def app_data(sid):
 p=Path(capture('xcrun','simctl','get_app_container',sid,BUNDLE,'data')).resolve()
 assert p.is_relative_to((Path.home()/'Library/Developer/CoreSimulator/Devices'/sid/'data/Containers/Data/Application').resolve());return p

assert not REG.exists(),'An earlier attempt exists; inspect its outcome before creating or rerunning anything'
release=json.loads((ROOT/'build/maintenance/release/final-release-verification.json').read_text())
assert release['passed'] and release['version']=='1.2(15)' and release['nativeBytesMatchValidated14']
before=source_hashes();assert before==release['sourceHashesAfter']
assert NAME not in [d['name'] for _,d in devices().values()]
sid=capture('xcrun','simctl','create',NAME,'com.apple.CoreSimulator.SimDeviceType.iPad-Air-5th-generation',RUNTIME)
dump('owned-simulator.json',{'sid':sid,'name':NAME,'runtime':RUNTIME,'fictionalOnly':True,'createdByThisRun':True})
rt,device=devices()[sid];assert rt==RUNTIME and device['name']==NAME
subprocess.run(['xcrun','simctl','boot',sid],check=True);subprocess.run(['xcrun','simctl','bootstatus',sid,'-b'],check=True)
dump('inputs.json',{'sourceHashes':before,'releaseVerificationSHA256':sha(ROOT/'build/maintenance/release/final-release-verification.json'),'driverSHA256':sha(DRIVER),'testSourceSHA256':sha(TEST),'orchestratorSHA256':sha(Path(__file__)),'actualAppPath':str(APP),'oldSimulatorsReused':False})
command=['python3',str(DRIVER),'--simulator',sid,'--app',str(APP),'--expected-build','15','--output',str(OUT/'actual-ui'),'--only-testing','test15FictionalTextInkSaveRestart']
with (OUT/'actual-ui.log').open('x') as file:subprocess.run(command,stdout=file,stderr=subprocess.STDOUT,check=True,timeout=600)
ui=json.loads((OUT/'actual-ui/summary.json').read_text());assert ui['passed']
subprocess.run(['xcrun','simctl','terminate',sid,BUNDLE],capture_output=True)
data=app_data(sid);source=data/'Library/Application Support/FlightRecorderStorage/store-v2.sqlite3';assert source.is_file()
# Copy raw source bytes first; SQLite opens only the derived analysis copy.
evidence=OUT/'source-evidence';analysis=OUT/'analysis';evidence.mkdir();analysis.mkdir()
files={}
for suffix in ['', '-wal','-shm','-journal']:
 file=Path(str(source)+suffix)
 if file.exists():
  content=file.read_bytes();(evidence/file.name).write_bytes(content);(analysis/file.name).write_bytes(content)
  files[file.name]={'bytes':len(content),'sha256':hashlib.sha256(content).hexdigest()}
connection=sqlite3.connect(analysis/'store-v2.sqlite3')
kv=dict(connection.execute('SELECT key,value FROM kv'));legacy=dict(connection.execute('SELECT key,value FROM legacy'));connection.close()
assert len(kv)==len(legacy)==7
S='flight-log-pwa-v1';A='flight-log-record-archive-v1';draft=json.loads(kv[S]);archive=json.loads(kv[A])
assert draft['common']['flightNo']=='9915' and draft['common']['aircraftNo']=='0015'
assert 'FICTIONAL MAINTENANCE 15' in draft['pages'][0]['comm-note-0'] and len(archive)==1
assert archive[0]['state']['handwriting']==draft['handwriting']
points=sum(len(stroke) for page in draft['handwriting']['pages'] for cell in page.values() for stroke in cell.get('strokes',[]));assert points>0
assert files=={name:{'bytes':(source.parent/name).stat().st_size,'sha256':sha(source.parent/name)} for name in files},'Evidence check altered source bytes'
# Metadata observation is supplemental, never proof of forced offline operation.
webkit=data/'Library/WebKit'
sw_metadata=[str(p.relative_to(data)) for p in webkit.rglob('*') if 'serviceworker' in p.name.lower()] if webkit.exists() else []
configuration=json.loads((APP/'capacitor.config.json').read_text());assert not configuration.get('server',{}).get('url')
assert configuration['plugins']['CapacitorHttp']['enabled'] is False and configuration['plugins']['CapacitorCookies']['enabled'] is False
assert source_hashes()==before
result={'passed':True,'version':'1.2(15)','actualReleaseSmokeCases':1,'sourceHashesBefore':before,'sourceHashesAfter':source_hashes(),'sourceStable':True,'simulator':sid,'simulatorName':NAME,'runtime':RUNTIME,'fictionalDataOnly':True,'freshSimulator':True,'oldSimulatorsReused':False,'old14RegressionsRerun':False,'actualUI':ui,'nativeSQLiteRows':7,'archiveCount':1,'vectorPoints':points,'textAndInkAfterColdRestart':True,'nativeResourcesBundledLocally':True,'capacitorServerURLAbsent':True,'capacitorHTTPAndCookiesDisabled':True,'forcedNetworkDisconnectionPerformed':False,'liveSWRegistryDirectlyInspected':False,'serviceWorkerMetadataPathsObserved':sw_metadata,'nativeNoSWProofRequiresVersionBoundDedicatedSWTest':True,'sourceEvidence':files,'actualDriverSHA256':sha(OUT/'actual-ui/driver-source.py'),'actualTestSourceSHA256':sha(OUT/'actual-ui/test-source.swift'),'orchestratorSHA256':sha(Path(__file__)),'physicalDeviceOperated':False,'signed':False,'deployed':False,'limits':['No forced airplane-mode or host-network alteration was performed','SW registration absence is covered by source-bound native mock tests, not inferred from UI or metadata alone','Physical iPadOS26.3/Pencil remain unverified','Validated 14 native77/UI9/large evidence is reused only for unchanged scope']}
dump('summary.json',result)
subprocess.run(['xcrun','simctl','shutdown',sid],check=True)
print(json.dumps({'passed':True,'actualReleaseSmokeCases':1,'archiveCount':1,'vectorPoints':points,'productFiles':len(before),'forcedOfflineClaim':False}),flush=True)
