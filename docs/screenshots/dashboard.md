# 仪表板截图说明

> 本目录为「README 输出样例」提供截图入口。当前轮次未启用浏览器截图（`mcp__playwright__*` 禁用；本工具链按 curl + 静态产物验证），改用 **ASCII mock** 等价呈现真实页面渲染结果。

## 路径

- 前端入口（开发模式）：`http://127.0.0.1:5173/dashboard`
- 前端入口（构建产物）：`lab-device-sync/frontend/dist/index.html`（SPA 路由，访问 `/dashboard` 由前端 router 接管）
- 后端 API：`GET http://127.0.0.1:8000/api/v1/dashboard/coverage`

## 真实布局（脱敏 ASCII mock）

```
┌──────────────────────────────────────────────────────────────────────┐
│ 检验仪器数据同步系统                                          v0.1   │
│ 仪表板 / 通道管理 / run 流水 / 事件订阅                                │
├──────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  仪器同步看板                              [查看全部通道 →]           │
│  ─────────────────────────────────────────────────────────────────    │
│  最近 24h 同步 8 / 共 13 条通道   ● 同步正常                          │
│                                                                      │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐                │
│  │ 在用通道      │  │ 异常通道      │  │ 已断开        │               │
│  │              │  │              │  │              │                │
│  │      3       │  │      1       │  │      1       │                │
│  │              │  │  ⚠ 去查看 → │  │              │                │
│  └──────────────┘  └──────────────┘  └──────────────┘                │
│                                                                      │
│  按厂商分布                                                          │
│  ─────────────────────────────────────────────────────────────────    │
│  厂商                通道数   占比                                    │
│  罗氏 (Roche)        1        ████████████████ 38%                    │
│  雅培 (Abbott)       1        ████████████ 31%                        │
│  西门子 (Siemens)    1        █████████ 23%                            │
│  贝克曼 (Beckman)    1        ████ 8%  ⚠ 1 error                      │
│                                                                      │
│  近期动作（最近一次同步）                                             │
│  ─────────────────────────────────────────────────────────────────    │
│  2026-08-28 05:14  雅培 i2000SR  #run-148  success  12 items           │
│  2026-08-28 05:13  罗氏 cobas c701  #run-147  success  30 items        │
│  2026-08-28 05:10  西门子 ADVIA  #run-146  failed   conn timeout        │
│                                                                      │
│  数据来源：GET /api/v1/dashboard/coverage                             │
│                                                                      │
└──────────────────────────────────────────────────────────────────────┘
```

## 关键 UI 元素锚点

| 元素 | data-testid | 含义 |
|------|-------------|------|
| 三宫格数值 | `metric-{active\|error\|disconnected}-value` | 仪器状态计数 |
| 三宫格调色 | `data-tone="active\|error\|slate"` | 卡片色调（emerald / red / slate） |
| 24h 徽章 | `dashboard-recently-synced` | 「24h 内同步 X / 共 Y 条通道」 |
| 跳转 CTA | `dashboard-cta-error` / `dashboard-cta-all` | 跳 `/channels?status=error` 或 `/channels` |
| 厂商表 | `manufacturer-table` | 按 count desc + name asc 排序 |

## 截图脚本（待启用 Playwright 时填充）

```bash
# 占位脚本（不启用 Playwright；用 curl + http.server 静态产物即可）
cd lab-device-sync/frontend && npm run build
cd dist && python3 -m http.server 5173 &
curl -sS http://127.0.0.1:5173/dashboard > /tmp/dashboard.html
# 真实截图：浏览器手动打开 dist/index.html#/dashboard，按需截图保存到本目录
```

## 替换真实截图时

1. 把 PNG / WebP 文件放在本目录，命名如 `dashboard-coverage-2026-08-28.png`
2. 在 README 「## 输出样例」中改为 `![仪表板](docs/screenshots/dashboard-coverage-2026-08-28.png)`
3. 截图内容须覆盖：仪器同步看板标题、三宫格卡片、厂商占比条、24h 徽章、CTA 按钮
