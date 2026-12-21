# discord-meeting-buddy

Meeting-buddy sidecar for a Discord meeting recorder. It polls the recorder's database, posts a live notes card while a meeting is recorded, and posts final notes with a transcript when recording stops. It does not record audio itself.

## Contents

- `buddy/src/`: sidecar source. It splits the raw recording into per-user tracks, converts audio, transcribes with Gemini, builds notes with a strict schema, and posts to Discord.

## Compatibility

This repository contains the sidecar source only. It does not include a recorder, and it will not run without an external recorder. The recorder is not part of this repository; the sidecar requires one that provides:

- **Database:** a PostgreSQL `Recording` table with `id`, `channelId`, `guildId`, `endedAt` and `createdAt` columns. Connection settings come from `DB_HOST`, `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB`.
- **Files:** for each recording, in `REC_DIR` (default `/data/rec`): `<id>.ogg` (raw multi-track Ogg), `<id>.ogg.info`, `<id>.ogg.data` and `<id>.ogg.users`.
- **Splitter:** an `oggsplit` binary, invoked as `oggsplit <id>.ogg <output-prefix> <track> ...`, that writes `<output-prefix><track>.ogg` for each requested track. It is found through `OGGSPLIT_BIN` (default: `oggsplit` on `PATH`). Its working directory is set with `SPLITTER_DIR` (default: the sidecar's working directory).
- **Node module:** the `pg` package, resolved from the sidecar's Node module lookup. Set `PG_MODULE` to an explicit module path to use a copy elsewhere.

Other requirements: `ffmpeg` and `ffprobe` on `PATH`, a Gemini API key (`GEMINI_API_KEY`), and a Discord bot token (`DISCORD_BOT_TOKEN`).

Replacing the recorder means providing the same database schema, file layout and splitter interface, or overriding the paths with the environment variables above.

No license is included in this repository.

## Not included

- Env files and secrets (bot tokens, API keys, database credentials).
- Recordings, transcripts, runtime state, `node_modules` and build output.
- The recorder itself.
