# telegram-queue-relay

![license](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%3E%3D18-brightgreen) ![dependencies](https://img.shields.io/badge/dependencies-none-lightgrey) ![platform](https://img.shields.io/badge/platform-Linux%20(systemd)-informational)

텔레그램 봇을 **개인 에이전트·작업 큐의 입력 창구**로 쓰는 가벼운 릴레이다. 텔레그램 웹훅을 받아 큐에 쌓고, 당신의 에이전트(워커)가 롱폴링으로 가져가 처리한다. 의존성 없이 Node.js 표준 모듈만 쓴다(한 파일, 약 400줄).

```
 사용자 ──텔레그램──▶ 봇 ──웹훅(HTTPS)──▶ [릴레이] ──큐──▶ 당신의 에이전트
                                            │                      │
                            상태 명령(/ping 등) 즉답        처리 후 봇으로 답장
                            선택: /ask → LLM 즉답
```

- **릴레이는 "창구"일 뿐**이다. 실제 판단·응답은 당신의 에이전트가 한다.
- 가벼운 상태 명령(`/ping`·`/status`·`/queue`·`/health`·`/menu`)은 릴레이가 바로 답한다.
- 선택 기능: `/ask <질문>` 을 OpenAI 호환 LLM 으로 보내 즉답(설정했을 때만).
- 접근 제한: 허용한 `chat_id` 외에는 조용히 무시 — 봇을 아는 외부인이 쓰지 못하게 막는다.

## 왜 이런 구조인가

텔레그램 봇은 **공개 HTTPS 주소로 웹훅**을 받아야 한다. 집·사무실 서버를 인터넷에 직접 여는 대신, 릴레이가 웹훅만 받아 큐에 쌓고 에이전트는 **밖으로 거는 롱폴링**으로 가져간다. 에이전트 쪽은 열린 포트가 필요 없고, 릴레이가 죽어도 큐는 파일로 남는다.

## 요구사항

- Node.js 18 이상
- 공개 HTTPS 수신 경로 하나 — [Tailscale Funnel](docs/webhook-setup.md), Cloudflare Tunnel, 리버스 프록시 중 택1
- (설치 자동화는) Linux + systemd. macOS 등은 아래 "수동 실행".

## 빠른 시작

### 1. 봇 만들기
텔레그램에서 [@BotFather](https://t.me/BotFather) 에게 `/newbot` → 토큰을 받는다.

### 2. 내려받기·설정
```bash
git clone https://github.com/heestore/telegram-queue-relay.git
cd telegram-queue-relay
cp .env.example .env
# .env 를 열어 BOT_TOKEN·WEBHOOK_SECRET·QUEUE_KEY·ALLOWED_CHAT_IDS 를 채운다
#   WEBHOOK_SECRET·QUEUE_KEY 는 아무 긴 랜덤값:  openssl rand -hex 32
```

### 3. 실행
**Linux(systemd) — 자동:**
```bash
./install.sh          # 처음엔 /etc/telegram-queue-relay.env 를 만들고 안내 후 종료
sudo $EDITOR /etc/telegram-queue-relay.env   # 값 채우기
./install.sh          # 다시 실행하면 서비스 설치·기동
```

**수동 실행(macOS·개발 등):**
```bash
set -a; source .env; set +a
node relay-server.mjs
# 헬스:  curl -s http://127.0.0.1:8080/health
```

### 4. 공개 HTTPS 경로 열고 웹훅 등록
자세한 방법은 [docs/webhook-setup.md](docs/webhook-setup.md). 요약(Tailscale Funnel 예):
```bash
# 릴레이(127.0.0.1:8080)를 공개 HTTPS 로 노출
tailscale funnel --bg 8080
# 텔레그램에 웹훅 등록 (주소·시크릿은 본인 값으로)
curl "https://api.telegram.org/bot<봇토큰>/setWebhook" \
  --data-urlencode "url=https://<내기기>.ts.net/tg/webhook" \
  --data-urlencode "secret_token=<WEBHOOK_SECRET 과 같은 값>"
```

### 5. 내 chat_id 확인하고 잠그기
봇에게 아무 메시지나 보낸 뒤:
```bash
curl "https://api.telegram.org/bot<봇토큰>/getUpdates"
# 응답의 message.chat.id 숫자를 .env 의 ALLOWED_CHAT_IDS 에 넣고 재시작
```
`ALLOWED_CHAT_IDS` 를 비워 두면 **봇을 아는 누구나** 쓸 수 있으니 1:1/소수 사용이면 반드시 지정한다.

### 6. 에이전트 연결
`examples/poll-queue.mjs` 가 큐를 롱폴링→처리→ack 하는 최소 예시다.
```bash
RELAY_URL=http://127.0.0.1:8080 QUEUE_KEY=<.env 와 같은 값> node examples/poll-queue.mjs
```

## 환경변수

| 변수 | 필수 | 설명 |
|---|---|---|
| `BOT_TOKEN` | ✅ | @BotFather 봇 토큰 |
| `WEBHOOK_SECRET` | ✅ | setWebhook 의 secret_token 과 같은 값(가짜 요청 차단) |
| `QUEUE_KEY` | ✅ | `/queue`·`/ack`(에이전트용 API) 보호 키 |
| `ALLOWED_CHAT_IDS` | 권장 | 처리할 chat_id 쉼표 나열. 비면 전체 허용(경고) |
| `LLM_URL` | 선택 | OpenAI 호환 엔드포인트. `LLM_MODEL` 과 함께 설정하면 `/ask` 활성 |
| `LLM_MODEL` | 선택 | 모델명(예: `gpt-4o-mini`, 로컬 모델명) |
| `LLM_API_KEY` | 선택 | 있으면 `Authorization: Bearer` 로 전송 |
| `LLM_TIMEOUT` | 선택 | LLM 호출 타임아웃 ms(기본 30000) |
| `AGENT_NAME` | 선택 | LLM 이 못 하는 요청 안내 문구에 쓰는 이름(기본 "담당 에이전트") |
| `PORT` | 선택 | 수신 포트(기본 8080, 127.0.0.1 바인딩) |
| `DATA_FILE` | 선택 | 큐 저장 파일 경로(기본 `./queue.json`) |
| `MAX_QUEUE` | 선택 | 큐 상한(기본 2000, 초과 시 오래된 것부터 버림) |

## 엔드포인트

| 경로 | 용도 | 보호 |
|---|---|---|
| `POST /tg/webhook` | 텔레그램 웹훅 수신 | `x-telegram-bot-api-secret-token` 헤더 |
| `GET /queue?key=&wait=` | 에이전트가 큐를 가져감(롱폴링, wait 초 최대 45) | `?key=QUEUE_KEY` |
| `POST /ack {ids:[]}` | 처리 끝난 update_id 를 큐에서 제거 | `?key=QUEUE_KEY` |
| `GET /health` | 헬스 확인 | 없음 |

## 보안 노트

- 릴레이는 `127.0.0.1` 에만 바인딩한다. 바깥 노출은 Funnel/Tunnel/프록시가 `/tg/webhook` 경로로만 하도록 둔다.
- `.env` 는 커밋하지 않는다(`.gitignore` 포함). systemd 설치 시 `/etc/<서비스>.env` 는 `600`.
- 로그에 토큰·메시지 본문·외부 chat_id 를 남기지 않는다.
- 봇 username 은 공개나 마찬가지다 — 접근 제한은 토큰이 아니라 `ALLOWED_CHAT_IDS` 로 한다.

## 토픽

`telegram` · `telegram-bot` · `webhook` · `message-queue` · `relay` · `nodejs` · `self-hosted` · `long-polling` · `systemd` · `ai-agent`

## 라이선스

MIT — [LICENSE](LICENSE)
