"""Offline release drill. Never import a snapshot into a running workspace."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
from contextlib import contextmanager


def entries(root):
    # Path.rglob can suppress unreadable-directory errors.
    for entry in root.iterdir():
        yield entry
        if stat.S_ISDIR(entry.lstat().st_mode):
            yield from entries(entry)


def inventory(root):
    result = {}
    for entry in entries(root):
        meta = entry.lstat()
        name = entry.relative_to(root).as_posix()
        if stat.S_ISDIR(meta.st_mode):
            result[name] = "directory"
        elif stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1:
            digest = hashlib.sha256()
            with entry.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            result[name] = digest.hexdigest()
        else:
            raise ValueError("工作区含链接或特殊文件，已停止")
    if result.get("runtime.lock") in (None, "directory") or result.get("postgres") != "directory":
        raise ValueError("请选择完整的 assistant 数据目录")
    return result


@contextmanager
def destination(source, target):
    # The default macOS file system can resolve different case spellings to one directory.
    if source == target or any(source.samefile(parent) for parent in target.parents):
        raise ValueError("目标不能位于源目录内")
    target.mkdir(mode=0o700)
    try:
        yield
    except BaseException:
        shutil.rmtree(target)
        raise


def verify(snapshot):
    data = snapshot / "assistant"
    manifest = snapshot / "manifest.json"
    if data.is_symlink() or manifest.is_symlink() or not manifest.is_file():
        raise ValueError("备份结构无效")
    meta = json.loads(manifest.read_text(encoding="utf8"))
    if meta["schema"] != 1 or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", meta["version"]):
        raise ValueError("备份版本无效")
    if inventory(data) != meta["files"]:
        raise ValueError("备份文件校验失败")
    return meta


def backup(source, target, version):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("请记录原应用的三段版本号")
    lock = source / "runtime.lock"
    if not stat.S_ISREG(lock.lstat().st_mode):
        raise ValueError("无效的工作区锁")
    with lock.open("rb") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("请先退出 Aria 再备份") from None
        with destination(source, target):
            files = inventory(source)
            shutil.copytree(source, target / "assistant", symlinks=True)
            if inventory(source) != files:
                raise ValueError("备份期间工作区发生变化，请完全退出 Aria 后重试")
            meta = {"schema": 1, "version": version, "files": files}
            (target / "manifest.json").write_text(json.dumps(meta), encoding="utf8")
            return verify(target)


def restore(source, target):
    meta = verify(source)
    with destination(source, target):
        for child in (source / "assistant").iterdir():
            if stat.S_ISDIR(child.lstat().st_mode):
                shutil.copytree(child, target / child.name, symlinks=True)
            else:
                shutil.copy2(child, target / child.name, follow_symlinks=False)
        target.chmod(0o700)
        if inventory(target) != meta["files"]:
            raise ValueError("恢复结果校验失败")
    return meta


if __name__ == "__main__":
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="command", required=True)
    for action in ("backup", "verify", "restore"):
        sub = commands.add_parser(action)
        sub.add_argument("source", type=Path)
        if action != "verify":
            sub.add_argument("target", type=Path)
        if action == "backup":
            sub.add_argument("--version", required=True)
    args = cli.parse_args()
    try:
        source = args.source.resolve(strict=True)
        if args.command == "verify":
            result = verify(source)
        else:
            target = args.target.parent.resolve(strict=True) / args.target.name
            if args.command == "backup":
                result = backup(source, target, args.version)
            else:
                result = restore(source, target)
        print(f"校验通过 · Aria {result['version']} · {len(result['files'])} 项")
    except (OSError, ValueError, KeyError, TypeError) as error:
        cli.exit(1, f"操作已停止 · {error}\n")
