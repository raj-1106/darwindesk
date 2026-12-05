#!/usr/bin/env bash
# Reads the four SecureStrings from SSM Parameter Store into a tmpfs env file.
# Needs the instance IAM role to allow ssm:GetParameter on /darwindesk/*.
set -euo pipefail
REGION="${AWS_REGION:-ap-southeast-2}"
OUT=/run/darwindesk/secrets.env
umask 077
: > "$OUT"
for name in ADMIN_API_KEY HEDERA_OPERATOR_KEY DESK_PRIVATE_KEY AGENT_KEYS; do
  val=$(aws ssm get-parameter --region "$REGION" --with-decryption \
        --name "/darwindesk/$name" --query Parameter.Value --output text)
  # systemd EnvironmentFile: single-quote so JSON (AGENT_KEYS) survives
  printf "%s='%s'\n" "$name" "$val" >> "$OUT"
done
