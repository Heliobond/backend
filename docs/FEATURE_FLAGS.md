# Feature flag operations

The backend starts with an empty, in-memory flag set on each process start. Keep the desired flag set in your deployment configuration and load it on each backend instance before routing traffic that depends on it. The [example flag set](../src/config/feature-flags.example.json) can serve as a starting point. The application only loads flags through runtime calls. The library also exposes `loadFlagsFromFile` and `loadFlagsFromString` for callers that explicitly load configuration.

## Admin API

Use `Authorization: Bearer <ADMIN_API_KEY>` on the following endpoints. The admin IP allowlist and rate limiter also apply.

| Method and path | Operation |
| --- | --- |
| `GET /v1/admin/flags` | List definitions and evaluate them for the request context. |
| `GET /v1/admin/flags/:name` | Evaluate one flag and return its value and reason. A missing flag returns HTTP 200 with `value: false` and `reason: "flag_not_found"`. |
| `POST /v1/admin/flags/merge` | Add flags or replace the entire definition of each named flag. Other definitions are retained. |
| `POST /v1/admin/flags/load` | Replace the entire flag set. Omitted flags are removed. An empty object clears the set. |
| `GET /v1/admin/flags/analytics` | Read evaluation totals, unique flags and identified users, per-flag enabled and disabled counts and enabled rate, and counts by reason. Also available at `/v1/admin/feature-flags/analytics`. |

Both POST endpoints take a JSON object keyed by flag name. Supply `enabled` and `rollout_percentage` (0–100) in every definition. Include any desired `env_overrides`, `depends_on`, `user_overrides`, `variants`, and `metadata` when replacing a definition.

## Create and stage

1. Implement the gated behavior with a deliberate fallback using `res.locals.isFeatureEnabled(name)` in a route or `evaluateFlag(name, context)` in application code.
2. Save and apply a definition with `enabled: false` and `rollout_percentage: 0`. For an initial staging deployment, use a development or test instance and an explicit override for that instance's `NODE_ENV`.
3. For a production canary, set `enabled: true` and start with a small `rollout_percentage`. To test with a fixed list of users first, enable the flag, keep the rollout at 0%, and set those users' `user_overrides` to `true`. Check dependencies and environment overrides before widening the rollout.

For example, from a host allowed to reach the admin API, set `API_BASE_URL` and `ADMIN_API_KEY` and apply a flag definition.

```sh
curl --fail-with-body -X POST "$API_BASE_URL/v1/admin/flags/merge" \
  -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"new-dashboard":{"enabled":false,"rollout_percentage":0,"env_overrides":{"test":{"enabled":true}}}}'
```

## Evaluate and observe

Express uses `NODE_ENV` as the evaluation environment (with `development` as the middleware fallback), and takes the user ID from `x-user-id`, then `?user_id=`. These request values select rollout cohorts. Continue to enforce authentication and authorization separately.

Evaluation stops at the first applicable rule, in this order.

1. An absent flag evaluates to false.
2. An environment override with `enabled` returns that value immediately. A percentage-only environment override immediately evaluates membership in that rollout.
3. A globally disabled flag evaluates to false.
4. All dependencies must evaluate to true. Missing and cyclic dependencies fail closed.
5. An explicit user override returns that user's configured value.
6. A rollout below 100% uses deterministic membership seeded by flag name and user ID. Anonymous requests share a cohort for the environment. A 0% rollout excludes every user at this step, and a 100% rollout enables everyone who reaches it.

For flags with a `variants` map, `evaluateVariant` and `res.locals.getFeatureVariant` select a deterministic variant from the configured values after the flag evaluates to true. Keep the variant keys and their order stable during an experiment.

Check `GET /v1/admin/flags/:name` with representative user IDs and track the analytics counts while increasing rollout. The analytics summarize up to 5,000 recent evaluations per process, including evaluations made by the admin read endpoints. They reset on restart.

## Roll back and retire

- To stop a rollout, merge a complete disabled definition with `enabled: false` and `rollout_percentage: 0`. Remove enabling environment overrides or explicitly disable them, since those overrides are evaluated first. Apply the change to deployment configuration and every running instance.
- To undo an incorrect bulk change, POST the last known good full flag set to `/v1/admin/flags/load` on every instance and restore the deployment configuration.
- To retire a flag, ship the permanent code path and remove the flag's evaluations and references in other flags' `depends_on` lists. Once all instances run that code, load a full flag set with the retired definition omitted. Until that rollout finishes, any remaining callers will evaluate an omitted flag as false.
