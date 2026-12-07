[Unit]
Description=telegram-queue-relay (텔레그램 웹훅 → 큐 릴레이)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=__USER__
WorkingDirectory=__DIR__
EnvironmentFile=-/etc/__SERVICE__.env
Environment=DATA_FILE=__DIR__/queue.json
ExecStart=__NODE__ __DIR__/relay-server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
