"""Embed the native macOS filter into an unpublished staging bundle and sign inside-out."""
import argparse
import datetime
import pathlib
import plistlib
import shutil
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
HOST = "cc.cdkai.nova.guard"
FILTER = HOST + ".filter"
GROUP = "group." + HOST
NE = "com.apple.developer.networking.networkextension"
INSTALL = "com.apple.developer.system-extension.install"
GROUP_KEY = "com.apple.security.application-groups"


def run(*args):
    subprocess.run(args, check=True)


def write(path, data):
    path.write_bytes(plistlib.dumps(data))


def profile(path, bundle, capability, expected_team=None):
    raw = subprocess.check_output(["/usr/bin/security", "cms", "-D", "-i", path])
    record = plistlib.loads(raw)
    ent = record["Entitlements"]
    team = record["TeamIdentifier"][0]
    qualified = f"{team}.{bundle}"
    if (record["ExpirationDate"].replace(tzinfo=datetime.timezone.utc) <= datetime.datetime.now(datetime.timezone.utc)
            or (expected_team and team != expected_team)
            or ent.get("com.apple.application-identifier", ent.get("application-identifier")) != qualified
            or capability not in ent.get(NE, [])
            or GROUP not in ent.get(GROUP_KEY, [])
            or (bundle == HOST and not ent.get(INSTALL))):
        raise ValueError(f"描述文件不匹配或已过期（{bundle}）")
    out = {NE: [capability], GROUP_KEY: [GROUP],
           "com.apple.application-identifier": qualified, "com.apple.developer.team-identifier": team}
    if bundle == HOST:
        out[INSTALL] = True
    else:
        out["com.apple.security.app-sandbox"] = True
    return team, out


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("app", type=pathlib.Path, help="newly built staging app")
    p.add_argument("--compile-only", action="store_true", help="generate an uninstalled unsigned test bundle")
    p.add_argument("--identity")
    p.add_argument("--host-profile", type=pathlib.Path)
    p.add_argument("--filter-profile", type=pathlib.Path)
    p.add_argument("--development", action="store_true")
    args = p.parse_args()
    app = args.app.resolve()
    if pathlib.Path("/Applications") in app.parents or pathlib.Path.home() / "Applications" in app.parents:
        p.error("只接受独立打包目录")
    contents = app / "Contents"
    host_info = plistlib.loads((contents / "Info.plist").read_bytes())
    if host_info["CFBundleIdentifier"] != HOST:
        p.error("需要 NOVA Guard 正式包的 bundle ID")
    ext = contents / "Library/SystemExtensions" / f"{FILTER}.systemextension"
    if ext.exists():
        p.error("目标中已有扩展，请使用全新打包目录")
    profiles = [args.host_profile, args.filter_profile]
    if not args.compile_only:
        if not all(profiles) or not args.identity or args.identity.strip() == "-":
            p.error("需要签名身份与两个描述文件")
        cap = "content-filter-provider" if args.development else "content-filter-provider-systemextension"
        team, host_ent = profile(profiles[0], HOST, cap)
        _, filter_ent = profile(profiles[1], FILTER, cap, team)
    elif any(profiles) or args.identity:
        p.error("编译验收不接受签名材料")
    with tempfile.TemporaryDirectory() as tmp:
        stage = pathlib.Path(tmp) / ext.name / "Contents"
        (stage / "MacOS").mkdir(parents=True)
        exe = stage / "MacOS/NOVAFilter"
        run("xcrun", "clang", "-mmacosx-version-min=13.0", "-fobjc-arc", "-fblocks", "-Os",
            "-Wall", "-Werror", "-Wno-deprecated-declarations", ROOT / "macos/filter/Provider.m",
            "-framework", "NetworkExtension", "-framework", "Foundation", "-framework", "Security", "-lbsm", "-o", exe)
        write(stage / "Info.plist", {
            "CFBundlePackageType": "SYSX", "CFBundleIdentifier": FILTER, "CFBundleExecutable": exe.name,
            "CFBundleName": "NOVA Filter", "CFBundleDisplayName": "NOVA Guard Network Filter",
            "CFBundleVersion": host_info["CFBundleVersion"],
            "CFBundleShortVersionString": host_info["CFBundleShortVersionString"],
            "LSMinimumSystemVersion": "13.0",
            "NSSystemExtensionUsageDescription": "在代理断开或出口不符合规则时阻止 Claude 和 Codex 联网。",
            "NetworkExtension": {"NEMachServiceName": GROUP + ".policy",
                "NEProviderClasses": {"com.apple.networkextension.filter-data": "NOVAFilterProvider"}}})
        if not args.compile_only:
            stamp = "--timestamp=none" if args.development else "--timestamp"
            def sign(target, bundle, ent):
                ent_path = pathlib.Path(tmp) / (bundle + ".plist")
                write(ent_path, ent)
                run("codesign", "--force", "--options", "runtime", stamp, "--sign", args.identity,
                    "--entitlements", ent_path, "--generate-entitlement-der", target)
            shutil.copyfile(profiles[1], stage / "embedded.provisionprofile")
            sign(stage.parent, FILTER, filter_ent)
        ext.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(stage.parent, ext)
        host_info["NSSystemExtensionUsageDescription"] = "在代理断开或出口不符合规则时阻止 Claude 和 Codex 联网。"
        write(contents / "Info.plist", host_info)
        if not args.compile_only:
            shutil.copyfile(profiles[0], contents / "embedded.provisionprofile")
            run("codesign", "--force", "--sign", args.identity, "--options", "runtime", stamp,
                contents / "Helpers/nova-guard-macos")
            sign(app, HOST, host_ent)
            for component in (app, ext):
                details = subprocess.run(["codesign", "-dv", "--verbose=4", component],
                                         check=True, capture_output=True, text=True).stderr.splitlines()
                if f"TeamIdentifier={team}" not in details:
                    raise ValueError("实际签名团队与描述文件不一致")
            run("codesign", "--verify", "--deep", "--strict", app)
        else:
            print("仅完成编译验收；此目录不可安装为系统过滤器。")


if __name__ == "__main__":
    main()

