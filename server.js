const http = require("http");
const fs = require("fs");
const path = require("path");
const storage = require("./storage");
const auth = require("./auth");

const PORT = Number(process.env.PORT || 3027);
const HOST = process.env.HOST || "0.0.0.0";
const EXPIRES_AT = process.env.EXPIRES_AT || "2027-01-27T00:00:00+08:00";
const CLOSE_MODE = (process.env.CLOSE_MODE || "readonly").toLowerCase();
const PUBLIC_HTML = path.join(__dirname, "public", "index.html");
const CLOSED_HTML = fs.readFileSync(path.join(__dirname, "content", "closed.html"), "utf8");

const STATUS_CYCLE = ["todo", "doing", "done"];
const VALID_STEPS = ["brief", "volunteer", "preTalk", "fourQ"];

function formatShortTime() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isExpired() {
  return Date.now() >= new Date(EXPIRES_AT).getTime();
}

function pushLog(state, text) {
  if (!Array.isArray(state.logs)) state.logs = [];
  state.logs.unshift({ time: formatShortTime(), text });
  if (state.logs.length > 40) state.logs = state.logs.slice(0, 40);
}

function cleanStr(v, maxLen = 120) {
  if (typeof v !== "string") return "";
  return v.trim().replace(/\s+/g, " ").slice(0, maxLen);
}

function sendJson(res, status, data, extraHeaders) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 100 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

async function handleUnlock(req, res) {
  const wantsHtml = !String(req.headers["content-type"] || "").includes("application/json");
  if (!auth.csrfOk(req)) {
    if (wantsHtml) return sendHtml(res, 403, auth.gateHtml("请求来源无效"));
    return sendJson(res, 403, { error: "请求来源无效" });
  }
  if (!auth.passwordConfigured()) {
    if (wantsHtml) return sendHtml(res, 401, auth.gateHtml("站点尚未配置访问密码，暂不可进入。"));
    return sendJson(res, 401, { error: "站点尚未配置访问密码，暂不可进入。" });
  }

  const limit = await auth.tooManyAttempts(req);
  if (limit.blocked) {
    if (wantsHtml) return sendHtml(res, 429, auth.gateHtml("尝试次数过多，请稍后再试。"));
    return sendJson(res, 429, { error: "尝试次数过多，请稍后再试。" });
  }

  let body;
  try {
    body = await auth.parseUnlockBody(req);
  } catch {
    if (wantsHtml) return sendHtml(res, 400, auth.gateHtml("提交内容无效"));
    return sendJson(res, 400, { error: "提交内容无效" });
  }

  if (!auth.checkSharedPassword(body.password)) {
    await auth.recordFailedAttempt(limit.ipHash);
    if (wantsHtml) return sendHtml(res, 401, auth.gateHtml("密码不正确，请重试"));
    return sendJson(res, 401, { error: "密码不正确，请重试" });
  }

  const cookie = await auth.issueSessionCookie(req);
  if (wantsHtml) {
    res.writeHead(303, { Location: "/", "Set-Cookie": cookie, "Cache-Control": "no-store" });
    return res.end();
  }
  return sendJson(res, 200, { ok: true }, { "Set-Cookie": cookie });
}

async function mutate(res, mutator) {
  const result = await storage.mutateState(mutator);
  if (result.error) return sendJson(res, result.status || 400, { error: result.error });
  return sendJson(res, 200, { ok: true, state: result.state });
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = urlObj.pathname;

    if (req.method === "GET" && pathname === "/health") {
      return sendJson(res, 200, { ok: true, expired: isExpired(), expiresAt: EXPIRES_AT });
    }

    if (req.method === "POST" && pathname === "/api/unlock") {
      return handleUnlock(req, res);
    }

    const authed = await auth.isAuthenticated(req);

    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      if (!authed) return sendHtml(res, 200, auth.gateHtml());
      if (isExpired() && CLOSE_MODE === "shutdown") return sendHtml(res, 410, CLOSED_HTML);
      return sendHtml(res, 200, fs.readFileSync(PUBLIC_HTML, "utf8"));
    }

    if (pathname.startsWith("/api/")) {
      if (!authed) return sendJson(res, 401, { error: "未授权" });

      if (isExpired() && CLOSE_MODE === "shutdown" && pathname !== "/api/export") {
        return sendHtml(res, 410, CLOSED_HTML);
      }

      if (req.method === "GET" && pathname === "/api/state") {
        const state = await storage.readState();
        return sendJson(res, 200, {
          ...state,
          meta: { expired: isExpired(), expiresAt: EXPIRES_AT, closeMode: CLOSE_MODE },
        });
      }

      if (req.method === "GET" && pathname === "/api/export") {
        const state = await storage.readState();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": 'attachment; filename="zhuiguangshe-2027-workshop-state.json"',
          "Cache-Control": "no-store",
        });
        return res.end(JSON.stringify(state, null, 2));
      }

      if (req.method === "POST") {
        if (!auth.csrfOk(req)) return sendJson(res, 403, { error: "请求来源无效" });
        if (isExpired()) {
          return sendJson(res, 410, { error: "本项目已过结项日期，当前为只读归档状态。" });
        }

        let body;
        try {
          body = await parseBody(req);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }

        if (pathname === "/api/topics/join") {
          return mutate(res, (state) => {
            const topic = state.topics.find((t) => t.id === body.topicId);
            const name = cleanStr(body.name, 30);
            const org = cleanStr(body.org, 50);
            const note = cleanStr(body.note, 120);
            if (!topic) return { error: "未找到对应议题", status: 404 };
            if (!name) return { error: "请填写姓名", status: 400 };
            if (topic.members.some((m) => m.name === name)) {
              return { error: `${name} 已在该议题名单中`, status: 409 };
            }
            topic.members.push({
              name,
              org: org || "行动者",
              note: note || "参与预酝酿",
              joinedAt: formatShortTime(),
            });
            pushLog(state, `${name}（${org || "行动者"}）加入候选议题「${topic.name}」酝酿`);
            return null;
          });
        }

        if (pathname === "/api/topics/volunteer") {
          return mutate(res, (state) => {
            const topic = state.topics.find((t) => t.id === body.topicId);
            const volunteer = cleanStr(body.volunteer, 30);
            if (!topic) return { error: "未找到对应议题", status: 404 };
            if (!volunteer) return { error: "请填写志愿者姓名", status: 400 };
            topic.volunteer = volunteer;
            if (topic.steps.volunteer === "todo") topic.steps.volunteer = "done";
            pushLog(state, `${volunteer} 认领「${topic.name}」协调志愿者`);
            return null;
          });
        }

        if (pathname === "/api/topics/step") {
          return mutate(res, (state) => {
            const topic = state.topics.find((t) => t.id === body.topicId);
            const step = body.step;
            if (!topic || !VALID_STEPS.includes(step)) return { error: "参数无效", status: 400 };
            const cur = topic.steps[step] || "todo";
            const next = STATUS_CYCLE[(STATUS_CYCLE.indexOf(cur) + 1) % STATUS_CYCLE.length];
            topic.steps[step] = next;
            const stepNameMap = { brief: "简报", volunteer: "志愿者", preTalk: "闭门预谈", fourQ: "四性定稿" };
            const stNameMap = { todo: "待启动", doing: "进行中", done: "已完成" };
            pushLog(state, `更新「${topic.name}」· ${stepNameMap[step]} → ${stNameMap[next]}`);
            return null;
          });
        }

        if (pathname === "/api/topics/update") {
          return mutate(res, (state) => {
            const topic = state.topics.find((t) => t.id === body.topicId);
            const name = typeof body.name === "string" ? cleanStr(body.name, 40) : "";
            const focus = cleanStr(body.focus, 260);
            if (!topic) return { error: "未找到对应议题", status: 404 };
            if (!focus) return { error: "内容不能为空", status: 400 };
            const oldName = topic.name;
            if (name) topic.name = name;
            if (typeof body.isTemp === "boolean") topic.isTemp = body.isTemp;
            topic.focus = focus;
            if (name && name !== oldName) {
              pushLog(state, `议题「${oldName}」更名为「${name}」并更新摘要`);
            } else {
              pushLog(state, `更新「${topic.name}」议题简报摘要`);
            }
            return null;
          });
        }

        if (pathname === "/api/topics/create") {
          return mutate(res, (state) => {
            const name = cleanStr(body.name, 40);
            const owner = cleanStr(body.owner, 30);
            const focus = cleanStr(body.focus, 260);
            if (!name || !owner || !focus) {
              return { error: "请完整填写议题名称、主理人与核心工业问题", status: 400 };
            }
            const nextNum = state.topics.length + 1;
            state.topics.push({
              id: "t-" + Date.now(),
              idx: String(nextNum).padStart(2, "0"),
              name,
              isTemp: true,
              owner,
              volunteer: "",
              focus,
              target: 6,
              steps: { brief: "doing", volunteer: "todo", preTalk: "todo", fourQ: "todo" },
              members: [{ name: owner, org: "主理人", note: "新发起候选议题", joinedAt: formatShortTime() }],
            });
            pushLog(state, `${owner} 发起全新候选议题「${name}（暂名）」`);
            return null;
          });
        }

        if (pathname === "/api/tasks/toggle") {
          return mutate(res, (state) => {
            const task = state.tasks.find((t) => t.id === body.taskId);
            if (!task) return { error: "未找到事项", status: 404 };
            const next = STATUS_CYCLE[(STATUS_CYCLE.indexOf(task.status) + 1) % STATUS_CYCLE.length];
            task.status = next;
            const stNameMap = { todo: "待启动", doing: "进行中", done: "已完成" };
            pushLog(state, `事项「${task.title.slice(0, 20)}…」状态 → ${stNameMap[next]}`);
            return null;
          });
        }

        if (pathname === "/api/tasks/create") {
          return mutate(res, (state) => {
            const phase = cleanStr(body.phase, 10);
            const date = cleanStr(body.date, 20);
            const title = cleanStr(body.title, 140);
            const role = cleanStr(body.role, 40);
            const output = cleanStr(body.output, 40);
            if (!phase || !date || !title) {
              return { error: "请填写阶段、日期与具体事项", status: 400 };
            }
            state.tasks.push({
              id: "tk-" + Date.now(),
              phase,
              date,
              title,
              role: role || "志愿者团队",
              output: output || "待定",
              status: "todo",
            });
            pushLog(state, `新增 ${phase} 筹备事项：${title.slice(0, 24)}`);
            return null;
          });
        }

        if (pathname === "/api/meta") {
          return mutate(res, (state) => {
            if (typeof body.venue === "string" && body.venue.trim()) {
              state.venue = cleanStr(body.venue, 80);
              pushLog(state, `更新 01.16 场地信息：${state.venue}`);
            }
            if (typeof body.currentPhaseId === "string" && state.phases.some((p) => p.id === body.currentPhaseId)) {
              state.currentPhaseId = body.currentPhaseId;
              const idx = state.phases.findIndex((p) => p.id === body.currentPhaseId);
              state.phases.forEach((p, i) => {
                p.status = i < idx ? "done" : i === idx ? "doing" : "todo";
              });
              pushLog(state, `项目整体进度推进至 ${state.phases[idx].code}：${state.phases[idx].name}`);
            }
            return null;
          });
        }

        return sendJson(res, 404, { error: "未知接口" });
      }

      return sendJson(res, 404, { error: "未知接口" });
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  } catch (error) {
    sendJson(res, 500, { error: "服务器错误" });
  }
});

storage.ensureReady().then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`追光社 2027 年会工作坊临时筹备站已启动: http://${HOST}:${PORT}`);
    console.log(`到期时间: ${EXPIRES_AT} | 到期模式: ${CLOSE_MODE}`);
    console.log(`持久化: ${storage.usingPostgres() ? "Postgres" : storage.STATE_FILE}`);
  });
}).catch((error) => {
  console.error("启动失败:", error.message);
  process.exit(1);
});
