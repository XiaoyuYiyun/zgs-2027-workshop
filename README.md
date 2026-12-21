# 追光社 · 2027 年会工作坊临时筹备站

在线协作看板，用于 2026.12.21 – 2027.01.26 筹备期查看与协作。默认在 `2027-01-27T00:00:00+08:00` 按 `CLOSE_MODE=readonly` 进入只读归档。

## 四层文件

| 文件 | 职责 |
| --- | --- |
| `public/index.html` | 前端看板界面。所有 `fetch()` 带 `credentials: 'same-origin'`，接口返回 401 时回到密码门。 |
| `server.js` | 看板业务路由和 HTTP 服务。持久化交给 `storage.js`，登录交给 `auth.js`。提供 `/api/export` 完整 JSON（不含 `meta`）。 |
| `storage.js` | 持久化适配。有 `DATABASE_URL` 时读写云端 Postgres；没有时读写本地 `data/state.json`（可用 `DATA_DIR` 改目录，默认 `./data`）。仅在有 `DATABASE_URL` 时加载 `pg`。 |
| `auth.js` | 共用密码门和 HttpOnly cookie。未配置 `APP_PASSWORD` 时保持锁定。本地仅在未设置 `DATABASE_URL` 且未设置 `APP_PASSWORD` 时，可用 `DEV_BYPASS_AUTH=1` 跳过密码门。 |

`data/initial-state.json` 只在库或本地文件为空时初始化一次，不会覆盖已有数据。

## 本地启动（Antigravity）

无需 `npm install`。默认地址 `http://127.0.0.1:3027`。

免密预览：

```bash
DEV_BYPASS_AUTH=1 node server.js
```

```powershell
$env:DEV_BYPASS_AUTH="1"; node server.js
```

带密码本地测试：

```bash
APP_PASSWORD=你的测试密码 node server.js
```

```powershell
$env:APP_PASSWORD="你的测试密码"; node server.js
```

云端或生产环境会读取 `DATABASE_URL` 与 `APP_PASSWORD`，此时 `DEV_BYPASS_AUTH` 不会生效。

## 日常更新

1. 在本地 Antigravity 修改并预览。
2. 提交并推送：`git add . && git commit -m "..." && git push`
3. 通知助手同步，并自动重新发布。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3027` | 监听端口 |
| `EXPIRES_AT` | `2027-01-27T00:00:00+08:00` | 到期时间 |
| `CLOSE_MODE` | `readonly` | `readonly` 只读归档；`shutdown` 显示关闭页 |
| `DATA_DIR` | `./data` | 本地文件持久化目录 |
| `APP_PASSWORD` | 无 | 共用协作密码 |
| `DATABASE_URL` | 无 | 云端 Postgres；未设置则使用本地文件 |
| `DEV_BYPASS_AUTH` | 无 | 仅本地且未配置密码、未配置数据库时为 `1` 可免密 |
