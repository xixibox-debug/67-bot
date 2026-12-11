#!/usr/bin/env python3
"""Assert every command description/name zh string in main.py is Traditional.

Standing user rule: Chinese text is ALWAYS Traditional, regardless of zh-TW
vs zh-CN interface. Covers:
  - app_commands.locale_str(...) kwargs (descriptions + param descriptions)
  - description_localizations / name_localizations dicts
  - the exact fixed /eco games slots/rps/dice strings
  - the /role localizations (commit 965e423) still intact
"""
import ast
import sys

SIMPLIFIED_ONLY = set(
    "万与丑专丢两严丧丰临举习乡书买乱争亚产亩亲亿仅从仑仓仪优会"
    "传伤伟伪体佣佥侥侦侧侨俭债倾偿储儿兑党兰兴兹养兽冈册军农冯"
    "冲决况净凉减凑几凤凭凯击凿划刘则刚创删别制刹剂剑剧剥"
    "机额钱乐龙龟贝门问间闻阅读写译证试话语误认设访论计讲许议"
    "负质费资运选递录头让说这为发关开时实对应还过进远连达动赢"
    "输掷赔条请内余须户务数"
)

SRC = "main.py"
tree = ast.parse(open(SRC, encoding="utf-8").read())
failures = []
checked = []


def check_string(s, where):
    if not isinstance(s, str):
        return
    bad = sorted({c for c in s if c in SIMPLIFIED_ONLY})
    if bad:
        failures.append(f"{where}: {s!r} contains Simplified-only {''.join(bad)}")
    checked.append((where, s))


def keywords_of(node):
    """Yield (key, value-node) for **{...} dict kwargs and plain kwargs."""
    for kw in node.keywords:
        if kw.arg is None and isinstance(kw.value, ast.Dict):
            for k, v in zip(kw.value.keys, kw.value.values):
                if isinstance(k, ast.Constant):
                    yield k.value, v
        elif kw.arg:
            yield kw.arg, kw.value


def check_localizations_dict(d, where):
    for k, v in zip(d.keys, d.values):
        if isinstance(k, ast.Constant) and k.value in ("zh-TW", "zh-CN"):
            if isinstance(v, ast.Constant):
                check_string(v.value, f"{where}[{k.value}] line {d.lineno}")


for node in ast.walk(tree):
    if isinstance(node, ast.Call):
        func = node.func
        name = ""
        if isinstance(func, ast.Attribute):
            name = func.attr
        elif isinstance(func, ast.Name):
            name = func.id
        if name == "locale_str":
            for key, val in keywords_of(node):
                if key in ("zh-TW", "zh-CN") and isinstance(val, ast.Constant):
                    check_string(val.value, f"locale_str[{key}] line {node.lineno}")
        # description_localizations={...} / name_localizations={...} kwargs
        for kw in node.keywords:
            if kw.arg in ("description_localizations", "name_localizations"):
                if isinstance(kw.value, ast.Dict):
                    check_localizations_dict(kw.value, kw.arg)
    if isinstance(node, ast.Assign):
        # ctx_user_avatar.name_localizations = {...} etc.
        for tgt in node.targets:
            if isinstance(tgt, ast.Attribute) and tgt.attr in (
                "description_localizations",
                "name_localizations",
            ):
                if isinstance(node.value, ast.Dict):
                    check_localizations_dict(node.value, tgt.attr)

# Exact fixed strings (Traditional forms).
src = open(SRC, encoding="utf-8").read()
for want in (
    '"zh-CN": "玩老虎機"',
    '"zh-CN": "下注金額"',
    '"zh-CN": "玩剪刀石頭布"',
    '"zh-CN": "跟機器人擲骰子比大小"',
):
    assert want in src, f"missing expected Traditional string: {want}"
    print(f"ok: {want}")
assert src.count('"zh-CN": "下注金額"') == 3, "expected 3 下注金額 param descriptions"

# /role localizations (commit 965e423) intact.
for want in (
    '"zh-TW": "身份組管理指令", "zh-CN": "身份組管理指令"',
    '"zh-CN": "給予身份組至某人"',
    '"zh-CN": "移除某人的某個身份組"',
):
    assert want in src, f"/role localization changed/missing: {want}"
    print(f"ok: {want}")

# No remaining Simplified in the fixed descriptions.
for bad in ('"zh-CN": "玩老虎机"', '"zh-CN": "下注金额"',
            '"zh-CN": "玩剪刀石头布"', '"zh-CN": "跟机器人掷骰子比大小"'):
    assert bad not in src, f"Simplified string still present: {bad}"

# --- Message content: every "zh-CN" dict entry must be Traditional too ---
# (eco i18n table ECO_TEXT etc.). The rule covers message content, not just
# command descriptions. zh-CN must mirror its zh-TW sibling exactly, so both
# locales render identical Traditional text (naive s2t conversion would get
# 伺服器 -> 服務器 and 為 -> 爲 wrong).
message_checked = 0
message_failures = []
for node in ast.walk(tree):
    if not isinstance(node, ast.Dict):
        continue
    mapping = {}
    for k, v in zip(node.keys, node.values):
        if isinstance(k, ast.Constant) and isinstance(v, ast.Constant) and isinstance(v.value, str):
            mapping[k.value] = v
    if "zh-CN" not in mapping:
        continue
    message_checked += 1
    cn = mapping["zh-CN"]
    bad = sorted({c for c in cn.value if c in SIMPLIFIED_ONLY})
    if bad:
        message_failures.append(
            f"zh-CN line {cn.lineno}: {cn.value!r} contains Simplified-only {''.join(bad)}"
        )
    tw = mapping.get("zh-TW")
    if tw is not None and cn.value != tw.value:
        message_failures.append(
            f"zh-CN line {cn.lineno}: {cn.value!r} != zh-TW sibling {tw.value!r}"
        )

print(f"checked {message_checked} zh-CN message-content dict entries")
if message_failures:
    print(f"MESSAGE FAILURES ({len(message_failures)}):")
    for f in message_failures:
        print(" -", f)
    sys.exit(1)

# The 17 eco message strings fixed in this change must be Traditional now.
for bad in (
    '"zh-CN": "❌ 这个指令只能在服务器内使用。"',
    '"zh-CN": "❌ 下注金额必须是正数！"',
    '"zh-CN": "❌ 最低下注为 ',
    '"zh-CN": "❌ 余额不足！',
    '"zh-CN": "🎉 你赢了 ',
    '"zh-CN": "💸 你输了 ',
    '"zh-CN": "老虎机"',
    '"zh-CN": "剪刀石头布"',
    '"zh-CN": "❌ 这局已经结束了。"',
):
    assert bad not in src, f"Simplified message string still present: {bad}"
print("ok: no Simplified eco message strings remain")

print(f"checked {len(checked)} zh description/name strings")
if failures:
    print(f"FAILURES ({len(failures)}):")
    for f in failures:
        print(" -", f)
    sys.exit(1)
print("ALL PASS: every zh command description/name string is Traditional")
print("ALL PASS: every zh-CN message-content string is Traditional (mirrors zh-TW)")
