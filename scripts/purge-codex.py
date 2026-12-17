#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dsh-chatgpt-sub - uninstall cleanup (called by uninstall.sh)

Safely removes only the targets and keeps every other byte intact:
  1) the llm-pi-ai.providers.openai-codex section in ~/.dsh/settings.yaml
     (empty parent sections are cascaded away)
  2) the OPENAI_CODEX_API_KEY line in ~/.dsh/.credentials.yaml

Usage: python3 scripts/purge-codex.py [--settings PATH] [--credentials PATH]

Behaviour:
  - idempotent skip when a target is absent (exit 0): no write, no backup
  - a .bak-<timestamp> backup of settings.yaml is created before its first
    real modification (rollback is possible)
  - credentials.yaml is rewritten atomically with only the target line
    removed and no extra backup (a secret must not gain more copies)
  - the original file mode is preserved (settings.yaml and
    .credentials.yaml are both 0600)
  - ~/.codex/auth.json (the codex CLI's own sign-in) is never read or changed
"""

import argparse
import os
import shutil
import sys
import time


def indent_of(line):
    s = line.rstrip("\n")
    return len(s) - len(s.lstrip(" "))


def key_of(line):
    """Return the map key at the start of a line (quotes stripped); None for a non-key line."""
    s = line.lstrip()
    if not s or s.startswith("#") or ":" not in s:
        return None
    return s.split(":", 1)[0].strip().strip("\"'") or None


def is_blank_or_comment(line):
    s = line.strip()
    return s == "" or s.startswith("#")


def has_inline_value(line):
    s = line.lstrip()
    return ":" in s and s.split(":", 1)[1].strip() != ""


def content_level(lines):
    """Indent of the first content line; None when every line is blank or a comment."""
    for line in lines:
        if not is_blank_or_comment(line):
            return indent_of(line)
    return None


def block_end(lines, start):
    """Return the block [start, end): the start line plus every following deeper-indented or blank line."""
    level = indent_of(lines[start])
    j = start + 1
    n = len(lines)
    while j < n and (is_blank_or_comment(lines[j]) or indent_of(lines[j]) > level):
        j += 1
    return j


def remove_path(lines, names, level=None):
    """Remove the block at `names` in the current map; return (new lines, removed).

    Key names are matched only at the level whose indentation equals `level`
    (a nested key with the same name is not removed by mistake). After the
    removal, a parent block without an inline value and without content lines
    is cascaded away together with its header line.
    """
    if not names:
        return lines, False
    if level is None:
        level = content_level(lines)
    if level is None:
        return lines, False
    target = names[0]
    out = []
    removed = False
    i, n = 0, len(lines)
    while i < n:
        line = lines[i]
        if is_blank_or_comment(line):
            out.append(line)
            i += 1
            continue
        if indent_of(line) != level or key_of(line) != target:
            out.append(line)
            i += 1
            continue
        end = block_end(lines, i)
        if len(names) == 1:
            # Leaf: remove the whole block (including the inline-value case)
            removed = True
            i = end
            continue
        body = lines[i + 1 : end]
        new_body, sub_removed = remove_path(body, names[1:])
        if sub_removed:
            removed = True
            if content_level(new_body) is None and not has_inline_value(line):
                i = end  # parent block is now empty → cascade-delete the header line
                continue
            out.append(line)
            out.extend(new_body)
        else:
            out.append(line)
            out.extend(body)
        i = end
    return out, removed


def read_lines(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read().splitlines(True)


def write_lines_atomic(path, lines):
    """Rewrite the file atomically while preserving its original mode (0600)."""
    mode = os.stat(path).st_mode & 0o777
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.writelines(lines)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def purge_settings(path):
    """Remove the llm-pi-ai.providers.openai-codex section; return (changed, message)."""
    if not os.path.isfile(path):
        return False, "settings.yaml 不存在（%s），跳过" % path
    new_lines, removed = remove_path(read_lines(path), ["llm-pi-ai", "providers", "openai-codex"])
    if not removed:
        return False, "settings.yaml 未包含 llm-pi-ai.providers.openai-codex，无需清理"
    bak = path + ".bak-" + time.strftime("%Y%m%d%H%M%S")
    shutil.copy2(path, bak)
    write_lines_atomic(path, new_lines)
    return True, "settings.yaml 已移除 openai-codex 段（修改前备份：%s）" % bak


def purge_credentials(path):
    """Remove the OPENAI_CODEX_API_KEY line; return (changed, message)."""
    if not os.path.isfile(path):
        return False, ".credentials.yaml 不存在（%s），跳过" % path
    lines = read_lines(path)
    out = [line for line in lines if key_of(line) != "OPENAI_CODEX_API_KEY"]
    removed = len(lines) - len(out)
    if removed == 0:
        return False, ".credentials.yaml 未包含 OPENAI_CODEX_API_KEY，无需清理"
    write_lines_atomic(path, out)
    return True, ".credentials.yaml 已移除 %d 行 OPENAI_CODEX_API_KEY 凭据" % removed


def main():
    ap = argparse.ArgumentParser(description="dsh-chatgpt-sub 卸载清理：移除 openai-codex 配置与凭据")
    ap.add_argument("--settings", default=os.path.expanduser("~/.dsh/settings.yaml"),
                    help="settings.yaml 路径（默认 ~/.dsh/settings.yaml）")
    ap.add_argument("--credentials", default=os.path.expanduser("~/.dsh/.credentials.yaml"),
                    help=".credentials.yaml 路径（默认 ~/.dsh/.credentials.yaml）")
    args = ap.parse_args()
    for changed, msg in (purge_settings(args.settings), purge_credentials(args.credentials)):
        print(("✔ " if changed else "· ") + msg)
    print("提示：运行中的 DeepSeek Harness 把配置/凭据保存在内存里，改动需重启 DSH 后生效；"
          "~/.codex/auth.json（codex CLI 自己的登录态）未做任何改动。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
