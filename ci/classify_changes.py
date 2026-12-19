import os
import re
import subprocess


def lightweight(path):
    if path in {
        "ci/runners.md",
        ".github/pull_request_template.md",
        "test/Fixtures/Architecture/missing-r3.md",
    }:
        return False
    if re.fullmatch(r"license[^/]*\.md", path, re.IGNORECASE):
        return False
    return (
        path.startswith(("spikes/", "docs/")) or path.endswith(".md")
        or re.fullmatch(r"\.github/workflows/spike-s[0-9]+[^/]*\.yml", path)
    )


def publish(path):
    return (path.startswith(("ci/", "src/", "tools/IdentityProbe/",
                             "test/Fixtures/ConnectionTokenProbe/"))
            or path in {"Directory.Packages.props", "version.props", "global.json",
                        "Galaxy.slnx", ".github/workflows/ci.yml"}
            or re.fullmatch(r"Directory\.Build\.[^/]*", path))


def classify(paths):
    return not all(map(lightweight, paths)), any(map(publish, paths))


def main():
    base, head = os.environ["BASE_SHA"], os.environ["HEAD_SHA"]
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (base, head)):
        raise ValueError("Missing or invalid PR commit; running full CI")
    # Count both sides of renames. NUL framing preserves even newlines in paths.
    diff = subprocess.check_output([
        "git", "diff", "--name-only", "-z", "--no-renames", f"{base}...{head}", "--"
    ])
    if not diff.endswith(b"\0"):
        raise ValueError("Empty or incomplete diff; running full CI")
    paths = [os.fsdecode(p) for p in diff[:-1].split(b"\0")]
    run_product_matrix, run_publish = classify(paths)

    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print("run_product_matrix=" + str(run_product_matrix).lower(), file=output)
        print("run_publish=" + str(run_publish).lower(), file=output)


if __name__ == "__main__":
    main()
