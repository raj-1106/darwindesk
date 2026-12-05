# Deploy checklist (EC2, Ubuntu, one instance)

Single instance only: state is SQLite on the instance's EBS volume.

## AWS console
1. IAM role for EC2 with an inline policy allowing `ssm:GetParameter` on
   `arn:aws:ssm:ap-southeast-2:<account>:parameter/darwindesk/*`. Attach it to the instance
   (Actions > Security > Modify IAM role). SecureStrings with the default `aws/ssm` key need no extra KMS rule.
2. Security group: 80 and 443 open to the world, 22 only from your IP (not 0.0.0.0/0). Do not open 4020.
3. DNS: none needed. `3-24-235-116.sslip.io` resolves to the Elastic IP; the API will be https://3-24-235-116.sslip.io

## On the instance
```
sudo apt update && sudo apt install -y git unzip curl debian-keyring debian-archive-keyring apt-transport-https
# Node 24
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt install -y nodejs
# AWS CLI v2 (https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)
# Caddy (https://caddyserver.com/docs/install#debian-ubuntu-raspbian)

sudo useradd --system --home /opt/darwindesk darwindesk
sudo git clone <your public repo> /opt/darwindesk
cd /opt/darwindesk/services/desk-server && sudo npm ci --omit=dev   # lockfile is in this folder (verified locally)
sudo chown -R darwindesk: /opt/darwindesk
sudo chmod +x /opt/darwindesk/services/desk-server/deploy/load-secrets.sh
```

## Config
`/etc/darwindesk/public.env` (chmod 640): every NON-secret value from your local `.env`:
topic, hook, router, pool currencies, PoolManager, ENS_*, HEDERA_OPERATOR_ID, HEDERA_TREASURY_ID,
`BUILDER_WALLETS`, `CORS_ORIGIN=https://<your vercel domain>`. One `KEY=value` per line, no `#` comments.
Do NOT put ADMIN_API_KEY, HEDERA_OPERATOR_KEY, DESK_PRIVATE_KEY or AGENT_KEYS in it (they come from SSM).
Copy `agents.json` next to the service (it is public data) or set `AGENTS_FILE`.

## Start
```
sudo cp deploy/darwindesk.service /etc/systemd/system/
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile   # edit the hostname first
sudo systemctl daemon-reload && sudo systemctl enable --now darwindesk caddy
journalctl -u darwindesk -f      # expect: "desk-server on :4020 ... live=true"
curl https://<host>/api/fleet
```

## Before going live
- `BUILDER_WALLETS` must contain every wallet you own (operator, treasury, buyer). The smoke test removed the buyer once; put it back.
- The state is in /var/lib/darwindesk. Snapshot the volume before the demo.
- Rotate the testnet keys after the hackathon; they appeared in a chat transcript.
