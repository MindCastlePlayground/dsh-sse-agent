"""Build a portable skill from the exact plugin files selected by npm pack."""
import json
import tarfile
from pathlib import Path, PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parents[1]
manifest = json.loads((root / "package.json").read_text(encoding="utf-8"))
package = root / f"{manifest['name']}-{manifest['version']}.tgz"
name = "dsh-sse-connect"
destination = root / f"{name}.zip"
files = {}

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

for required in ["SKILL.md", "agents/openai.yaml", "scripts/check.mjs",
                 "scripts/runtime/checks/agent.mjs", "scripts/runtime/docs/checks.md"]:
    if required not in files:
        raise ValueError(f"Missing {required} in {package.name}")
with ZipFile(destination, "w", compression=ZIP_DEFLATED) as archive:
    for target, data in sorted(files.items()):
        entry = ZipInfo(f"{name}/{target}")
        entry.compress_type = ZIP_DEFLATED
        entry.external_attr = (0o100755 if data.startswith(b"#!") else 0o100644) << 16
        archive.writestr(entry, data)
print(f"{destination.name} ({len(files)} files)")
