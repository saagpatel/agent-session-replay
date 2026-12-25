#!/usr/bin/env python3
"""Writes SessionStrip.xcodeproj/project.pbxproj. Standard library only.

Run from anywhere: python3 quicklook/scripts/make_xcodeproj.py
The output is deterministic, so the project can be regenerated and diffed.
The extension compiles the same source files the Swift package tests use.
"""
import hashlib
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
PROJ = ROOT / "SessionStrip.xcodeproj"

def uid(name: str) -> str:
    return hashlib.md5(name.encode()).hexdigest()[:24].upper()

core = sorted(p.name for p in (ROOT / "Sources/SessionStripCore").glob("*.swift"))
ui = sorted(p.name for p in (ROOT / "Sources/SessionStripUI").glob("*.swift"))

# (path relative to quicklook/, type)
app_src = [("App/SessionStripApp.swift", "sourcecode.swift")]
ext_src = [("Extension/PreviewViewController.swift", "sourcecode.swift")]
ext_src += [(f"Sources/SessionStripCore/{n}", "sourcecode.swift") for n in core]
ext_src += [(f"Sources/SessionStripUI/{n}", "sourcecode.swift") for n in ui]
other = [
    ("App/Info.plist", "text.plist.xml"), ("App/App.entitlements", "text.plist.entitlements"),
    ("Extension/Info.plist", "text.plist.xml"), ("Extension/Extension.entitlements", "text.plist.entitlements"),
]
files = app_src + ext_src + other
fref = {p: uid("fileref:" + p) for p, _ in files}
bfile = {p: uid("buildfile:" + p) for p, _ in files}

APP_ID, EXT_ID = "org.agentsessionreplay.SessionStrip", "org.agentsessionreplay.SessionStrip.Preview"
prod_app, prod_ext = uid("product:app"), uid("product:ext")
t_app, t_ext = uid("target:app"), uid("target:ext")
src_app, src_ext, emb = uid("phase:src:app"), uid("phase:src:ext"), uid("phase:embed")
res_app, res_ext = uid("phase:res:app"), uid("phase:res:ext")
fw_app, fw_ext = uid("phase:fw:app"), uid("phase:fw:ext")
proj, main_group, prod_group = uid("project"), uid("group:main"), uid("group:products")
cfg_proj, cfg_app, cfg_ext = uid("cfglist:proj"), uid("cfglist:app"), uid("cfglist:ext")
dep, depproxy, embed_bf = uid("dependency"), uid("depproxy"), uid("buildfile:embed")

def settings(d):
    return "{\n" + "".join(f"\t\t\t\t{k} = {v};\n" for k, v in sorted(d.items())) + "\t\t\t}"

common = {
    "MACOSX_DEPLOYMENT_TARGET": "14.0", "SDKROOT": "macosx", "SWIFT_VERSION": "5.0",
    "CODE_SIGN_STYLE": "Manual", "CODE_SIGN_IDENTITY": '"-"', "ENABLE_HARDENED_RUNTIME": "NO",
    "GENERATE_INFOPLIST_FILE": "NO", "ONLY_ACTIVE_ARCH": "NO", "CURRENT_PROJECT_VERSION": "1",
    "MARKETING_VERSION": "0.1", "ENABLE_USER_SCRIPT_SANDBOXING": "YES",
}
app_cfg = {"PRODUCT_BUNDLE_IDENTIFIER": APP_ID, "PRODUCT_NAME": "SessionStrip",
           "INFOPLIST_FILE": "App/Info.plist", "CODE_SIGN_ENTITLEMENTS": "App/App.entitlements",
           "LD_RUNPATH_SEARCH_PATHS": '"$(inherited) @executable_path/../Frameworks"'}
ext_cfg = {"PRODUCT_BUNDLE_IDENTIFIER": EXT_ID, "PRODUCT_NAME": "SessionStripPreview",
           "INFOPLIST_FILE": "Extension/Info.plist", "CODE_SIGN_ENTITLEMENTS": "Extension/Extension.entitlements",
           "LD_RUNPATH_SEARCH_PATHS": '"$(inherited) @executable_path/../Frameworks @executable_path/../../../../Frameworks"',
           "SKIP_INSTALL": "YES"}

o = []
o.append("// !$*UTF8*$!\n{\n\tarchiveVersion = 1;\n\tclasses = {\n\t};\n\tobjectVersion = 56;\n\tobjects = {\n")
o.append("\n/* Begin PBXBuildFile section */\n")
for p, _ in app_src + ext_src:
    o.append(f"\t\t{bfile[p]} = {{isa = PBXBuildFile; fileRef = {fref[p]}; }};\n")
o.append(f"\t\t{embed_bf} = {{isa = PBXBuildFile; fileRef = {prod_ext}; settings = {{ATTRIBUTES = (RemoveHeadersOnCopy, ); }}; }};\n")
o.append("/* End PBXBuildFile section */\n")
o.append("\n/* Begin PBXContainerItemProxy section */\n")
o.append(f"\t\t{depproxy} = {{isa = PBXContainerItemProxy; containerPortal = {proj}; proxyType = 1; remoteGlobalIDString = {t_ext}; remoteInfo = SessionStripPreview; }};\n")
o.append("/* End PBXContainerItemProxy section */\n")
o.append("\n/* Begin PBXCopyFilesBuildPhase section */\n")
o.append(f"\t\t{emb} = {{\n\t\t\tisa = PBXCopyFilesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tdstPath = \"\";\n\t\t\tdstSubfolderSpec = 13;\n\t\t\tfiles = (\n\t\t\t\t{embed_bf},\n\t\t\t);\n\t\t\tname = \"Embed Foundation Extensions\";\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t}};\n")
o.append("/* End PBXCopyFilesBuildPhase section */\n")
o.append("\n/* Begin PBXFileReference section */\n")
for p, t in files:
    o.append(f"\t\t{fref[p]} = {{isa = PBXFileReference; lastKnownFileType = {t}; path = \"{p}\"; sourceTree = \"<group>\"; }};\n")
o.append(f"\t\t{prod_app} = {{isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = SessionStrip.app; sourceTree = BUILT_PRODUCTS_DIR; }};\n")
o.append(f"\t\t{prod_ext} = {{isa = PBXFileReference; explicitFileType = \"wrapper.app-extension\"; includeInIndex = 0; path = SessionStripPreview.appex; sourceTree = BUILT_PRODUCTS_DIR; }};\n")
o.append("/* End PBXFileReference section */\n")
o.append("\n/* Begin PBXFrameworksBuildPhase section */\n")
for ph in (fw_app, fw_ext):
    o.append(f"\t\t{ph} = {{isa = PBXFrameworksBuildPhase; buildActionMask = 2147483647; files = (); runOnlyForDeploymentPostprocessing = 0; }};\n")
o.append("/* End PBXFrameworksBuildPhase section */\n")
o.append("\n/* Begin PBXGroup section */\n")
kids = ",\n".join(f"\t\t\t\t{fref[p]}" for p, _ in files)
o.append(f"\t\t{main_group} = {{\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n{kids},\n\t\t\t\t{prod_group},\n\t\t\t);\n\t\t\tsourceTree = \"<group>\";\n\t\t}};\n")
o.append(f"\t\t{prod_group} = {{\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n\t\t\t\t{prod_app},\n\t\t\t\t{prod_ext},\n\t\t\t);\n\t\t\tname = Products;\n\t\t\tsourceTree = \"<group>\";\n\t\t}};\n")
o.append("/* End PBXGroup section */\n")
o.append("\n/* Begin PBXNativeTarget section */\n")
o.append(f"\t\t{t_app} = {{\n\t\t\tisa = PBXNativeTarget;\n\t\t\tbuildConfigurationList = {cfg_app};\n\t\t\tbuildPhases = (\n\t\t\t\t{src_app},\n\t\t\t\t{fw_app},\n\t\t\t\t{res_app},\n\t\t\t\t{emb},\n\t\t\t);\n\t\t\tbuildRules = (\n\t\t\t);\n\t\t\tdependencies = (\n\t\t\t\t{dep},\n\t\t\t);\n\t\t\tname = SessionStrip;\n\t\t\tproductName = SessionStrip;\n\t\t\tproductReference = {prod_app};\n\t\t\tproductType = \"com.apple.product-type.application\";\n\t\t}};\n")
o.append(f"\t\t{t_ext} = {{\n\t\t\tisa = PBXNativeTarget;\n\t\t\tbuildConfigurationList = {cfg_ext};\n\t\t\tbuildPhases = (\n\t\t\t\t{src_ext},\n\t\t\t\t{fw_ext},\n\t\t\t\t{res_ext},\n\t\t\t);\n\t\t\tbuildRules = (\n\t\t\t);\n\t\t\tdependencies = (\n\t\t\t);\n\t\t\tname = SessionStripPreview;\n\t\t\tproductName = SessionStripPreview;\n\t\t\tproductReference = {prod_ext};\n\t\t\tproductType = \"com.apple.product-type.app-extension\";\n\t\t}};\n")
o.append("/* End PBXNativeTarget section */\n")
o.append("\n/* Begin PBXProject section */\n")
o.append(f"\t\t{proj} = {{\n\t\t\tisa = PBXProject;\n\t\t\tattributes = {{\n\t\t\t\tBuildIndependentTargetsInParallel = 1;\n\t\t\t\tLastUpgradeCheck = 2700;\n\t\t\t}};\n\t\t\tbuildConfigurationList = {cfg_proj};\n\t\t\tcompatibilityVersion = \"Xcode 14.0\";\n\t\t\tdevelopmentRegion = en;\n\t\t\thasScannedForEncodings = 0;\n\t\t\tknownRegions = (\n\t\t\t\ten,\n\t\t\t\tBase,\n\t\t\t);\n\t\t\tmainGroup = {main_group};\n\t\t\tproductRefGroup = {prod_group};\n\t\t\tprojectDirPath = \"\";\n\t\t\tprojectRoot = \"\";\n\t\t\ttargets = (\n\t\t\t\t{t_app},\n\t\t\t\t{t_ext},\n\t\t\t);\n\t\t}};\n")
o.append("/* End PBXProject section */\n")
o.append("\n/* Begin PBXResourcesBuildPhase section */\n")
for ph in (res_app, res_ext):
    o.append(f"\t\t{ph} = {{isa = PBXResourcesBuildPhase; buildActionMask = 2147483647; files = (); runOnlyForDeploymentPostprocessing = 0; }};\n")
o.append("/* End PBXResourcesBuildPhase section */\n")
o.append("\n/* Begin PBXSourcesBuildPhase section */\n")
for ph, srcs in ((src_app, app_src), (src_ext, ext_src)):
    fl = ",\n".join(f"\t\t\t\t{bfile[p]}" for p, _ in srcs)
    o.append(f"\t\t{ph} = {{\n\t\t\tisa = PBXSourcesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n{fl},\n\t\t\t);\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t}};\n")
o.append("/* End PBXSourcesBuildPhase section */\n")
o.append("\n/* Begin PBXTargetDependency section */\n")
o.append(f"\t\t{dep} = {{isa = PBXTargetDependency; target = {t_ext}; targetProxy = {depproxy}; }};\n")
o.append("/* End PBXTargetDependency section */\n")
o.append("\n/* Begin XCBuildConfiguration section */\n")
cfgs = []
for lst, base, extra in ((cfg_proj, common, {}), (cfg_app, {}, app_cfg), (cfg_ext, {}, ext_cfg)):
    ids = []
    for name in ("Debug", "Release"):
        cid = uid(f"cfg:{lst}:{name}")
        ids.append(cid)
        s = dict(base); s.update(extra)
        if lst == cfg_proj:
            s["SWIFT_OPTIMIZATION_LEVEL"] = '"-Onone"' if name == "Debug" else '"-O"'
        o.append(f"\t\t{cid} = {{\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {settings(s)};\n\t\t\tname = {name};\n\t\t}};\n")
    cfgs.append((lst, ids))
o.append("/* End XCBuildConfiguration section */\n")
o.append("\n/* Begin XCConfigurationList section */\n")
for lst, ids in cfgs:
    o.append(f"\t\t{lst} = {{\n\t\t\tisa = XCConfigurationList;\n\t\t\tbuildConfigurations = (\n\t\t\t\t{ids[0]},\n\t\t\t\t{ids[1]},\n\t\t\t);\n\t\t\tdefaultConfigurationIsVisible = 0;\n\t\t\tdefaultConfigurationName = Release;\n\t\t}};\n")
o.append("/* End XCConfigurationList section */\n")
o.append(f"\t}};\n\trootObject = {proj};\n}}\n")

(PROJ).mkdir(exist_ok=True)
(PROJ / "project.pbxproj").write_text("".join(o))
print("wrote", PROJ / "project.pbxproj")
