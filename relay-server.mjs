import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import { EventEmitter } from "node:events";

// ── 설정 (모두 환경변수. 비밀값은 .env 에 두고 커밋하지 않는다) ──
const PORT = Number(process.env.PORT || 8080);
const BOT_TOKEN = process.env["BOT_TOKEN"];        // 필수 — @BotFather 발급 토큰
const WEBHOOK_SECRET = process.env["WEBHOOK_SECRET"]; // 필수 — setWebhook 의 secret_token
const QUEUE_KEY = process.env["QUEUE_KEY"];        // 필수 — /queue·/ack 보호 키
const DATA_FILE = process.env.DATA_FILE || "./queue.json";
const SERVICE_NAME = process.env.SERVICE_NAME || "telegram-queue-relay";
// ack 가 안 돼 큐가 무한히 쌓이는 것을 막는 상한 (초과 시 가장 오래된 항목부터 버림)
const MAX_QUEUE = Number(process.env.MAX_QUEUE || 2000);

const START = Date.now();

// ── 선택 기능: /ask → OpenAI 호환 LLM 즉답 ──
// LLM_URL 을 설정하면 /ask(또는 "질문:") 메시지를 LLM 으로 보내 바로 답한다.
// 설정하지 않으면 /ask 도 일반 메시지처럼 큐로 넘어간다(에이전트가 처리).
const LLM_URL = process.env.LLM_URL || "";          // 예: http://localhost:8001/v1/chat/completions
const LLM_MODEL = process.env.LLM_MODEL || "";       // 예: gpt-4o-mini, 로컬 모델명 등
const LLM_API_KEY = process.env["LLM_API_KEY"] || ""; // 있으면 Authorization: Bearer 로 전송
const LLM_TIMEOUT = Number(process.env.LLM_TIMEOUT || 30000);
// 에이전트 이름 — LLM 이 처리할 수 없는 요청을 사용자에게 안내할 때 쓴다.
const AGENT_NAME = process.env.AGENT_NAME || "담당 에이전트";
const LLM_ENABLED = Boolean(LLM_URL && LLM_MODEL);

// ── 접근 제한: 허용한 chat_id 의 메시지만 처리한다 ──
// 쉼표로 여러 개 지정. 비어 있으면 모두 허용(기동 시 경고). 봇은 username 만
// 알면 아무나 말 걸 수 있으므로, 1:1/소수 사용이면 반드시 지정하기를 권한다.
const ALLOWED_CHAT_IDS = (process.env.ALLOWED_CHAT_IDS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map(Number);

const bus = new EventEmitter();
bus.setMaxListeners(50);

let queue = [];
try {
  if (fs.existsSync(DATA_FILE)) {
    queue = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  }
} catch {}

function persist() {
  fs.writeFileSync(DATA_FILE + ".tmp", JSON.stringify(queue));
  fs.renameSync(DATA_FILE + ".tmp", DATA_FILE);
}

// 요청 1건마다 시각·메서드·경로(쿼리 제외: 키 노출 방지)·상태를 한 줄로 기록
function log(req, pathname, status) {
  console.log(`${new Date().toISOString()} ${req.method} ${pathname} ${status} q=${queue.length}`);
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// 일부 서버는 IPv6 아웃바운드가 막혀(ETIMEDOUT) Node fetch 가 IPv6 로 가다 실패한다.
// curl 은 happy-eyeballs 로 IPv4 를 고르지만 fetch 는 IP 패밀리 지정이 어려워,
// https 모듈로 호출하며 family:4 로 IPv4 를 강제한다. (토큰·본문은 로그에 넣지 않는다.)
function tgCall(method, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = https.request(
      {
        hostname: "api.telegram.org",
        path: `/bot${BOT_TOKEN}/${method}`,
        method: "POST",
        family: 4,
        headers: {
          "content-type": "application/json",
          "content-length": data.length,
        },
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          let j = null;
          try { j = JSON.parse(buf); } catch {}
          if (!j || !j.ok) {
            console.warn(`${new Date().toISOString()} WARN tgCall ${method} failed: ${j && j.description ? j.description : "status " + res.statusCode}`);
          }
          resolve(j);
        });
      }
    );
    req.on("error", (e) => {
      console.warn(`${new Date().toISOString()} WARN tgCall ${method} error: ${e.message}`);
      resolve(null);
    });
    req.write(data);
    req.end();
  });
}

// ── 가벼운 경로: AI 판단 없이 릴레이가 즉답하는 상태 확인용 최소 세트 ──
// 완전일치로만 매칭한다(부분일치·자연어 포함 금지 — 일반 문장을 가로채지 않게).
const LIGHT_RULES = {
  ping: ["/ping", "핑"],
  status: ["/status", "상태"],
  queue: ["/queue", "큐"],
  health: ["/health", "헬스"],
  menu: ["/menu", "메뉴"],
};

// 입력창 위 상시 버튼(리플라이 키보드) — /menu(메뉴)로 띄우고 유지
const REPLY_KEYBOARD = {
  keyboard: [
    [{ text: "핑" }, { text: "상태" }],
    [{ text: "큐" }, { text: "헬스" }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

function lightRoute(text) {
  const t = (text || "").trim();
  if (!t) return null;
  for (const [kind, aliases] of Object.entries(LIGHT_RULES)) {
    if (aliases.includes(t)) return kind;
  }
  return null;
}

function uptimeText() {
  let s = Math.floor((Date.now() - START) / 1000);
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  const parts = [];
  if (d) parts.push(`${d}일`);
  if (h) parts.push(`${h}시간`);
  if (m) parts.push(`${m}분`);
  parts.push(`${s}초`);
  return parts.join(" ");
}

// 가벼운 명령 즉답 — 큐 적재·접수 메시지 없이 바로 답한다
async function handleLight(kind, chatId) {
  let text;
  let extra = {};
  if (kind === "ping") {
    text = "pong";
  } else if (kind === "status") {
    text = `릴레이 가동 중\n가동 시간: ${uptimeText()}\n대기 중: ${queue.length}건`;
  } else if (kind === "queue") {
    text = `대기 중 ${queue.length}건`;
  } else if (kind === "health") {
    text = `ok · 큐 ${queue.length}건`;
  } else if (kind === "menu") {
    text = "버튼 메뉴를 띄웠어요. 아래 버튼을 눌러 상태를 바로 확인할 수 있어요.";
    extra.reply_markup = REPLY_KEYBOARD;
  }
  // 상태 답은 인용(reply)이 필요 없다 — reply_to 를 붙였다가 대상이 없으면
  // "message to be replied not found" 로 전체 실패하므로 붙이지 않는다.
  await tgCall("sendMessage", { chat_id: chatId, text, ...extra });
}

// 기동 시 슬래시 명령 메뉴 등록(매 재시작 멱등). 입력창 /·메뉴 버튼으로 목록이 뜬다.
async function setupMenu() {
  if (!BOT_TOKEN) return;
  const commands = [];
  if (LLM_ENABLED) {
    commands.push({ command: "ask", description: "LLM 에 바로 질문 (예: /ask TCP란?)" });
  }
  commands.push(
    { command: "ping", description: "릴레이 응답 확인" },
    { command: "status", description: "릴레이 상태(가동 시간·큐)" },
    { command: "queue", description: "대기 중 메시지 수" },
    { command: "health", description: "헬스 요약" },
    { command: "menu", description: "버튼 메뉴 띄우기" },
  );
  await tgCall("setMyCommands", { commands });
}

// ── 선택: 접두어 수동 호출 (/ask 또는 "질문:") → LLM 이 답 ──
const ASK_PREFIXES = ["/ask ", "질문:", "질문 :"];
const ASK_BARE = ["/ask", "질문"];
// 반환: null=해당 없음(기존 경로로), ""=접두어만(질문 비어 안내), 그 외=질문 본문
function askRoute(text) {
  const t = (text || "").trim();
  if (!t) return null;
  for (const p of ASK_PREFIXES) {
    if (t.startsWith(p)) return t.slice(p.length).trim();
  }
  if (ASK_BARE.includes(t)) return "";
  return null;
}

// OpenAI 호환 LLM 호출 — 성공 시 답 문자열, 실패/타임아웃 시 null
async function askLLM(question) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LLM_TIMEOUT);
  try {
    const headers = { "content-type": "application/json" };
    if (LLM_API_KEY) headers["authorization"] = `Bearer ${LLM_API_KEY}`;
    const r = await fetch(LLM_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          {
            role: "system",
            content:
              "너는 간결하고 정확한 한국어 비서다. 일반 지식·번역·요약·설명·간단한 작문에 답한다. " +
              "개인 일정·메일·파일·기억·계정·결제가 필요하거나 외부 도구·웹 접근이 필요한 요청은 답하지 말고 " +
              `정확히 '${AGENT_NAME}에게 물어보세요'라고만 답하라.`,
          },
          { role: "user", content: question },
        ],
        temperature: 0.3,
      }),
      signal: ctrl.signal,
    });
    const j = await r.json().catch(() => null);
    const ans = j?.choices?.[0]?.message?.content;
    if (!ans) {
      console.warn(`${new Date().toISOString()} WARN askLLM empty/err status ${r.status}`);
      return null;
    }
    return ans.trim();
  } catch (e) {
    console.warn(`${new Date().toISOString()} WARN askLLM error: ${e.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 큐에 중복 없이 넣고 상한을 지킨다
function enqueue(update) {
  const uid = update?.update_id;
  if (typeof uid !== "number" || queue.some((x) => x.update_id === uid)) return;
  queue.push(update);
  while (queue.length > MAX_QUEUE) {
    queue.shift();
    console.warn(`${new Date().toISOString()} WARN queue over ${MAX_QUEUE}, dropped oldest`);
  }
  persist();
  bus.emit("enqueue");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/health") {
    log(req, url.pathname, 200);
    return sendJson(res, 200, { ok: true, service: SERVICE_NAME, queued: queue.length });
  }

  if (req.method === "POST" && url.pathname === "/tg/webhook") {
    if (req.headers["x-telegram-bot-api-secret-token"] !== WEBHOOK_SECRET) {
      log(req, url.pathname, 403);
      return sendJson(res, 403, { ok: false });
    }
    const update = JSON.parse((await readBody(req)) || "{}");
    const msg = update?.message;
    const chatId = msg?.chat?.id;
    const fromHuman = msg?.from && !msg.from.is_bot;

    // [0] 접근 제한 — 허용 목록 밖 chat_id 는 조용히 무시(200만 돌려줌).
    //     봇은 username 만 알면 아무나 말 걸 수 있으므로, 여기서 걸러야
    //     가벼운 경로·/ask(LLM)가 외부인에게 열리지 않는다.
    const cbChatId = update?.callback_query?.message?.chat?.id;
    const incomingChatId = chatId ?? cbChatId;
    if (
      ALLOWED_CHAT_IDS.length &&
      incomingChatId != null &&
      !ALLOWED_CHAT_IDS.includes(incomingChatId)
    ) {
      console.warn(`${new Date().toISOString()} WARN ignored chat_id (not allowed)`);
      log(req, url.pathname, 200);
      return sendJson(res, 200, { ok: true, ignored: true });
    }

    // [1] 가벼운 경로(완전일치) — 큐·접수 생략, 릴레이가 즉답
    const light = fromHuman && chatId ? lightRoute(msg?.text) : null;
    if (light) {
      await handleLight(light, chatId);
      log(req, url.pathname, 200);
      return sendJson(res, 200, { ok: true, light });
    }

    // [2] 선택: 접두어 수동 호출(/ask·질문:) → LLM. LLM 은 수 초 걸리므로
    //     웹훅은 200 을 먼저 돌려주고(텔레그램 재전송 방지) 백그라운드로 처리한다.
    const ask = LLM_ENABLED && fromHuman && chatId ? askRoute(msg?.text) : null;
    if (ask !== null) {
      log(req, url.pathname, 200);
      sendJson(res, 200, { ok: true, route: "ask" });
      (async () => {
        if (ask === "") {
          await tgCall("sendMessage", {
            chat_id: chatId,
            text: "질문 내용을 함께 적어 주세요. 예) /ask TCP와 UDP 차이",
          });
          return;
        }
        const ans = await askLLM(ask);
        if (ans) {
          await tgCall("sendMessage", {
            chat_id: chatId,
            text: `${ans}\n\n— 빠른 답변(LLM)`,
          });
          return;
        }
        // fallback: LLM 실패·타임아웃이면 원문을 큐로 넘긴다(에이전트가 처리)
        const fid = update?.update_id;
        enqueue(update);
        await tgCall("sendMessage", {
          chat_id: chatId,
          text: `접수했어요 · #${String(fid).slice(-4)} (LLM 연결이 안 돼 ${AGENT_NAME}에게 넘겼어요)`,
        });
      })();
      return;
    }

    // [기본] 그 외 메시지는 큐에 넣고 에이전트가 가져가게 한다
    const uid = update?.update_id;
    enqueue(update);
    if (chatId && fromHuman) {
      await tgCall("sendMessage", {
        chat_id: chatId,
        text: `접수했어요 · #${String(uid).slice(-4)}`,
        reply_to_message_id: msg.message_id,
      });
    } else if (update?.callback_query?.id) {
      await tgCall("answerCallbackQuery", {
        callback_query_id: update.callback_query.id,
        text: "접수했어요",
      });
    }
    log(req, url.pathname, 200);
    return sendJson(res, 200, { ok: true });
  }

  // 아래 경로(/queue·/ack)는 에이전트(워커)가 쓰는 내부 API — 키로 보호한다
  if (url.searchParams.get("key") !== QUEUE_KEY) {
    log(req, url.pathname, 401);
    return sendJson(res, 401, { ok: false, error: "unauthorized" });
  }

  if (req.method === "GET" && url.pathname === "/queue") {
    // 롱폴링: wait 초(최대 45) 동안 큐가 비어 있으면 기다렸다가, 들어오면 즉시 돌려준다
    const waitSec = Math.min(45, Math.max(0, Number(url.searchParams.get("wait") || 0)));
    if (queue.length > 0 || waitSec === 0) {
      log(req, url.pathname, 200);
      return sendJson(res, 200, { ok: true, count: queue.length, items: queue });
    }
    await new Promise((resolve) => {
      const onEnqueue = () => { clearTimeout(t); resolve(); };
      const t = setTimeout(() => { bus.off("enqueue", onEnqueue); resolve(); }, waitSec * 1000);
      bus.once("enqueue", onEnqueue);
      req.on("close", () => { clearTimeout(t); bus.off("enqueue", onEnqueue); resolve(); });
    });
    log(req, url.pathname, 200);
    return sendJson(res, 200, { ok: true, count: queue.length, items: queue });
  }

  if (req.method === "POST" && url.pathname === "/ack") {
    // 에이전트가 처리를 끝낸 update_id 들을 큐에서 지운다
    const body = JSON.parse((await readBody(req)) || "{}");
    const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
    queue = queue.filter((x) => !ids.has(x.update_id));
    persist();
    log(req, url.pathname, 200);
    return sendJson(res, 200, { ok: true, remaining: queue.length });
  }

  log(req, url.pathname, 404);
  return sendJson(res, 404, { ok: false });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`${SERVICE_NAME} listening on 127.0.0.1:${PORT}`);
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !QUEUE_KEY) {
    console.warn("WARN BOT_TOKEN·WEBHOOK_SECRET·QUEUE_KEY 중 설정되지 않은 값이 있습니다. .env 를 확인하세요.");
  }
  if (!ALLOWED_CHAT_IDS.length) {
    console.warn("WARN ALLOWED_CHAT_IDS 가 비어 있어 모든 chat_id 를 허용합니다. 1:1/소수 사용이면 자신의 chat_id 로 제한하세요.");
  }
  console.log(`LLM(/ask): ${LLM_ENABLED ? "켜짐" : "꺼짐(LLM_URL·LLM_MODEL 미설정)"}`);
  setupMenu();
});
