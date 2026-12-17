# Deployment

How the backend gets built, what it is allowed to consume at runtime, and how it
reaches staging and production.

Database connections to staging and production use TLS with certificate
validation. The CA certificate is supplied via the `DATABASE_CA` environment
variable; `rejectUnauthorized` is never disabled.

## Resource requirements

The service is a single Node process: an Express API plus a `node-cron` polling
loop that talks to Stellar RPC. Both the polling loop and the RPC client hold
buffers that grow with the number of tracked projects, so the container declares
hard limits. Without them a leak or a runaway loop can consume the whole host
and take neighbouring services down with it.

| Resource     | Limit    | Reservation | Where it is set                    |
| ------------ | -------- | ----------- | ---------------------------------- |
| Memory       | 512 MB   | 256 MB      | `docker-compose.yml`               |
| CPU          | 0.5 core | 0.25 core   | `docker-compose.yml`               |
| V8 heap      | 384 MB   | n/a         | `NODE_OPTIONS` in the `Dockerfile` |

### Why the heap ceiling is lower than the memory limit

`--max-old-space-size=384` sits ~128 MB below the 512 MB container limit. That
gap covers the Node binary, the C++ heap, native buffers and thread stacks —
things V8 does not count against old space.

The point is which failure you get. If V8 is allowed to grow past the container
limit, the kernel OOM killer sends SIGKILL and you get nothing: no stack, no log
line, just a restart. With the ceiling set below the limit, V8 throws
`JavaScript heap out of memory` first and you get a stack trace pointing at what
was allocating.

### Running with the limits

`deploy.resources` is honoured by Compose v2 outside swarm mode, so the normal
path already applies them:

```bash
docker compose up -d
```

For a bare `docker run`, pass them explicitly:

```bash
docker run --memory=512m --cpus=0.5 \
  -e NODE_OPTIONS=--max-old-space-size=384 \
  -p 3001:3001 --env-file .env \
  ghcr.io/<owner>/backend:latest
```

Verify what the running container actually got:

```bash
docker stats --no-stream
docker inspect <container> --format '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}}'
```

### Tuning

Raise the limits together, keeping roughly the same gap. Doubling memory to
1 GB means `--max-old-space-size=768`. Raising only the container limit wastes
the extra headroom, since V8 will not grow into it. Raising only the heap
ceiling reintroduces the SIGKILL failure mode.

If the process is being killed at 512 MB under normal load, look at the polling
loop's per-cycle allocations before increasing the ceiling.

## CI/CD pipeline

The backend runs these workflows:

| Workflow      | Trigger                           | Does                          |
| ------------- | --------------------------------- | ----------------------------- |
| `ci.yml`      | push to `main`, PRs to `main`     | build, test, dependency audit |
| `release.yml` | called by CI after validation on a `main` push, or manually dispatched | git tag, GitHub release notes |
| `deploy.yml`  | push to `main`, release, tag `v*` | build image, push, deploy     |
| `load-test.yml` | schedule (`0 2 * * *`) & manual dispatch | k6 load testing scenarios |
| `security-audit.yml` | schedule (`0 6 * * 1`) & manual dispatch | dependency audit, code scan, secret detection, license compliance |

### What triggers which environment

| Event                                  | Environment |
| -------------------------------------- | ----------- |
| Push to `main` (including a merged PR) | staging     |
| Published GitHub release               | production  |
| Tag matching `v*`                      | production  |
| `repository_dispatch` type `deploy`    | production  |
| Manual `workflow_dispatch`             | your choice |

Both automatic and manual releases dispatch `deploy` with the release commit
SHA, so the production build uses the published commit even if `main` advances.
The backend package stays private. Automatic releases create GitHub releases and
Git tags, while the API client publishes separately to GitHub Packages.

Use Node 24 to run `bash scripts/release-dry-run.sh` locally. CI runs the same
check on pull requests. It loads the configured plugins from the pinned
semantic-release distribution and exercises commit analysis and release notes
against a temporary Git repository. GitHub publishing credentials are required
only in the release job.

### Deployment quality gate

For every trigger, a read-only job builds, lints, and tests the exact commit
selected for deployment. The job must pass before an image can be pushed to
GHCR. The deployment job requires the image build to succeed, so a failed or
cancelled validation prevents a rollout to either environment.

### Image registry

Images go to GitHub Container Registry at
`ghcr.io/<owner>/backend`, authenticated with the built-in `GITHUB_TOKEN` — no
extra registry secret needed. Tags produced per build:

- `main` — the branch build
- `sha-<full-sha>` — immutable, one per commit
- `1.2.3`, `1.2` — on semver tags
- `latest` — default branch only

Deployments reference the image **by digest**, not by tag, so the environment
runs exactly the image the workflow built even if a tag is later moved.

### Deployment status in PRs

`deploy.yml` opens a GitHub Deployment before rolling out and closes it with
`success` or `failure` afterwards. Because the deployment is attached to the
merge commit, the result appears on the merged PR and in the repository's
Environments view, with a link back to the workflow run.

### Configuration

| Secret / variable | Required | Purpose                              |
| ----------------- | -------- | ------------------------------------ |
| `GITHUB_TOKEN`    | built-in | GHCR push and deployment status      |
| `DEPLOY_HOOK_URL` | yes      | Endpoint told to pull the new digest |
| `DATABASE_CA`     | yes      | CA certificate for Postgres TLS; required in staging and production |

`DEPLOY_HOOK_URL` is whatever the hosting platform exposes — a Render or Railway
deploy hook, a Fly webhook, or a self-hosted endpoint. It receives:

```json
{ "image": "ghcr.io/<owner>/backend@sha256:...", "environment": "staging" }
```

Set it per environment under **Settings → Environments → staging / production**
so staging and production can point at different hosts.

If `DEPLOY_HOOK_URL` is unset the workflow still builds and publishes the image,
logs a warning, and marks the deployment successful — useful before hosting is
wired up. Set it once the target exists, or the pipeline will silently stop
short of an actual rollout.

### Rollback

Deployments are pinned to digests, so rolling back means pointing the hook at an
earlier one:

```bash
docker buildx imagetools inspect ghcr.io/<owner>/backend:latest
gh workflow run deploy.yml -f environment=production
```

To redeploy a specific past commit, re-run that commit's `deploy.yml` run from
the Actions tab.

## Related

- [SETUP.md](SETUP.md) — local development setup
- `Dockerfile` — build stages and the heap ceiling
- `docker-compose.yml` — resource limits and service wiring

Set `DATABASE_CA` to the inline CA certificate string for SSL database connections.