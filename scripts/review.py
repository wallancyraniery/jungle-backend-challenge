"""Inspeciona a árvore candidata no Git e, opcionalmente, exporta fontes para revisão."""
import argparse
import hashlib
import io
from pathlib import Path
import re
import subprocess
import tarfile

ROOT = Path(__file__).resolve().parent.parent
DENIED_PARTS = {".git", ".aws", ".codex", ".agents", ".tools", "dist", "coverage", "node_modules"}
SIGNATURES = re.compile(
    r"AKIA[A-Z0-9]{16}|ASIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{24,}"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:postgres(?:ql)?|https?)://[^\s/]+:[^\s/@]+@"
    r"|(?:/" r"home/[^/\s]+/|/" r"Users/[^/\s]+/|[A-Z]:\\Users\\[^\\\s]+\\)"
)


def inspect():
    listing = subprocess.check_output(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"], cwd=ROOT)
    checked = {}
    for name in sorted(set(listing.decode().rstrip("\0").split("\0"))):
        path = ROOT / name
        if (DENIED_PARTS.intersection(Path(name).parts) or path.name.startswith(".env")
                or path.is_symlink() or not path.is_file() or ROOT not in path.resolve().parents):
            raise SystemExit(f"Candidato impróprio: {name}")
        data = path.read_bytes()
        content = data.decode("utf-8")
        if "\0" in content or SIGNATURES.search(content):
            raise SystemExit(f"Revisar assinatura ou conteúdo binário em {name}")
        if not content.endswith("\n") or any(line.rstrip() != line for line in content.splitlines()):
            raise SystemExit(f"Revisar whitespace em {name}")
        checked[name] = data
    return checked


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--export", action="store_true")
    args = parser.parse_args()
    files = inspect()
    for name in files:
        print(name)
    print(f"{len(files)} candidatos inspecionados.")
    if args.export:
        target = ROOT / ".tools" / "release-candidate-p7.tgz"
        target.parent.mkdir(exist_ok=True)
        with tarfile.open(target, "w:gz") as archive:
            for name, content in files.items():
                info = tarfile.TarInfo(name)
                info.size = len(content)
                archive.addfile(info, io.BytesIO(content))
        with tarfile.open(target) as archive:
            assert archive.getnames() == list(files)
            for member in archive:
                assert archive.extractfile(member).read() == files[member.name]
        print(f"{target.relative_to(ROOT)} sha256={hashlib.sha256(target.read_bytes()).hexdigest()}")
