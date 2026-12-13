#!/usr/bin/env bash
# agent-model-router 一键安装（Linux / macOS / Windows Git Bash）
# 零上下文侵入模式：不安装任何 Skill，不向对话注入额外提示词；
# 自动扫描本机已安装的 15 款主流 AI 客户端（含 Codex CLI、Google Antigravity），按原生格式无损合并 MCP 配置（自动 .bak 备份）。
set -e
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> 检查 Node.js"
command -v node >/dev/null 2>&1 || { echo "✗ 需要 Node.js ≥ 18，请先安装"; exit 1; }
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
[ "$NODE_MAJOR" -ge 18 ] || { echo "✗ Node 版本过低（需要 ≥ 18，当前 $(node -v)）"; exit 1; }
echo "✓ Node $(node -v)"

echo "==> 扫描并自动接入已安装的 AI 客户端 MCP（零 Skill 注入）"
node "$DIR/scripts/register-mcp.mjs" --auto --router-dir "$DIR"

echo
echo "完成 ✅ 常用命令："
echo "  查看客户端状态  ：node router.mjs clients"
echo "  Codex 零上下文硬锁：node router.mjs lock-client codex --model gpt-5.4 --effort high"
echo "  启动本地强锁代理 ：node router.mjs lock-proxy --upstream https://api.openai.com --model gpt-5.4 --effort high --port 8787"
