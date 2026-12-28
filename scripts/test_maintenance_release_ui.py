"""Run native UI regression against the original formal Release app artifact.

Only the simulator UI-test target is generated in a copied project. The app
resources are not instrumented or reset; xctestrun targets the original Release
product and its installed UUID/resources are verified after execution.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys

DRIVER_SOURCE_BYTES = Path(__file__).read_bytes()
ROOT = Path(__file__).resolve().parent.parent
os.chdir(ROOT)
parser = argparse.ArgumentParser()
parser.add_argument('--simulator', required=True)
parser.add_argument('--app', required=True, type=Path)
parser.add_argument('--expected-build', default='15', choices=['15'])
parser.add_argument('--output', required=True, type=Path)
parser.add_argument('--only-testing', action='append', default=[])
parser.add_argument('--reuse-prepared', type=Path)
args = parser.parse_args()
if not args.only_testing: parser.error("Explicit --only-testing is required; never run the synthetic seed by default")
devices = json.loads(subprocess.check_output(['xcrun','simctl','list','devices','available','-j']))['devices']
found = [(rt, d) for rt, ds in devices.items() for d in ds if d['udid'] == args.simulator]
allowed = {'FlightRecorder Maintenance R15 Smoke 26.5 20261106'}
if len(found) != 1 or found[0][1]['name'] not in allowed or found[0][0] != 'com.apple.CoreSimulator.SimRuntime.iOS-26-5':
    parser.error('Only this task\'s isolated synthetic simulators are allowed')
info = plistlib.loads((args.app/'Info.plist').read_bytes())
if info['CFBundleIdentifier'] != 'com.xiazhiyuan.flightrecorder' or str(info['CFBundleVersion']) != args.expected_build:
    parser.error('Use the maintenance Release 1.2(15) artifact')
for method in args.only_testing:
    if not re.fullmatch('test[A-Za-z0-9_]+', method): parser.error('Invalid test method')
if args.only_testing != ['test15FictionalTextInkSaveRestart']: parser.error('Only the single maintenance smoke is authorized in this harness')
if args.app.resolve() != (ROOT/'build/ReleaseSimulator/Build/Products/Release-iphonesimulator/App.app').resolve(): parser.error('Use the artifact built in this maintenance root')
if args.reuse_prepared: parser.error('This fresh single-case smoke never reuses an older simulator project')
out = args.output.resolve()
if not out.is_relative_to((ROOT/'build').resolve()): parser.error('Store output only under this maintenance build directory')
out.mkdir(parents=True, exist_ok=False)
(out/'driver-source.py').write_bytes(DRIVER_SOURCE_BYTES)
base = args.reuse_prepared.resolve()/'Project' if args.reuse_prepared else out/'Project'
if not args.reuse_prepared:
    shutil.copytree(ROOT/'ios/App', base, ignore=shutil.ignore_patterns('.build','Pods','build','DerivedData','xcuserdata'))
shutil.copy2(ROOT/'ios/debug.xcconfig', base/'debug.xcconfig')
shutil.copy2(ROOT/'tests/maintenance/MaintenanceSmokeUITests.swift', base/'MaintenanceSmokeUITests.swift')
shutil.copy2(ROOT/'tests/maintenance/MaintenanceSmokeUITests.swift', out/'test-source.swift')
project = base/'App.xcodeproj/project.pbxproj'
source = project.read_text().replace('path = ../debug.xcconfig;', 'path = debug.xcconfig;')

def entry(section, text):
    global source
    if args.reuse_prepared: return
    end = '/* End '+section+' section */'
    if end in source: source = source.replace(end, text+'\n'+end)
    else: source = source.replace('\n\t};\n\trootObject', '\n/* Begin '+section+' section */\n'+text+'\n/* End '+section+' section */\n\t};\n\trootObject')

i = {n:f'EE250000000000000000{x:04X}' for x,n in enumerate(['target','file','product','buildfile','sources','frameworks','resources','configlist','debug','release','dependency','proxy'],1)}
entry('PBXBuildFile', f'{i["buildfile"]} = {{isa = PBXBuildFile; fileRef = {i["file"]}; }};')
entry('PBXFileReference', f'{i["file"]} = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = MaintenanceSmokeUITests.swift; sourceTree = SOURCE_ROOT; }};\n{i["product"]} = {{isa = PBXFileReference; explicitFileType = wrapper.cfbundle; path = FlightReleaseUITests.xctest; sourceTree = BUILT_PRODUCTS_DIR; }};')
entry('PBXSourcesBuildPhase', f'{i["sources"]} = {{isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = ({i["buildfile"]},); runOnlyForDeploymentPostprocessing = 0; }};')
entry('PBXFrameworksBuildPhase', f'{i["frameworks"]} = {{isa = PBXFrameworksBuildPhase; buildActionMask = 2147483647; files = (); runOnlyForDeploymentPostprocessing = 0; }};')
entry('PBXResourcesBuildPhase', f'{i["resources"]} = {{isa = PBXResourcesBuildPhase; buildActionMask = 2147483647; files = (); runOnlyForDeploymentPostprocessing = 0; }};')
entry('PBXContainerItemProxy', f'{i["proxy"]} = {{isa = PBXContainerItemProxy; containerPortal = 504EC2FC1FED79650016851F; proxyType = 1; remoteGlobalIDString = 504EC3031FED79650016851F; remoteInfo = App; }};')
entry('PBXTargetDependency', f'{i["dependency"]} = {{isa = PBXTargetDependency; target = 504EC3031FED79650016851F; targetProxy = {i["proxy"]}; }};')
entry('PBXNativeTarget', f'{i["target"]} = {{isa = PBXNativeTarget; buildConfigurationList = {i["configlist"]}; buildPhases = ({i["sources"]}, {i["frameworks"]}, {i["resources"]},); buildRules = (); dependencies = ({i["dependency"]},); name = FlightReleaseUITests; productName = FlightReleaseUITests; productReference = {i["product"]}; productType = "com.apple.product-type.bundle.ui-testing"; }};')
for cfg in ('debug','release'):
    entry('XCBuildConfiguration', f'{i[cfg]} = {{isa = XCBuildConfiguration; name = {cfg.title()}; buildSettings = {{CODE_SIGNING_ALLOWED = NO; GENERATE_INFOPLIST_FILE = YES; IPHONEOS_DEPLOYMENT_TARGET = 15.0; PRODUCT_BUNDLE_IDENTIFIER = com.xiazhiyuan.flightrecorder.regression.uitests; PRODUCT_NAME = "$(TARGET_NAME)"; SDKROOT = iphoneos; SUPPORTED_PLATFORMS = iphonesimulator; SWIFT_VERSION = 5.0; TARGETED_DEVICE_FAMILY = 2; TEST_TARGET_NAME = App; ENABLE_TESTING_SEARCH_PATHS = YES; }}; }};')
entry('XCConfigurationList', f'{i["configlist"]} = {{isa = XCConfigurationList; buildConfigurations = ({i["debug"]}, {i["release"]},); defaultConfigurationIsVisible = 0; defaultConfigurationName = Release; }};')
source = source.replace('targets = (\n\t\t\t\t504EC3031FED79650016851F /* App */,', f'targets = (\n\t\t\t\t{i["target"]},\n\t\t\t\t504EC3031FED79650016851F /* App */,')
project.write_text(source)
ref = f'<BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{i["target"]}" BuildableName="FlightReleaseUITests.xctest" BlueprintName="FlightReleaseUITests" ReferencedContainer="container:App.xcodeproj"/>'
scheme = f'<?xml version="1.0" encoding="UTF-8"?><Scheme LastUpgradeVersion="2710" version="1.7"><BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES"><BuildActionEntries><BuildActionEntry buildForTesting="YES" buildForRunning="NO" buildForProfiling="NO" buildForArchiving="NO" buildForAnalyzing="YES">{ref}</BuildActionEntry></BuildActionEntries></BuildAction><TestAction buildConfiguration="Release" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.IDEFoundation.Launcher.PosixSpawn" shouldUseLaunchSchemeArgsEnv="YES"><Testables><TestableReference skipped="NO">{ref}</TestableReference></Testables></TestAction></Scheme>'
(base/'App.xcodeproj/xcshareddata/xcschemes/FlightReleaseUITests.xcscheme').write_text(scheme)
env = dict(os.environ)
env.update({'GIT_TERMINAL_PROMPT':'0','GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null','CLANG_MODULE_CACHE_PATH':str(out/'ModuleCache'),'SWIFTPM_MODULECACHE_OVERRIDE':str(out/'SwiftPMModuleCache')})
dd = args.reuse_prepared.resolve()/'DerivedData' if args.reuse_prepared else out/'DerivedData'
common = ['-destination','platform=iOS Simulator,id='+args.simulator,'-parallel-testing-enabled','NO','CODE_SIGNING_ALLOWED=NO','CODE_SIGNING_REQUIRED=NO']
build = ['xcodebuild','-project',str(base/'App.xcodeproj'),'-scheme','FlightReleaseUITests','-configuration','Release','-derivedDataPath',str(dd),'-clonedSourcePackagesDirPath',str(ROOT/'build/SourcePackages'),'-packageCachePath',str(ROOT/'build/SwiftPackageCache'),'-disablePackageRepositoryCache','-onlyUsePackageVersionsFromResolvedFile','-skipPackageUpdates','-scmProvider','system']+common+['build-for-testing']
with (out/'build.log').open('w') as f:
    built = subprocess.run(build,env=env,stdout=f,stderr=subprocess.STDOUT,timeout=240)
if built.returncode: print('UI test-target build failed: '+str(out/'build.log')); raise SystemExit(built.returncode)
xctestruns = list((dd/'Build/Products').glob('*.xctestrun'))
assert len(xctestruns)==1
runfile = xctestruns[0]
config = plistlib.loads(runfile.read_bytes())
patched = []
def patch(value):
    if isinstance(value,dict):
        if 'UITargetAppPath' in value:
            patched.append(value['UITargetAppPath'])
            value['UITargetAppPath']=str(args.app.resolve())
            value['UITargetAppBundleIdentifier']='com.xiazhiyuan.flightrecorder'
        for v in value.values(): patch(v)
    elif isinstance(value,list):
        for index,v in enumerate(value):
            if isinstance(v,str) and v.endswith('/App.app'):
                value[index]=str(args.app.resolve())
            else: patch(v)
patch(config)
assert patched, 'xctestrun has no explicit app target; refusing ambiguous test app'
runfile.write_bytes(plistlib.dumps(config))
command = ['xcodebuild','test-without-building','-xctestrun',str(runfile)]+common+['-resultBundlePath',str(out/'results.xcresult'),'-test-timeouts-enabled','YES','-default-test-execution-time-allowance','240','-maximum-test-execution-time-allowance','300']
command += ['-only-testing:FlightReleaseUITests/MaintenanceSmokeUITests/'+method for method in args.only_testing]
print('Running formal Release UI tests: '+str(out),flush=True)
with (out/'test.log').open('w') as f:
    try: tested = subprocess.run(command,env=env,stdout=f,stderr=subprocess.STDOUT,timeout=480)
    except subprocess.TimeoutExpired: tested = subprocess.CompletedProcess(command,124)
def uuids(p):
    return re.findall(r'UUID: ([0-9A-F-]+)',subprocess.check_output(['xcrun','dwarfdump','--uuid',str(p)],text=True))
installed = Path(subprocess.check_output(['xcrun','simctl','get_app_container',args.simulator,'com.xiazhiyuan.flightrecorder','app'],text=True).strip())
names = ['index.html','styles.css','handwriting.js','icon.svg','icon-180.png','manifest.json','app.js','sw.js','storage.js','icon-512.png']
same_web = all((installed/'public'/n).read_bytes()==(args.app/'public'/n).read_bytes() for n in names)
same_uuid = uuids(installed/'App')==uuids(args.app/'App')
summary = {'exit':tested.returncode,'actualUITestDriverSHA256':hashlib.sha256(DRIVER_SOURCE_BYTES).hexdigest(),'runtime':found[0][0],'formalBundle':'com.xiazhiyuan.flightrecorder','version':info['CFBundleShortVersionString']+'('+str(info['CFBundleVersion'])+')','configuration':'Release','originalReleaseAppPath':str(args.app.resolve()),'installedAppUUIDs':uuids(installed/'App'),'installedMatchesOriginalReleaseUUID':same_uuid,'webResourcesMatchOriginalRelease':same_web,'appResourcesModified':False,'fictionalOnly':True,'selectedTests':args.only_testing,'xcresult':str(out/'results.xcresult'),'passed':tested.returncode==0 and same_web and same_uuid}
(out/'summary.json').write_text(json.dumps(summary,indent=2)+'\n')
print(json.dumps(summary),flush=True)
raise SystemExit(0 if summary['passed'] else 1)
