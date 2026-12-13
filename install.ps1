# agent-model-router 一键安装（Windows PowerShell）
# 零上下文侵入模式：不安装任何 Skill，不向对话注入额外提示词；
# 自动扫描本机已安装的 15 款主流 AI 客户端（含 Codex CLI、Google Antigravity），按原生格式无损合并 MCP 配置（自动 .bak 备份）。
$ErrorActionPreference = 'Stop'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host "==> 检查 Node.js"
try {
  $v = (node -v)
  if ($LASTEXITCODE -ne 0) { throw "无法读取 Node 版本" }
  $major = [int](node -p "process.versions.node.split('.')[0]")
  if ($LASTEXITCODE -ne 0 -or $major -lt 18) { throw "版本过低或无法读取" }
  Write-Host "✓ Node $v"
} catch {
  Write-Host "✗ 需要 Node.js ≥ 18，请先安装" -ForegroundColor Red
  exit 1
}

Write-Host "==> 扫描并自动接入已安装的 AI 客户端 MCP（零 Skill 注入）"
node "$Dir\scripts\register-mcp.mjs" --auto --router-dir "$Dir"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host ""
Write-Host "完成 ✅ 常用命令："
Write-Host "  查看客户端状态  ：node router.mjs clients"
Write-Host "  Codex 零上下文硬锁：node router.mjs lock-client codex --model gpt-5.4 --effort high"
Write-Host "  启动本地强锁代理 ：node router.mjs lock-proxy --upstream https://api.openai.com --model gpt-5.4 --effort high --port 8787"
