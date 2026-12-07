# 웹훅 공개 경로 설정

텔레그램 봇은 **공개 HTTPS 주소**로만 웹훅을 보낸다. 릴레이는 `127.0.0.1:8080` 에만 바인딩하므로, 그 포트를 바깥에서 닿게 하는 경로 하나가 필요하다. 세 가지 방법을 적는다.

공통 주의:
- 공개하는 것은 **릴레이 포트 하나**다. `/tg/webhook` 외의 경로(`/queue`·`/ack`)도 같은 포트에 있지만 `QUEUE_KEY` 로 보호된다. 그래도 가능하면 경로를 `/tg/webhook` 으로 좁히면 좋다.
- `secret_token` 은 `.env` 의 `WEBHOOK_SECRET` 과 **반드시 같은 값**으로 등록한다. 릴레이가 이 헤더로 가짜 요청을 거른다.

## 방법 1 — Tailscale Funnel

[Tailscale](https://tailscale.com) 에 기기를 올려 두었다면 가장 간단하다.

```bash
# 릴레이 포트를 공개 HTTPS 로 노출(백그라운드)
tailscale funnel --bg 8080

# 노출 주소 확인
tailscale funnel status
#  → https://<기기>.<tailnet>.ts.net 형태

# 웹훅 등록
curl "https://api.telegram.org/bot<봇토큰>/setWebhook" \
  --data-urlencode "url=https://<기기>.<tailnet>.ts.net/tg/webhook" \
  --data-urlencode "secret_token=<WEBHOOK_SECRET>"
```

경로만 노출하려면 `tailscale funnel --set-path=/tg/webhook --bg 8080` 형태도 된다 (버전에 따라 옵션이 다르니 `tailscale funnel --help` 확인).

## 방법 2 — Cloudflare Tunnel

도메인을 Cloudflare 에 둔 경우.

```bash
cloudflared tunnel --url http://127.0.0.1:8080
#  → https://<임의>.trycloudflare.com (빠른 테스트용)
# 고정 도메인은 named tunnel 로 설정한다(Cloudflare 문서 참고).
```
이후 같은 방식으로 `setWebhook` 에 그 주소 + `/tg/webhook` 을 등록한다.

## 방법 3 — 리버스 프록시(nginx 등)

이미 공개 도메인·TLS 가 있는 서버라면 nginx 로 `/tg/webhook` 만 프록시한다.

```nginx
location /tg/webhook {
    proxy_pass http://127.0.0.1:8080/tg/webhook;
}
```
그다음 `setWebhook` 에 `https://<도메인>/tg/webhook` 을 등록한다.

## 웹훅 상태 확인·해제

```bash
# 현재 등록 상태(마지막 오류·대기 수 등)
curl "https://api.telegram.org/bot<봇토큰>/getWebhookInfo"

# 해제(롱폴링으로 되돌릴 때)
curl "https://api.telegram.org/bot<봇토큰>/deleteWebhook"
```

`getWebhookInfo` 의 `last_error_message` 가 비어 있고 `pending_update_count` 가 0 근처면 정상이다.
