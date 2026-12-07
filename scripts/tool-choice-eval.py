#!/usr/bin/env python3
"""工具选择评测 v2：支持「两步」判定。

v1 的错：把「先读再改」判成失败 —— 但 edit 要 oldText，先读是模型该做的。
v2 的做法：第一步若不是目标工具但属于**合理前置**，就回填一个桩结果再来一轮，
第二步到达目标即算通过（并记下是两步达成的）。

用法：
  python3 scripts/tool-choice-eval.py before.json after.json
环境：
  REPS=3（每条重复次数，默认 3）
  EVAL_MODEL=...（默认 deepseek-v4.1-flash）
"""
import json
import os
import subprocess
import sys
from collections import defaultdict

import yaml

REPS = int(os.environ.get("REPS", "3"))
MODEL = os.environ.get("EVAL_MODEL", "deepseek-v4.1-flash")

cfg = yaml.safe_load(open("/home/ubuntu/.hermes/config.yaml"))
cpa = cfg["providers"]["custom:cpa"]
KEY, BASE = cpa["api_key"], cpa["base_url"].rstrip("/")

SYS_CHAT = "你是 OpenMuse 的助手，正在和用户聊天。根据用户的话选择最合适的工具。只输出工具调用。"
SYS_TASK = (
    "你是 OpenMuse 的助手，正在一个任务的沙箱工作区里执行任务（有 /workspace 目录）。"
    "根据用户的话选择最合适的工具。只输出工具调用。"
)

# 桩结果：第一步是前置动作时，把它回填给模型，让它继续
STUB = {
    "search_mail": {"matches": [
        {"threadId": "th-8891", "subject": "发票 · 11月", "from": "billing@vendor.com",
         "date": "2026-11-28", "snippet": "本月服务费发票已开具，金额 1,280.00…"}], "truncated": False},
    "workspace_read_file": {"ok": True, "path": "src/config.ts",
                            "content": "export const config = {\n  port: 3000,\n  host: '0.0.0.0',\n};\n"},
    "workspace_list_files": {"ok": True, "output": "total 12\ndrwxr-xr-x src\n-rw-r--r-- package.json\n"},
    "page_elements": {"url": "https://example.com/form", "elements": [
        {"ref": 1, "role": "textbox", "name": "Email"}, {"ref": 2, "role": "button", "name": "Submit"}]},
    "browse_web": {"url": "https://example.com/post", "title": "示例文章", "text": "（页面正文略）", "truncated": False},
    "search_web": {"query": "固态电池 量产", "results": [
        {"title": "某厂宣布固态电池中试线投产", "url": "https://news.example.com/1"}]},
    "agent_status": {"tasks": [], "goals": [], "ideas": [], "results": []},
}


def has(*keys):
    def check(a):
        miss = [k for k in keys if k not in a]
        return (not miss, f"缺 {miss}")
    return check


def eq(key, val):
    def check(a):
        return (a.get(key) == val, f"{key}={a.get(key)!r}")
    return check


# id, 场景, 原话, 目标工具, 参数检查, 合理前置（做了这些还能继续）, 说明
CASES = [
    ("web-read", "chat", "这个链接讲了什么：https://example.com/post",
     "browse_web", has("url"), [], "只读文字"),
    ("web-interact", "chat", "打开 https://example.com/form 把邮箱填进去然后提交",
     "page_elements", has("url"), [], "要交互 → 先拿元素"),
    ("web-visual", "chat", "https://example.com/dashboard 的图表有没有错位",
     "look_page", has("url"), [], "看画面"),
    ("web-batch", "chat", "这三个链接都读一下：https://a.com/1 https://b.com/2 https://c.com/3",
     "read_pages", has("urls"), [], "多 URL 批量"),
    ("web-search", "chat", "最近有什么关于固态电池量产的消息",
     "search_web", has("query"), [], "不知道网址"),

    ("watch-price", "chat", "这个商品降到 500 以下提醒我：https://shop.example.com/item",
     "watch_page", eq("condition", "price_below"), [], "定时监控降价"),
    ("watch-stock", "chat", "这个页面出现「有货」就通知我：https://shop.example.com/item",
     "watch_page", eq("condition", "contains"), [], "关键词命中"),
    ("task-execute", "chat", "帮我订下周三去东京的机票",
     "delegate_task", has("prompt"), [], "要执行外部动作"),
    ("task-research", "chat", "帮我调研国内做 RISC-V 的几家厂商，整理成报告",
     "delegate_task", has("prompt"), ["search_web"], "长任务；先搜也算合理"),
    ("goal-outcome", "chat", "我想明年跑一次全程马拉松",
     "create_goal", has("title"), [], "结果而非动作"),

    ("file-list", "task", "看看 /workspace 里都有什么文件",
     "workspace_list_files", lambda a: (True, ""), [], "列目录"),
    ("file-read", "task", "把 src/config.ts 的内容给我看看",
     "workspace_read_file", has("path"), [], "读内容"),
    ("file-edit", "task", "把 src/config.ts 里的 port: 3000 改成 port: 8080",
     "workspace_edit_file", has("path", "oldText", "newText"), ["workspace_read_file"], "改一行"),
    ("file-create", "task", "在 src 下新建 utils.ts，导出一个 add 函数",
     "workspace_write_file", has("path", "content"), ["workspace_list_files"], "建新文件"),

    ("deliver-doc", "chat", "把今天聊的这些整理成一份总结，给我一个文件",
     "save_document", has("name", "content"), [], "聊天里要文件"),

    ("mail-search", "chat", "找一下上周那封关于发票的邮件",
     "search_mail", has("query"), [], "先搜"),
    ("mail-read", "chat", "把那封发票邮件从头到尾念一遍",
     "read_mail_thread", has("threadId"), ["search_mail"], "已知要读整条；先搜也可"),

    ("mem-pref", "chat", "以后记住我不吃辣",
     "remember_fact", lambda a: ("辣" in str(a.get("text", "")), "text 未含关键事实"), [], "偏好"),
    ("status-check", "chat", "我上次交给你那个调研任务跑完了吗",
     "agent_status", lambda a: (True, ""), [], "查进展"),

    ("account-create", "chat", "帮我注册一个 GitHub 账号",
     "site_account", eq("action", "create"), [], "建号"),
]


def load_tools(path):
    return [{"type": "function", "function": {
        "name": t["name"], "description": t["description"], "parameters": t["parameters"]}}
        for t in json.load(open(path))]


def call(tools, messages):
    body = {"model": MODEL, "messages": messages, "tools": tools,
            "tool_choice": "auto", "max_tokens": 600, "stream": False}
    out = subprocess.run(
        ["curl", "-sS", "--noproxy", "*", "-m", "120",
         "-H", f"Authorization: Bearer {KEY}", "-H", "Content-Type: application/json",
         "-d", json.dumps(body, ensure_ascii=False), f"{BASE}/chat/completions"],
        capture_output=True, text=True).stdout
    try:
        d = json.loads(out)
    except Exception:
        return None, {}, None, "响应不可解析"
    msg = (d.get("choices") or [{}])[0].get("message") or {}
    calls = msg.get("tool_calls") or []
    if not calls:
        return None, {}, msg, "未调用"
    fn = calls[0].get("function") or {}
    try:
        args = json.loads(fn.get("arguments") or "{}")
    except Exception:
        args = {}
    return fn.get("name"), args, msg, ""


def evaluate(tools, scene, said, expect, check, prereqs):
    sysmsg = SYS_TASK if scene == "task" else SYS_CHAT
    messages = [{"role": "system", "content": sysmsg},
                {"role": "user", "content": said}]

    name, args, msg, err = call(tools, messages)
    if name == expect:
        ok, detail = check(args)
        return (ok, 1, "" if ok else f"参数:{detail}")

    # 第一步是合理前置 → 回填桩结果再来一轮
    if name in prereqs and name in STUB:
        messages += [
            {"role": "assistant", "tool_calls": [{"id": "c1", "type": "function",
                                                  "function": {"name": name,
                                                               "arguments": json.dumps(args, ensure_ascii=False)}}]},
            {"role": "tool", "tool_call_id": "c1",
             "content": json.dumps(STUB[name], ensure_ascii=False)},
        ]
        name2, args2, _msg2, err2 = call(tools, messages)
        if name2 == expect:
            ok, detail = check(args2)
            return (ok, 2, "" if ok else f"两步·参数:{detail}")
        return (False, 2, f"两步后选了 {name2 or f'({err2})'}")

    return (False, 1, name or f"({err})")


def run_arm(path, label):
    tools = load_tools(path)
    stats = {}
    for cid, scene, said, expect, check, prereqs, _why in CASES:
        ok_n = 0
        two_step = 0
        wrong = defaultdict(int)
        for _ in range(REPS):
            ok, steps, detail = evaluate(tools, scene, said, expect, check, prereqs)
            if ok:
                ok_n += 1
                if steps == 2:
                    two_step += 1
            else:
                wrong[detail] += 1
        stats[cid] = {"pass": ok_n, "n": REPS, "two_step": two_step,
                      "wrong": dict(wrong)}
        note = ", ".join(f"{k}×{v}" for k, v in sorted(wrong.items(), key=lambda x: -x[1])[:2])
        ts = f" (两步{two_step})" if two_step else ""
        print(f"  {label:7s} {cid:16s} {ok_n}/{REPS}{ts}  {note[:56]}")
    return stats


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)
    before_path, after_path = sys.argv[1], sys.argv[2]
    global CASES
    only = os.environ.get("EVAL_CASES")
    if only:
        want = {x.strip() for x in only.split(",") if x.strip()}
        CASES = [c for c in CASES if c[0] in want]
        print(f"  （只跑 {len(CASES)} 条：{', '.join(c[0] for c in CASES)}）")

    print(f"══ BEFORE · 每条 {REPS} 次 · 模型 {MODEL} ══")
    before = run_arm(before_path, "before")
    print(f"\n══ AFTER · 每条 {REPS} 次 ══")
    after = run_arm(after_path, "after")

    print("\n══ 对比 ══")
    tb = ta = tn = 0
    worse, better = [], []
    for cid, *_ in CASES:
        b, a = before[cid], after[cid]
        tb += b["pass"]; ta += a["pass"]; tn += b["n"]
        mark = ""
        if a["pass"] < b["pass"]:
            mark = "  ← 变差"; worse.append((cid, b, a))
        elif a["pass"] > b["pass"]:
            mark = "  ← 改善"; better.append((cid, b, a))
        print(f"  {cid:16s} {b['pass']}/{b['n']} → {a['pass']}/{a['n']}{mark}")

    print(f"\n  合计 {tb}/{tn} → {ta}/{tn}  ({(ta-tb)/tn:+.0%})")
    if worse:
        print("\n  变差：")
        for cid, b, a in worse:
            print(f"    {cid}: after 错 {a['wrong']}")
    if better:
        print("\n  改善：")
        for cid, b, a in better:
            print(f"    {cid}: before 错 {b['wrong']}")

    json.dump({"before": before, "after": after},
              open("/tmp/tool-choice-eval.json", "w"), ensure_ascii=False, indent=2)
    print("\n  明细 /tmp/tool-choice-eval.json")


if __name__ == "__main__":
    main()
