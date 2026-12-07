#!/usr/bin/env python3
"""探测本地网关当前哪些模型可用（免费池额度会滚动耗尽）。

用法:
  OPENAI_BASE_URL=http://host:port/v1 OPENAI_API_KEY=... \
    python3 scripts/probe_zen_models.py

也可以在网关所在机器上跑，用 --from-container 让它从容器里读 key：
  python3 scripts/probe_zen_models.py --from-container <容器名> [--ssh <主机>]

只打印模型名与状态码，不打印密钥。
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile


def key_from_container(container: str, ssh_host: str | None) -> str:
    cmd = f"docker exec {container} sh -c 'printf %s \"$API_KEY\"'"
    argv = ["ssh", "-o", "ConnectTimeout=10", ssh_host, cmd] if ssh_host else ["sh", "-c", cmd]
    return subprocess.run(argv, capture_output=True, text=True).stdout.strip()


def list_models(base: str, key: str) -> list[str]:
    r = subprocess.run(
        ["curl", "-s", "--noproxy", "*", "-m", "20",
         "-H", f"Authorization: Bearer {key}", f"{base}/models"],
        capture_output=True, text=True)
    try:
        return [m["id"] for m in json.loads(r.stdout).get("data", [])]
    except Exception:
        return []


def probe(base: str, key: str, model: str) -> tuple[str, str]:
    fd, out = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    try:
        r = subprocess.run(
            ["curl", "-s", "--noproxy", "*", "-m", "30", "-o", out, "-w", "%{http_code}",
             "-H", f"Authorization: Bearer {key}", "-H", "Content-Type: application/json",
             "-d", json.dumps({"model": model,
                               "messages": [{"role": "user", "content": "hi"}],
                               "max_tokens": 8}),
             f"{base}/chat/completions"],
            capture_output=True, text=True)
        code = r.stdout.strip()
        try:
            err = (json.load(open(out)).get("error") or {}).get("message", "")
        except Exception:
            err = ""
        return code, err
    finally:
        os.unlink(out)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--from-container", help="从该容器读 API_KEY（本机 docker）")
    ap.add_argument("--ssh", help="配合 --from-container：在哪台主机上执行 docker exec")
    ap.add_argument("--skip-prefix", default="openrouter/",
                    help="跳过以该前缀开头的模型（默认 openrouter/，探测很慢）")
    args = ap.parse_args()

    base = (os.environ.get("OPENAI_BASE_URL") or "").rstrip("/")
    if not base:
        print("缺少 OPENAI_BASE_URL（例如 http://host:port/v1）", file=sys.stderr)
        return 2

    key = os.environ.get("OPENAI_API_KEY") or ""
    if not key and args.from_container:
        key = key_from_container(args.from_container, args.ssh)
    if not key:
        print("缺少 OPENAI_API_KEY，或用 --from-container 指定容器", file=sys.stderr)
        return 2

    models = list_models(base, key)
    if not models:
        print("拿不到模型列表（检查 base 与 key）", file=sys.stderr)
        return 1

    targets = [m for m in models if not m.startswith(args.skip_prefix)]
    print(f"网关共 {len(models)} 个模型，探测其中 {len(targets)} 个\n")

    ok: list[str] = []
    for m in targets:
        code, err = probe(base, key, m)
        if code == "200":
            ok.append(m)
            print(f"  ✓ {m}")
        else:
            print(f"  ✗ [{code}] {m}  {err[:46]}")

    print(f"\n可用 {len(ok)} / {len(targets)}")
    if ok:
        print(f"\n推荐: {ok[0]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
