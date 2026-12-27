"""Build a ready-to-use kit. Only publishers need Python, npm or the Node distribution."""
import argparse
import hashlib
import json
import tarfile
from pathlib import Path, PurePosixPath
from urllib.request import urlopen
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

parser = argparse.ArgumentParser()
parser.add_argument("--windows-x64", action="store_true", help="Also build the offline Windows x64 kit")
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
manifest = json.loads((root / "package.json").read_text(encoding="utf-8"))
package = root / f"{manifest['name']}-{manifest['version']}.tgz"
name = "dsh-sse-connect"
files = {package.name: package.read_bytes()}
files["scripts/plugin.sha256"] = (hashlib.sha256(files[package.name]).hexdigest() + "\n").encode()

with tarfile.open(package, "r:gz") as tar:
    for item in tar:
        if not item.isfile():
            continue
        path = PurePosixPath(item.name).relative_to("package")
        if ".." in path.parts or "\\" in item.name:
            raise ValueError("Invalid package path")
        data = tar.extractfile(item).read()
        if path.parts[:2] == ("skills", name):
            target = path.relative_to(PurePosixPath("skills", name)).as_posix()
            if target == "SKILL.md":
                data = data.replace(b"](../../", b"](scripts/runtime/")
            if target == "scripts/check.mjs":
                data = data.replace(b"../../../checks/", b"./runtime/checks/")
        else:
            target = "scripts/runtime/" + path.as_posix()
            if path.as_posix() == "package.json":
                # The skill is the enclosing directory in this distribution.
                runtime = json.loads(data)
                runtime["files"].remove("skills")
                data = (json.dumps(runtime, ensure_ascii=False, indent=2) + "\n").encode()
            if path.as_posix() == "README.md":
                data = data.replace(b"(skills/dsh-sse-connect/SKILL.md)", b"(../../SKILL.md)")
        files[target] = data

for required in ["SKILL.md", "agents/openai.yaml", "Start.cmd", "Start.command", "scripts/start.mjs", "scripts/check.mjs",
                 "scripts/runtime/checks/agent.mjs", "scripts/runtime/checks/connect.mjs",
                 "scripts/runtime/checks/profile.cjs", "scripts/runtime/docs/checks.md"]:
    if required not in files:
        raise ValueError(f"Missing {required} in {package.name}")

def write_kit(destination, contents):
    with ZipFile(destination, "w", compression=ZIP_DEFLATED) as archive:
        for target, data in sorted(contents.items()):
            entry = ZipInfo(f"{name}/{target}")
            entry.create_system = 3  # Preserve the Unix executable bit when shipping from Windows.
            entry.compress_type = ZIP_DEFLATED
            entry.external_attr = (0o100755 if data.startswith(b"#!") or target.endswith(".exe") else 0o100644) << 16
            if target == "Start.cmd":
                data = data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
            if target == "Start.command":
                data = data.replace(b"\r\n", b"\n")
            archive.writestr(entry, data)
    print(f"{destination.name} ({len(contents)} files) SHA-256 {hashlib.sha256(destination.read_bytes()).hexdigest()}", flush=True)


def windows_runtime():
    # https://nodejs.org/dist/v24.24.0/SHASUMS256.txt
    release = "node-v24.24.0-win-x64"
    expected = "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc"
    source = root / ".local" / "node-release" / f"{release}.zip"
    if not source.exists():
        print(f"Downloading {release} from nodejs.org", flush=True)
        with urlopen(f"https://nodejs.org/dist/v24.24.0/{release}.zip", timeout=120) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != expected:
            raise ValueError("Downloaded Node.js archive does not match the pinned release")
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_bytes(data)
    if hashlib.sha256(source.read_bytes()).hexdigest() != expected:
        raise ValueError(f"Invalid cached Node.js distribution: {source}")
    with ZipFile(source) as dist:
        return {f"scripts/node-win-x64/{file}": dist.read(f"{release}/{file}") for file in ("node.exe", "LICENSE")}


write_kit(root / f"{name}.zip", files)
if args.windows_x64:
    write_kit(root / f"{name}-win-x64.zip", {**files, **windows_runtime()})
