'use strict';

require('dotenv').config();

const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const POLL_INTERVAL_MINUTES = Number.parseInt(process.env.POLL_INTERVAL_MINUTES || '5', 10);
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables.');
  process.exit(1);
}

if (!Number.isInteger(POLL_INTERVAL_MINUTES) || POLL_INTERVAL_MINUTES <= 0) {
  console.error('POLL_INTERVAL_MINUTES must be a positive integer.');
  process.exit(1);
}

const POLL_INTERVAL_MS = POLL_INTERVAL_MINUTES * 60 * 1000;
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

let isPolling = false;

function parseGitHubRepo(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    return null;
  }

  const value = rawUrl.trim();
  const sshMatch = value.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (sshMatch) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(value);
  } catch {
    return null;
  }

  if (parsedUrl.hostname.toLowerCase() !== 'github.com') {
    return null;
  }

  const pathParts = parsedUrl.pathname
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split('/');

  if (pathParts.length < 2 || !pathParts[0] || !pathParts[1]) {
    return null;
  }

  return { owner: pathParts[0], repo: pathParts[1] };
}

async function githubRequest(path, options = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'git-checker-poller'
  };

  if (GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${GITHUB_TOKEN}`;
  }

  if (options.etag) {
    headers['If-None-Match'] = options.etag;
  }

  const response = await fetch(`https://api.github.com${path}`, { headers });
  const responseEtag = response.headers.get('etag');

  if (response.status === 304) {
    return {
      data: null,
      notModified: true,
      etag: responseEtag || options.etag || null
    };
  }

  if (!response.ok) {
    const body = await response.text();
    const truncatedBody = body.length > 300 ? `${body.slice(0, 300)}...` : body;
    throw new Error(`GitHub API request failed (${response.status}) ${path}: ${truncatedBody}`);
  }

  return {
    data: await response.json(),
    notModified: false,
    etag: responseEtag || null
  };
}

function defaultPollState(repoId) {
  return {
    repo_id: repoId,
    etag_commits: null,
    etag_releases: null,
    etag_pulls: null,
    last_commit_sha: null,
    last_release_id: null,
    last_merged_pr_at: null
  };
}

function normalizeCursorId(value) {
  if (value === null || value === undefined) {
    return null;
  }

  return String(value);
}

function toTimestampMs(value) {
  if (!value) {
    return null;
  }

  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return null;
  }

  return parsed;
}

function extractNewCommits(commits, lastCommitSha) {
  if (!Array.isArray(commits)) {
    return [];
  }

  if (!lastCommitSha) {
    return commits;
  }

  const newCommits = [];
  for (const commit of commits) {
    if (!commit || !commit.sha) {
      continue;
    }

    if (commit.sha === lastCommitSha) {
      break;
    }

    newCommits.push(commit);
  }

  return newCommits;
}

function extractNewReleases(releases, lastReleaseId) {
  if (!Array.isArray(releases)) {
    return [];
  }

  if (!lastReleaseId) {
    return releases;
  }

  const newReleases = [];
  for (const release of releases) {
    if (!release || !release.id) {
      continue;
    }

    if (normalizeCursorId(release.id) === lastReleaseId) {
      break;
    }

    newReleases.push(release);
  }

  return newReleases;
}

function extractNewMergedPulls(pulls, lastMergedPrAt) {
  if (!Array.isArray(pulls)) {
    return [];
  }

  const lastMergedPrAtMs = toTimestampMs(lastMergedPrAt);

  return pulls.filter((pull) => {
    if (!pull || !pull.id || !pull.merged_at) {
      return false;
    }

    if (lastMergedPrAtMs === null) {
      return true;
    }

    const mergedAtMs = toTimestampMs(pull.merged_at);
    return mergedAtMs !== null && mergedAtMs > lastMergedPrAtMs;
  });
}

function pickLatestCommitSha(commits, currentValue) {
  if (!Array.isArray(commits)) {
    return currentValue || null;
  }

  for (const commit of commits) {
    if (commit && commit.sha) {
      return commit.sha;
    }
  }

  return currentValue || null;
}

function pickLatestReleaseId(releases, currentValue) {
  if (!Array.isArray(releases)) {
    return currentValue || null;
  }

  for (const release of releases) {
    if (release && release.id) {
      return normalizeCursorId(release.id);
    }
  }

  return currentValue || null;
}

function pickLatestMergedPrAt(pulls, currentValue) {
  if (!Array.isArray(pulls)) {
    return currentValue || null;
  }

  let maxMs = toTimestampMs(currentValue);
  for (const pull of pulls) {
    if (!pull || !pull.merged_at) {
      continue;
    }

    const mergedAtMs = toTimestampMs(pull.merged_at);
    if (mergedAtMs === null) {
      continue;
    }

    if (maxMs === null || mergedAtMs > maxMs) {
      maxMs = mergedAtMs;
    }
  }

  if (maxMs === null) {
    return currentValue || null;
  }

  return new Date(maxMs).toISOString();
}

function buildPushEvents(commits) {
  if (!Array.isArray(commits)) {
    return [];
  }

  return commits
    .filter((commit) => commit && commit.sha)
    .map((commit) => ({
      sha: commit.sha,
      message: commit.commit?.message || null,
      author: commit.author?.login || commit.commit?.author?.name || null,
      event_type: 'push',
      timestamp: commit.commit?.author?.date || commit.commit?.committer?.date || new Date().toISOString()
    }));
}

function buildReleaseEvents(releases, repoKey) {
  if (!Array.isArray(releases)) {
    return [];
  }

  return releases
    .filter((release) => release && release.id)
    .map((release) => ({
      sha: `release:${repoKey}:${release.id}`,
      message: release.name || release.tag_name || null,
      author: release.author?.login || null,
      event_type: 'release',
      timestamp: release.published_at || release.created_at || new Date().toISOString()
    }));
}

function buildMergedPrEvents(pulls, repoKey) {
  if (!Array.isArray(pulls)) {
    return [];
  }

  return pulls
    .filter((pull) => pull && pull.id && pull.merged_at)
    .map((pull) => ({
      sha: `pr_merged:${repoKey}:${pull.id}`,
      message: pull.title || null,
      author: pull.merged_by?.login || pull.user?.login || null,
      event_type: 'pr_merged',
      timestamp: pull.merged_at
    }));
}

async function collectGitHubEvents(repoRecord, owner, repo, currentPollState) {
  const ownerPart = encodeURIComponent(owner);
  const repoPart = encodeURIComponent(repo);
  const basePath = `/repos/${ownerPart}/${repoPart}`;

  const [commitsResponse, releasesResponse, pullsResponse] = await Promise.all([
    githubRequest(`${basePath}/commits?per_page=20`, { etag: currentPollState.etag_commits }),
    githubRequest(`${basePath}/releases?per_page=10`, { etag: currentPollState.etag_releases }),
    githubRequest(`${basePath}/pulls?state=closed&sort=updated&direction=desc&per_page=30`, { etag: currentPollState.etag_pulls })
  ]);

  const commitsForEvents = commitsResponse.notModified
    ? []
    : extractNewCommits(commitsResponse.data, currentPollState.last_commit_sha);
  const releasesForEvents = releasesResponse.notModified
    ? []
    : extractNewReleases(releasesResponse.data, currentPollState.last_release_id);
  const pullsForEvents = pullsResponse.notModified
    ? []
    : extractNewMergedPulls(pullsResponse.data, currentPollState.last_merged_pr_at);

  const repoKey = `${owner}/${repo}`;
  const events = [
    ...buildPushEvents(commitsForEvents),
    ...buildReleaseEvents(releasesForEvents, repoKey),
    ...buildMergedPrEvents(pullsForEvents, repoKey)
  ];

  const mappedEvents = events.map((event) => ({
    user_id: repoRecord.user_id,
    repo_id: repoRecord.id,
    repo_url: repoRecord.url,
    sha: event.sha,
    message: event.message,
    author: event.author,
    event_type: event.event_type,
    timestamp: event.timestamp
  }));

  const nextPollState = {
    repo_id: repoRecord.id,
    etag_commits: commitsResponse.etag || currentPollState.etag_commits || null,
    etag_releases: releasesResponse.etag || currentPollState.etag_releases || null,
    etag_pulls: pullsResponse.etag || currentPollState.etag_pulls || null,
    last_commit_sha: commitsResponse.notModified
      ? currentPollState.last_commit_sha || null
      : pickLatestCommitSha(commitsResponse.data, currentPollState.last_commit_sha),
    last_release_id: releasesResponse.notModified
      ? currentPollState.last_release_id || null
      : pickLatestReleaseId(releasesResponse.data, currentPollState.last_release_id),
    last_merged_pr_at: pullsResponse.notModified
      ? currentPollState.last_merged_pr_at || null
      : pickLatestMergedPrAt(pullsResponse.data, currentPollState.last_merged_pr_at),
    updated_at: new Date().toISOString()
  };

  return { events: mappedEvents, nextPollState };
}

async function loadTrackedRepos() {
  const { data, error } = await supabase
    .from('repos')
    .select('id, user_id, url')
    .eq('is_tracking_active', true);

  if (error) {
    throw new Error(`Failed to load tracked repos: ${error.message}`);
  }

  return data || [];
}

async function loadRepoPollStates(repoIds) {
  if (!repoIds.length) {
    return new Map();
  }

  const { data, error } = await supabase
    .from('repo_poll_state')
    .select('repo_id, etag_commits, etag_releases, etag_pulls, last_commit_sha, last_release_id, last_merged_pr_at')
    .in('repo_id', repoIds);

  if (error) {
    throw new Error(`Failed to load repo poll states: ${error.message}`);
  }

  const statesByRepoId = new Map();
  for (const state of data || []) {
    statesByRepoId.set(state.repo_id, state);
  }

  return statesByRepoId;
}

async function saveEvents(events) {
  if (!events.length) {
    return;
  }

  const { error } = await supabase
    .from('commit_events')
    .upsert(events, { onConflict: 'sha', ignoreDuplicates: true });

  if (error) {
    throw new Error(`Failed to save events: ${error.message}`);
  }
}

async function saveRepoPollState(pollState) {
  const { error } = await supabase
    .from('repo_poll_state')
    .upsert(pollState, { onConflict: 'repo_id' });

  if (error) {
    throw new Error(`Failed to save repo poll state: ${error.message}`);
  }
}

async function pollOnce() {
  if (isPolling) {
    return;
  }

  isPolling = true;

  try {
    const repos = await loadTrackedRepos();
    const repoIds = repos.map((repo) => repo.id);
    const statesByRepoId = await loadRepoPollStates(repoIds);

    for (const repoRecord of repos) {
      const parsed = parseGitHubRepo(repoRecord.url);
      if (!parsed) {
        continue;
      }

      try {
        const currentPollState = statesByRepoId.get(repoRecord.id) || defaultPollState(repoRecord.id);
        const { events, nextPollState } = await collectGitHubEvents(repoRecord, parsed.owner, parsed.repo, currentPollState);
        await saveEvents(events);
        await saveRepoPollState(nextPollState);
      } catch (error) {
        console.error(`Failed processing ${repoRecord.url}: ${error.message}`);
      }
    }
  } catch (error) {
    console.error(`Poll cycle failed: ${error.message}`);
  } finally {
    isPolling = false;
  }
}

const intervalId = setInterval(pollOnce, POLL_INTERVAL_MS);
pollOnce();

function shutdown(signal) {
  clearInterval(intervalId);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});
