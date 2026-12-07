// 에이전트(워커) 쪽 예시 — 릴레이 큐를 롱폴링으로 가져와 처리하고 ack 한다.
//
// 실행:  RELAY_URL=http://127.0.0.1:8080 QUEUE_KEY=... node examples/poll-queue.mjs
//
// 흐름:
//   1) GET /queue?key=...&wait=45  → 큐가 빌 때 최대 45초 열어 두고, 들어오면 즉시 받음
//   2) 각 update 를 처리(여기서는 내용만 출력 — 실제로는 에이전트/봇 응답 로직을 넣는다)
//   3) POST /ack {ids:[...]}  → 처리 끝난 update_id 를 큐에서 지운다
//
// 이 릴레이는 "창구"일 뿐, 실제 판단·응답은 이 워커(또는 당신의 에이전트)가 한다.

const RELAY_URL = process.env.RELAY_URL || "http://127.0.0.1:8080";
const QUEUE_KEY = process.env.QUEUE_KEY || "";

if (!QUEUE_KEY) {
  console.error("QUEUE_KEY 환경변수가 필요합니다(.env 의 값과 같아야 합니다).");
  process.exit(1);
}

async function pollOnce() {
  const r = await fetch(`${RELAY_URL}/queue?key=${encodeURIComponent(QUEUE_KEY)}&wait=45`);
  if (!r.ok) {
    console.error(`queue 조회 실패: ${r.status}`);
    return;
  }
  const { items = [] } = await r.json();
  if (!items.length) return;

  const done = [];
  for (const update of items) {
    const msg = update.message;
    const text = msg?.text ?? "(텍스트 아님)";
    const chatId = msg?.chat?.id;
    console.log(`처리: update_id=${update.update_id} chat=${chatId} text=${JSON.stringify(text)}`);

    // TODO: 여기에 당신의 에이전트 로직을 넣는다.
    //       예) 봇으로 답장하려면 Telegram sendMessage 를 직접 호출하거나,
    //           별도 발신 경로(telethon 등)를 쓴다.

    done.push(update.update_id);
  }

  // 처리한 것만 ack
  await fetch(`${RELAY_URL}/ack?key=${encodeURIComponent(QUEUE_KEY)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids: done }),
  });
  console.log(`ack ${done.length}건`);
}

console.log(`poll-queue 시작 → ${RELAY_URL}`);
while (true) {
  try {
    await pollOnce();
  } catch (e) {
    console.error(`오류: ${e.message} — 3초 후 재시도`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}
