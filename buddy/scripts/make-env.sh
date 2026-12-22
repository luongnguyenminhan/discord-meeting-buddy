#!/usr/bin/env bash
# Writes buddy/buddy.env (mode 600) from the secrets folder without printing or passing secrets on the command line.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
GEMINI=../secrets/gemini-api-key.txt
BOT=../secrets/bot-token.txt
[ -s "$GEMINI" ] || { echo "missing $GEMINI (owner must add the Gemini key)" >&2; exit 1; }
[ -s "$BOT" ] || { echo "missing $BOT" >&2; exit 1; }
{
  printf 'GEMINI_API_KEY='; tr -d '\r\n' < "$GEMINI"; printf '\n'
  printf 'DISCORD_BOT_TOKEN='; tr -d '\r\n' < "$BOT"; printf '\n'
  printf 'BUDDY_ALLOWED_GUILD_IDS=%s\n' "${BUDDY_ALLOWED_GUILD_IDS:?set BUDDY_ALLOWED_GUILD_IDS to your guild ID}"
  printf 'BUDDY_POST=1\n'
  printf 'BUDDY_LIVE=1\n'
  printf 'TRANSCRIBE_MODEL=gemini-transcribe-1\n'
  printf 'NOTES_MODEL=gemini-3.8-flash\n'
} > buddy.env.tmp
mv buddy.env.tmp buddy.env
chmod 600 buddy.env
echo "wrote buddy/buddy.env (mode 600), keys only: $(cut -d= -f1 buddy.env | tr '\n' ' ')"
