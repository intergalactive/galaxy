import os
from pathlib import Path


def verify(root, rid, forms):
    if not root.is_dir():
        raise ValueError(f"{root}: missing publish staging directory")
    if rid.startswith("win-"):
        expected = set(forms)
        actual = {path.name for path in root.iterdir()}
        missing_binaries = [f"{form}/{binary}" for form in forms
                            for binary in (f"galaxy-runtime-{rid}-{form}.exe",
                                           f"galaxy-{rid}-{form}.exe",
                                           f"IdentityProbe-{rid}-{form}.exe")
                            if not (root / form / binary).is_file()]
        if missing_binaries:
            raise ValueError(f"{root}: missing executables: {', '.join(missing_binaries)}")
    else:
        expected = {f"galaxy-{rid}-{form}.tar.gz" for form in forms}
        actual = {path.name for path in root.glob("*.tar.gz") if path.is_file()}
    if actual != expected:
        raise ValueError(f"{root}: missing {sorted(expected - actual)}, unexpected {sorted(actual - expected)}")


if __name__ == "__main__":
    rid = os.environ["TARGET_RID"]
    forms = [form for form in ("aot", "r2r") if os.environ[f"RUN_PUBLISH_{form.upper()}"] == "true"]
    try:
        verify(Path("artifacts/bin") / rid, rid, forms)
    except ValueError as error:
        raise SystemExit(str(error)) from error
