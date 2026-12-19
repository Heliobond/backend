# Custom Field Deletion API

## Overview

This document describes the explicit deletion operation for custom project metadata keys, addressing the limitation where clients could only add or replace keys but not remove obsolete ones.

## Problem Statement

Previously, custom fields in project metadata used merge semantics on PATCH operations. While this allowed adding and updating keys, there was no way to delete a specific custom field key without replacing the entire metadata object with PUT.

Additionally, `null` is rejected as a scalar value in custom fields, so it cannot be used as a deletion marker.

## Solution

We've introduced a `custom_delete` field in PATCH requests that accepts an array of string keys to delete.

### API Usage

#### Deleting Custom Fields

```json
PATCH /v1/metadata/:id
{
  "custom_delete": ["obsolete_field", "old_key"]
}
```

#### Deleting and Adding Simultaneously

```json
PATCH /v1/metadata/:id
{
  "custom_delete": ["old_field"],
  "custom": {
    "new_field": "new_value"
  }
}
```

## Semantics

1. **Order of Operations**: Deletions are applied before additions/updates
2. **Non-existent Keys**: Silently ignored (idempotent)
3. **Validation**: Atomic - if validation fails, no changes are applied
4. **Limits**: Final result must respect MAX_CUSTOM_FIELDS (50) and MAX_CUSTOM_SERIALIZED_BYTES (8KB)

## Validation Rules

The `custom_delete` field must be:
- An array of strings
- Each string must be non-empty after trimming
- Not an object, string, or other type

Invalid requests return `400 Bad Request` with descriptive error messages.

## Examples

### Delete a Single Field

**Before:**
```json
{
  "custom": {
    "warranty_years": 25,
    "certified": true,
    "inverter": "SMA"
  }
}
```

**Request:**
```json
PATCH /v1/metadata/1
{
  "custom_delete": ["certified"]
}
```

**After:**
```json
{
  "custom": {
    "warranty_years": 25,
    "inverter": "SMA"
  }
}
```

### Delete Multiple Fields

**Request:**
```json
PATCH /v1/metadata/1
{
  "custom_delete": ["warranty_years", "certified"]
}
```

**After:**
```json
{
  "custom": {
    "inverter": "SMA"
  }
}
```

### Replace a Field Value

**Request:**
```json
PATCH /v1/metadata/1
{
  "custom_delete": ["old_inverter"],
  "custom": {
    "inverter": "Fronius"
  }
}
```

This deletes `old_inverter` and adds/updates `inverter`.

## Error Handling

### Invalid Type

```json
{
  "custom_delete": "not_an_array"
}
```
**Response:** `400` - "custom_delete must be an array of strings"

### Non-String Elements

```json
{
  "custom_delete": ["valid", 123, null]
}
```
**Response:** `400` - "custom_delete must contain only string keys"

### Empty Strings

```json
{
  "custom_delete": ["valid", ""]
}
```
**Response:** `400` - "custom_delete keys must be non-empty strings"

### Exceeding Limits After Operations

```json
// Assuming 50 fields already exist
{
  "custom_delete": ["field1"],
  "custom": {
    "new1": 1,
    "new2": 2
  }
}
```
**Response:** `400` - "custom must contain no more than 50 fields"

## PUT Behavior

The `custom_delete` field is **ignored** in PUT requests because PUT uses replacement semantics. To remove fields with PUT, simply omit them from the new payload.

## Implementation Notes

- Deletions are processed in `updateMetadata()` function only
- Validation occurs in this order:
  1. Validate `custom_delete` array structure
  2. Validate incoming `custom` fields
  3. Apply deletions to existing fields
  4. Merge in new/updated fields
  5. Validate final result against limits
- All validations are atomic - partial updates never occur

## Acceptance Criteria

✅ Deleting one key preserves all unrelated custom fields  
✅ Invalid deletion requests fail atomically  
✅ PUT replacement semantics remain clear (custom_delete ignored)  
✅ Validation ensures field count and size limits  
✅ Non-existent keys handled gracefully  
✅ Simultaneous delete and add operations work correctly
