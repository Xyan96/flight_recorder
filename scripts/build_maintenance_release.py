#!/usr/bin/env python3
"""Build/verify only unsigned Release artifacts from this maintenance root.

No npm/cap sync, dependency update, signing, archive, installation, upload or
physical-device command is supported. A complete pre-populated pinned SPM cache
must be present. --sync-web explicitly copies the declared web assets into this
project; the default refuses stale packaged resources.
"""
import argparse,hashlib,json,os,plistlib,re,shutil,subprocess
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
CACHE=ROOT/'build/SourcePackages'
OUT=ROOT/'build/maintenance/release'
PIN='44ae2505f54a80c5e559533950886d0644fc2fca'
BUNDLE='com.xiazhiyuan.flightrecorder'
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--platform',choices=['device','simulator','all'],default='all')
parser.add_argument('--sync-web',action='store_true',help='Copy declared source web assets to this project public directory before validation')
parser.add_argument('--verify-only',action='store_true',help='Verify existing products without launching xcodebuild')
args=parser.parse_args()

def sha(p):
 h=hashlib.sha256()
 with p.open('rb') as f:
  for chunk in iter(lambda:f.read(1024*1024),b''):h.update(chunk)
 return h.hexdigest()

def write_json(path,obj):
 path.parent.mkdir(parents=True,exist_ok=True)
 temp=path.with_name(path.name+'.tmp')
 with temp.open('w') as file:json.dump(obj,file,ensure_ascii=False,indent=2);file.write('\n')
 temp.replace(path)

def source_map(paths):return {str(p.relative_to(ROOT)):sha(p) for p in paths}

origin=json.loads((ROOT/'SOURCE_ORIGIN.json').read_text())
match=re.fullmatch(r'([0-9]+\.[0-9]+)\(([0-9]+)\)',origin['plannedVersion'])
assert match,'SOURCE_ORIGIN plannedVersion must explicitly identify this maintenance version'
version,build=match.groups()
# Absolute paths in SOURCE_ORIGIN are historical provenance. All live paths
# derive from this script so a reviewed maintenance copy can be moved safely.
for path in [ROOT/'build',CACHE,OUT,ROOT/'build/ReleaseDevice',ROOT/'build/ReleaseSimulator',ROOT/'build/SwiftPackageCache',ROOT/'build/ModuleCache',ROOT/'build/SwiftPMModuleCache']:
 assert path.resolve().is_relative_to(ROOT),'Build/cache/output path must remain inside this maintenance root'
 assert path.resolve()==path and not path.is_symlink(),'Build/cache/output directories must not link to another location'
product=[]
for name in origin['copiedProductFiles']:
 p=ROOT/name
 assert p.is_file() and not p.is_symlink() and p.resolve().is_relative_to(ROOT),name
 product.append(p)
web=[p for p in product if p.parent==ROOT/'restored_webarchive']
assert len(web)==10 and {p.name for p in web}=={'index.html','styles.css','handwriting.js','icon.svg','icon-180.png','manifest.json','app.js','sw.js','storage.js','icon-512.png'}
assert {p.name for p in (ROOT/'restored_webarchive').iterdir()}=={p.name for p in web},'Undeclared web assets need explicit review'
if args.sync_web:
 assert not args.verify_only,'--verify-only does not sync or mutate public assets'
 for p in web:shutil.copy2(p,ROOT/'ios/App/App/public'/p.name)
for p in web:assert p.read_bytes()==(ROOT/'ios/App/App/public'/p.name).read_bytes(),'Source/public mismatch: '+p.name
pbx=(ROOT/'ios/App/App.xcodeproj/project.pbxproj').read_text()
assert re.findall(r'CURRENT_PROJECT_VERSION = ([^;]+);',pbx)==[build,build]
assert re.findall(r'MARKETING_VERSION = ([^;]+);',pbx)==[version,version]
assert set(re.findall(r'IPHONEOS_DEPLOYMENT_TARGET = ([^;]+);',pbx))=={'15.0'}
assert set(re.findall(r'PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);',pbx))=={BUNDLE}
assert f'{version}-b{build}' in (ROOT/'restored_webarchive/index.html').read_text()
resolved=ROOT/'ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved'
pins=json.loads(resolved.read_text())['pins'];assert len(pins)==1
assert pins[0]['identity']=='capacitor-swift-pm' and pins[0]['state']=={'revision':PIN,'version':'8.4.0'}
assert 'exact: "8.4.0"' in (ROOT/'ios/App/CapApp-SPM/Package.swift').read_text()
assert (CACHE/'checkouts/capacitor-swift-pm/Package.swift').is_file(),'A complete pre-populated pinned SPM cache is required; no download is attempted'
assert subprocess.check_output(['git','-C',str(CACHE/'checkouts/capacitor-swift-pm'),'rev-parse','HEAD'],text=True).strip()==PIN
assert not subprocess.check_output(['git','-C',str(CACHE/'checkouts/capacitor-swift-pm'),'status','--porcelain','--untracked-files=all'],text=True).strip(),'Pinned dependency checkout must be clean'
for p in CACHE.rglob('*'):
 if p.is_symlink():assert p.resolve().is_relative_to(CACHE.resolve()),'SPM cache must not link to an older candidate'
state_file=CACHE/'workspace-state.json'
state=json.loads(state_file.read_text())
assert {a['targetName'] for a in state['object']['artifacts']}=={'Capacitor','Cordova'}
for item in state['object']['artifacts']:
 artifact=CACHE/'artifacts/capacitor-swift-pm'/item['targetName']/(item['targetName']+'.xcframework')
 assert artifact.is_dir()
 libraries=plistlib.loads((artifact/'Info.plist').read_bytes())['AvailableLibraries']
 assert any(lib.get('SupportedPlatform')=='ios' and not lib.get('SupportedPlatformVariant') for lib in libraries)
 assert any(lib.get('SupportedPlatform')=='ios' and lib.get('SupportedPlatformVariant')=='simulator' for lib in libraries)
 for lib in libraries:
  framework=artifact/lib['LibraryIdentifier']/lib['LibraryPath']
  assert (framework/item['targetName']).is_file() and (framework/'Modules/module.modulemap').is_file(),'Incomplete cached framework slice'
 if not args.verify_only:item['path']=str(artifact)
for item in state['object']['dependencies']:
 if item['packageRef']['identity']=='capapp-spm' and not args.verify_only:
  local=str(ROOT/'ios/App/CapApp-SPM');item['packageRef']['location']=local;item['state']['path']=local
if not args.verify_only:write_json(state_file,state)
# Native/storage regressions can be reused only when every Swift byte is equal.
native={str(p.relative_to(ROOT)):sha(p) for p in product if p.suffix=='.swift'}
parent_native={p:value for p,value in origin['parentAllProductHashes'].items() if p.endswith('.swift')}
assert native==parent_native,'Swift inputs changed: original native regressions require rerun'
actual_swift={str(p.relative_to(ROOT)) for p in (ROOT/'ios').rglob('*.swift') if not any(part in {'.build','build','DerivedData','xcuserdata'} for part in p.relative_to(ROOT/'ios').parts)}
assert actual_swift==set(native),'Undeclared Swift inputs must be reviewed'
declared_public={str(p.relative_to(ROOT)) for p in product if p.is_relative_to(ROOT/'ios/App/App/public')}
actual_public={str(p.relative_to(ROOT)) for p in (ROOT/'ios/App/App/public').rglob('*') if p.is_file()}
assert actual_public==declared_public,'Undeclared packaged resources must be reviewed'
before=source_map(product)
OUT.mkdir(parents=True,exist_ok=True)
if not args.verify_only:write_json(OUT/'source-before-build.json',before)
selected=['device','simulator'] if args.platform=='all' else [args.platform]
builds={}
for kind in selected:
 platform='iOS' if kind=='device' else 'iOS Simulator'
 target='ReleaseDevice' if kind=='device' else 'ReleaseSimulator'
 derived=ROOT/'build'/target
 command=['xcodebuild','-project',str(ROOT/'ios/App/App.xcodeproj'),'-scheme','App','-configuration','Release','-destination','generic/platform='+platform,'-derivedDataPath',str(derived),'-clonedSourcePackagesDirPath',str(CACHE),'-packageCachePath',str(ROOT/'build/SwiftPackageCache'),'-disablePackageRepositoryCache','-onlyUsePackageVersionsFromResolvedFile','-skipPackageUpdates','-scmProvider','system','CODE_SIGNING_ALLOWED=NO','CODE_SIGNING_REQUIRED=NO','build']
 assert not any('ProvisioningUpdates' in value or value in ['archive','install','upload'] for value in command)
 prior=None
 if args.verify_only:
  prior=json.loads((OUT/('build-record-'+kind+'.json')).read_text())
  assert prior['sourceHashes']==before,'Current sources differ from the recorded build; rebuild required'
 if not args.verify_only:
  print('START unsigned Release '+kind,flush=True)
  env=dict(os.environ);env.update({'GIT_TERMINAL_PROMPT':'0','GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null','CLANG_MODULE_CACHE_PATH':str(ROOT/'build/ModuleCache'),'SWIFTPM_MODULECACHE_OVERRIDE':str(ROOT/'build/SwiftPMModuleCache')})
  with (OUT/('build-'+kind+'.log')).open('w') as log:subprocess.run(command,env=env,stdout=log,stderr=subprocess.STDOUT,check=True,timeout=600)
 suffix='iphoneos' if kind=='device' else 'iphonesimulator'
 app=derived/'Build/Products'/('Release-'+suffix)/'App.app'
 info=plistlib.loads((app/'Info.plist').read_bytes())
 assert info['CFBundleIdentifier']==BUNDLE and info['CFBundleShortVersionString']==version and str(info['CFBundleVersion'])==build
 assert info['MinimumOSVersion']=='15.0'
 assert not (app/'embedded.mobileprovision').exists() and not (app/'_CodeSignature').exists(),'Only unsigned artifacts are supported'
 resources={}
 for p in web:
  assert sha(app/'public'/p.name)==sha(p)==sha(ROOT/'ios/App/App/public'/p.name)
  resources[p.name]=sha(p)
 builds[kind]={'path':str(app),'version':version,'build':build,'minimumOSVersion':info['MinimumOSVersion'],'bundleID':BUNDLE,'sdkName':info.get('DTSDKName'),'xcodeBuild':info.get('DTXcodeBuild'),'executableSHA256':sha(app/'App'),'uuid':subprocess.check_output(['xcrun','dwarfdump','--uuid',str(app/'App')],text=True).strip(),'unsigned':True,'webResources':resources,'command':command}
 if prior is not None:
  assert builds[kind]['executableSHA256']==prior['build']['executableSHA256'] and builds[kind]['uuid']==prior['build']['uuid'],'Existing artifact differs from recorded build'
 print('PASS unsigned Release '+kind,flush=True)
after=source_map(product);assert before==after,'Product inputs changed during build or verification'
if not args.verify_only:
 for kind,item in builds.items():write_json(OUT/('build-record-'+kind+'.json'),{'sourceHashes':after,'build':item,'builderSHA256':sha(Path(__file__))})
result={'passed':True,'version':origin['plannedVersion'],'sourceHashesBefore':before,'sourceHashesAfter':after,'productSourceStable':True,'productFiles':len(product),'webFiles':len(web),'nativeSwiftHashes':native,'nativeBytesMatchValidated14':True,'pinnedDependencyVersion':'8.4.0','pinnedDependencyRevision':PIN,'builds':builds,'verifyOnly':args.verify_only,'signed':False,'archived':False,'installed':False,'published':False,'physicalDeviceOperated':False,'networkRestrictionNotEnforcedByThisBuilder':True}
write_json(OUT/('verification-only.json' if args.verify_only else 'final-release-verification.json'),result)
print(json.dumps({'passed':True,'version':origin['plannedVersion'],'platforms':selected,'productFiles':len(product),'nativeUnchanged':True,'verification':str(OUT)}),flush=True)
