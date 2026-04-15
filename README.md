# Git Checker

Small Node.js poller that tracks public GitHub repos and stores events in Supabase.

## How it works (current)

- Runs every 5 minutes (`POLL_INTERVAL_MINUTES`) under PM2.
- Loads active repos from `public.repos` (`is_tracking_active = true`).
- For each GitHub repo, fetches:
  - commits (`push`)
  - releases (`release`)
  - closed PRs and keeps merged ones (`pr_merged`)
- Writes events to `public.commit_events`.
- Uses idempotent upsert on `sha` to avoid duplicates.
- Uses `repo_poll_state` to store:
  - ETags (`etag_commits`, `etag_releases`, `etag_pulls`)
  - cursors (`last_commit_sha`, `last_release_id`, `last_merged_pr_at`)
- Sends conditional requests (`If-None-Match`) and handles `304` to reduce API usage.

## Why this is enough for now

- No webhook setup required.
- No per-user token setup required (single backend GitHub token is enough).
- Simple operational model: one worker process + periodic polling.
- Duplicate-safe event ingestion.

## Improve later

- Add rate-limit aware scheduler and backoff/jitter.
- Add adaptive polling intervals (active repos faster, quiet repos slower).
- Support multi-user fanout for the same repo via a subscription table.
- Add monitoring/metrics (poll duration, API errors, events per cycle).
- Add tests for parser/cursor/ETag behavior.
