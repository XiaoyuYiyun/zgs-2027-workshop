# 追光社 · 2027 年会工作坊临时筹备站

在线协作看板，用于 2026.12.21 – 2027.01.26 筹备期查看与协作。持有链接即可直接访问进入看板；默认在 `2027-01-27T00:00:00+08:00` 按 `CLOSE_MODE=readonly` 进入只读归档。

## 文件分层

| 文件 | 职责 |
| --- | --- |
| `public/index.html` | 前端看板界面。 |
| `server.js` | 看板业务路由和 HTTP 服务（无应用层密码门，保留同源 CSRF 校验与到期只读逻辑）。持久化交给 `storage.js`。提供 `/api/export` 完整 JSON（不含 `meta`）。 |
| `storage.js` | 持久化适配。有 `DATABASE_URL` 时读写云端 Postgres；没有时读写本地 `data/state.json`（可用 `DATA_DIR` 改目录，默认 `./data`）。仅在有 `DATABASE_URL` 时加载 `pg`。 |

`data/initial-state.json` 只在库或本地文件为空时初始化一次，不会覆盖已有数据。

## 本地启动

无需 `npm install`。默认地址 `http://127.0.0.1:3027`：

```bash
node server.js
```

## 日常更新

1. 在本地修改并验证。
2. 提交并推送：`git add . && git commit -m "..." && git push origin main`
3. 通知云端侧拉取最新 `main` 同步发布（保持持链接可公开访问）。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3027` | 监听端口 |
| `EXPIRES_AT` | `2027-01-27T00:00:00+08:00` | 到期时间 |
| `CLOSE_MODE` | `readonly` | `readonly` 只读归档；`shutdown` 显示关闭页 |
| `DATA_DIR` | `./data` | 本地文件持久化目录 |
| `DATABASE_URL` | 无 | 云端 Postgres；未设置则使用本地文件 |
