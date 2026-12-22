# Scoring Formula Engine

This document describes the configurable scoring formula engine implemented in [`src/lib/scoring-formula.ts`](src/lib/scoring-formula.ts) and exposed via [`src/routes/scoring-formulas.ts`](src/routes/scoring-formulas.ts) at `/v1/scoring/formulas`.

## Overview

The engine computes **weighted averages** using four numeric weights. Omitted weights inherit their defaults. The formula API supports configuration and A/B previews. Activation updates the stored active selection. Scheduled score publishing still uses the standard scoring implementation.

> **Persistence note:** Formulas are stored in an in-memory `Map<string, ScoringFormula>` with a single `activeFormulaId: string | null` pointer. Restarting the process clears all custom formulas and resets the active formula to `null` (default weights).

## Default Weights

```json
{
  "efficiency_weight": 1.0,
  "power_weight": 0.5,
  "forest_weight": 0.5,
  "ndvi_weight": 0.5
}
```

## Formula Syntax & Computation

Given an `IotInput` (`{ solar, satellite }`) and a formula's weights `w` (falling back to `DEFAULT_WEIGHTS` when no formula is passed), `computeScoresWithFormula` calculates:

```text
powerRatio          = solar.max_power_kw > 0 ? solar.power_output_kw / solar.max_power_kw : 0
efficiencyComponent = solar.efficiency_pct * w.efficiency_weight
powerComponent      = powerRatio * 100 * w.power_weight
forestComponent     = satellite.forest_density_pct * w.forest_weight
ndviComponent       = satellite.ndvi_score * 100 * w.ndvi_weight

credit_quality = Math.round(
  Math.max(0, Math.min(100, (efficiencyComponent + powerComponent) / (w.efficiency_weight + w.power_weight || 1)))
)

green_impact = Math.round(
  Math.max(0, Math.min(100, (forestComponent + ndviComponent) / (w.forest_weight + w.ndvi_weight || 1)))
)
```

- **Zero-denominator guard:** If both weights in a pair are `0`, the denominator falls back to `1` (`|| 1`), producing a score of `0` instead of `NaN`.
- **Bounds:** Both outputs are clamped to `[0, 100]` and rounded to the nearest integer with `Math.round`.

## Variable & Weight Reference

### Weights (`ScoringWeights`)

| Key | Type | Valid Range | Default | Contributes To |
| --- | --- | --- | --- | --- |
| `efficiency_weight` | `number` | `0` to `10` | `1.0` | `credit_quality` |
| `power_weight` | `number` | `0` to `10` | `0.5` | `credit_quality` |
| `forest_weight` | `number` | `0` to `10` | `0.5` | `green_impact` |
| `ndvi_weight` | `number` | `0` to `10` | `0.5` | `green_impact` |

### Input Variables (`IotInput`)

| Variable | Scaling in Formula | Used For |
| --- | --- | --- |
| `solar.efficiency_pct` | direct (`0–100`) | `efficiencyComponent` |
| `solar.power_output_kw` | `(power_output_kw / max_power_kw) * 100` (or `0` if `max_power_kw <= 0`) | `powerComponent` |
| `solar.max_power_kw` | denominator for `powerRatio` | `powerComponent` |
| `satellite.forest_density_pct` | direct (`0–100`) | `forestComponent` |
| `satellite.ndvi_score` | `* 100` | `ndviComponent` |

## Validation Rules & Error Responses

`validateWeights(weights)` inspects only the four known keys when they are defined (`!== undefined`). A weight fails validation if:

- `typeof v !== "number" || isNaN(v)` → `"<key> must be a number"`
- `v < 0 || v > 10` → `"<key> must be between 0 and 10"`

Additional validation/error conditions in `createFormula` and `/v1/scoring/formulas`:

| Condition | HTTP Status | Error Message |
| --- | --- | --- |
| Missing or non-string `id` (`POST /`) | `400` | `"id is required"` |
| Missing or non-string `name` (`POST /`) | `400` | `"name is required"` |
| Missing `weights` (`POST /validate`) | `400` | `"weights required"` |
| One or more invalid weights (`POST /`) | `400` | `"validation failed"` with `errors: string[]` |
| Duplicate `id` (`POST /`) | `400` | `"Formula with id \"<id>\" already exists"` |
| Unknown formula `id` (`GET /:id`, `DELETE /:id`, `POST /:id/activate`, `GET /:id/preview/:projectId`) | `404` | `"formula not found"` |

## API Endpoints (`/v1/scoring/formulas`)

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/v1/scoring/formulas` | List all formulas (newest first) and the `active` formula ID (`null` if none). |
| `POST` | `/v1/scoring/formulas/validate` | Validate a `weights` object without saving. |
| `POST` | `/v1/scoring/formulas` | Create a new formula (`active` starts as `false`). |
| `GET` | `/v1/scoring/formulas/:id` | Retrieve a single formula by ID. |
| `GET` | `/v1/scoring/formulas/:id/preview/:projectId` | A/B preview comparing `withFormula` vs. `withDefault` and their `delta`. |
| `POST` | `/v1/scoring/formulas/:id/activate` | Set a formula as active (deactivates all others). |
| `DELETE` | `/v1/scoring/formulas/:id` | Delete a formula. If it was active, `activeFormulaId` resets to `null`. |

## Activation & Rollback Behavior

- **Activation (`POST /:id/activate`):** Sets `active = false` on every stored formula, sets `active = true` on the target formula, and updates `activeFormulaId = id`.
- **Rollback:** There is no dedicated rollback endpoint. To roll back:
  1. **Switch to a previous formula:** Call `POST /v1/scoring/formulas/<previous-id>/activate`.
  2. **Revert to default weights:** Call `DELETE /v1/scoring/formulas/<active-id>`. Deleting the active formula clears `activeFormulaId` to `null`, so the formula list reports `active: null`. The preview’s default comparison always uses `DEFAULT_WEIGHTS`.

## Example Workflow

The examples use the default port, `3001`. The formula routes enforce configured IP
whitelisting and admin rate limits. When `REQUEST_SIGNING_SECRET` is configured,
include the required request-signing headers for each request. See the
[API reference](API.md#18-custom-scoring-formulas--ab-testing).

### 1. Validate weights

```bash
curl -X POST http://localhost:3001/v1/scoring/formulas/validate \
  -H "Content-Type: application/json" \
  -d '{
    "weights": {
      "efficiency_weight": 2.0,
      "power_weight": 1.0,
      "forest_weight": 0.5,
      "ndvi_weight": 0.5
    }
  }'
```

Response (`200 OK`):

```json
{ "valid": true, "errors": [] }
```

### 2. Create a custom formula

```bash
curl -X POST http://localhost:3001/v1/scoring/formulas \
  -H "Content-Type: application/json" \
  -d '{
    "id": "efficiency-focused-v1",
    "name": "Efficiency Focused v1",
    "description": "Prioritizes solar panel efficiency over raw output and vegetation metrics",
    "weights": {
      "efficiency_weight": 2.0,
      "power_weight": 1.0,
      "forest_weight": 0.5,
      "ndvi_weight": 0.5
    }
  }'
```

### 3. Preview impact on a project (A/B test)

```bash
curl http://localhost:3001/v1/scoring/formulas/efficiency-focused-v1/preview/1
```

### 4. Activate the formula

```bash
curl -X POST http://localhost:3001/v1/scoring/formulas/efficiency-focused-v1/activate
```

## Valid Example Formulas

All examples below satisfy `validateWeights` (every weight is a number in `[0, 10]`):

- **Default / Balanced**
  ```json
  { "efficiency_weight": 1.0, "power_weight": 0.5, "forest_weight": 0.5, "ndvi_weight": 0.5 }
  ```
- **Efficiency Focused**
  ```json
  { "efficiency_weight": 2.0, "power_weight": 1.0, "forest_weight": 0.5, "ndvi_weight": 0.5 }
  ```
- **Green Impact Focused**
  ```json
  { "efficiency_weight": 0.5, "power_weight": 0.5, "forest_weight": 2.0, "ndvi_weight": 1.5 }
  ```
