const errorResponse = (description: string) => ({
  description,
  content: {
    "application/json": {
      schema: { $ref: "#/components/schemas/Error" },
    },
  },
});

export const openApiSpec = {
  openapi: "3.0.3",
  info: {
    title: "Heliobond Backend API",
    version: "1.0.0",
    description:
      "REST API for the Heliobond impact-investment platform. " +
      "All endpoints are available under `/v1`. The unversioned paths " +
      "(`/api/...`) are deprecated and will be removed after 2027-01-01.",
  },
  servers: [
    { url: "/v1", description: "Current (v1)" },
    { url: "/api", description: "Deprecated — use /v1" },
  ],
  components: {
    securitySchemes: {
      AdminBearerAuth: {
        type: "http" as const,
        scheme: "bearer",
        description: "Bearer token authentication with ADMIN_API_KEY for admin endpoints.",
      },
      ApiKeyAuth: {
        type: "apiKey" as const,
        in: "header",
        name: "X-API-Key",
        description: "API key authentication for public and consumer endpoints.",
      },
      UserId: {
        type: "apiKey" as const,
        in: "header",
        name: "X-User-Id",
        description: "Required for admin and role-management endpoints.",
      },
      WalletAddress: {
        type: "apiKey" as const,
        in: "header",
        name: "x-wallet-address",
        description:
          "Stellar account (G...) authenticating the creator. When WALLET_AUTH_REQUIRE_SIGNATURE=true, also send x-wallet-signature and x-wallet-timestamp.",
      },
    },
    schemas: {
      Error: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["code", "message"],
            properties: {
              code: { type: "string" },
              message: { type: "string" },
            },
          },
        },
      },
      Project: {
        type: "object",
        properties: {
          id: { type: "integer" },
          name: { type: "string" },
          credit_quality: { type: "number" },
          green_impact: { type: "number" },
          power_output_kw: { type: "number" },
          efficiency_pct: { type: "number" },
          forest_density_pct: { type: "number" },
          ndvi_score: { type: "number" },
          timestamp: { type: "integer" },
        },
      },
      ProjectDetail: {
        type: "object",
        properties: {
          power_output_kw: { type: "number" },
          efficiency_pct: { type: "number" },
          forest_density_pct: { type: "number" },
          ndvi_score: { type: "number" },
          timestamp: { type: "integer" },
          funding: { type: "number" },
        },
      },
      ProjectWithDetail: {
        type: "object",
        required: ["project", "detail", "verifiedMetadata"],
        properties: {
          project: { $ref: "#/components/schemas/Project" },
          detail: { $ref: "#/components/schemas/ProjectDetail" },
          verifiedMetadata: {
            type: "boolean",
            description: "Whether the backend holds metadata for the project.",
          },
        },
      },
      PaginatedProjectsResponse: {
        type: "object",
        required: ["projects", "total", "page", "pageSize", "hasMore"],
        properties: {
          projects: { type: "array", items: { $ref: "#/components/schemas/Project" } },
          total: { type: "integer" },
          filtered_total: { type: "integer" },
          page: { type: "integer" },
          pageSize: { type: "integer" },
          hasMore: { type: "boolean" },
          cursor: {
            type: "integer",
            description: "Legacy cursor alias: next offset when another page follows.",
          },
        },
      },
      ScoreHistory: {
        type: "object",
        properties: {
          project_id: { type: "integer" },
          credit_quality: { type: "number" },
          green_impact: { type: "number" },
          recorded_at: { type: "integer", description: "Unix ms timestamp" },
        },
      },
      Trend: {
        type: "object",
        properties: {
          trend: { type: "string", enum: ["improving", "declining", "stable"] },
          net_delta: { type: "number" },
          data_points: { type: "integer" },
        },
      },
      BatchJob: {
        type: "object",
        properties: {
          id: { type: "string" },
          status: { type: "string", enum: ["pending", "running", "done", "failed"] },
          total: { type: "integer" },
          completed: { type: "integer" },
          failed: { type: "integer" },
          started_at: { type: "integer" },
          finished_at: { type: "integer", nullable: true },
        },
      },
      Role: {
        type: "object",
        properties: {
          userId: { type: "string" },
          role: { type: "string", enum: ["admin", "operator", "viewer"] },
        },
      },
      Webhook: {
        type: "object",
        properties: {
          id: { type: "string" },
          url: { type: "string" },
          secret: { type: "string" },
        },
      },
      CreatorApplication: {
        type: "object",
        properties: {
          id: { type: "string" },
          wallet: { type: "string" },
          status: {
            type: "string",
            enum: ["submitted", "in_review", "approved", "rejected"],
          },
          metadata: {
            type: "object",
            description:
              "Validated against src/schemas/creator-application.schema.json (name, location, capacity_kw, documents).",
          },
          metadata_hash: { type: "string", nullable: true },
          metadata_uri: { type: "string", nullable: true },
          project_id: { type: "integer", nullable: true },
          whitelist_status: {
            type: "string",
            enum: ["unconfirmed", "confirmed"],
          },
          whitelist_confirmed: { type: "boolean" },
          whitelist_confirmed_at: { type: "string", nullable: true },
          whitelist_tx_hash: { type: "string", nullable: true },
          ready_for_registration: { type: "boolean" },
        },
      },
      OnboardingTxPreparation: {
        type: "object",
        properties: {
          prepared: { type: "boolean" },
          simulation_required: { type: "boolean" },
          resource_assembly_required: { type: "boolean" },
          authorization_required: { type: "boolean" },
          signing_required: { type: "boolean" },
          steps: {
            type: "array",
            items: { type: "string" },
          },
          instructions: { type: "string" },
        },
      },
    },
  },
  paths: {
    "/iot/solar/{projectId}": {
      get: {
        summary: "Get solar data for a project",
        tags: ["IoT"],
        parameters: [
          { name: "projectId", in: "path", required: true, schema: { type: "integer" } },
        ],
        responses: {
          200: { description: "Solar metrics" },
          400: errorResponse("Bad request"),
          404: errorResponse("Project not found"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/iot/satellite/{projectId}": {
      get: {
        summary: "Get satellite data for a project",
        tags: ["IoT"],
        parameters: [
          { name: "projectId", in: "path", required: true, schema: { type: "integer" } },
        ],
        responses: {
          200: { description: "Satellite metrics" },
          400: errorResponse("Bad request"),
          404: errorResponse("Project not found"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/projects": {
      get: {
        summary: "List all projects",
        description:
          "Paginated list using the frontend's `page`/`pageSize` contract. `limit` is an alias for `pageSize`; `cursor` is a legacy offset alias that still works.",
        tags: ["Projects"],
        parameters: [
          {
            name: "page",
            in: "query",
            schema: { type: "integer", minimum: 1, default: 1 },
            description: "1-based page number",
          },
          {
            name: "pageSize",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 100, default: 10 },
            description: "Items per page (max 100)",
          },
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 100, default: 10 },
            description: "Alias for pageSize",
          },
          {
            name: "cursor",
            in: "query",
            schema: { type: "integer", minimum: 0 },
            description: "Legacy offset cursor; applied as an offset when present",
          },
          { name: "min_score", in: "query", schema: { type: "number" } },
          { name: "max_score", in: "query", schema: { type: "number" } },
          { name: "min_date", in: "query", schema: { type: "number" } },
          { name: "max_date", in: "query", schema: { type: "number" } },
          {
            name: "sort_by",
            in: "query",
            schema: {
              type: "string",
              enum: [
                "id",
                "credit_quality",
                "green_impact",
                "power_output_kw",
                "efficiency_pct",
                "forest_density_pct",
                "ndvi_score",
                "timestamp",
              ],
              default: "id",
            },
          },
          {
            name: "sort_order",
            in: "query",
            schema: { type: "string", enum: ["asc", "desc"], default: "asc" },
          },
        ],
        responses: {
          200: {
            description: "Paginated projects",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/PaginatedProjectsResponse" },
              },
            },
          },
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/projects/{id}": {
      get: {
        summary: "Get a single project",
        description:
          "Nested project/detail/verifiedMetadata response matching the frontend's `ProjectWithDetail` shape. Unknown or deleted ids return 404.",
        tags: ["Projects"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
        responses: {
          200: {
            description: "Project with detail",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ProjectWithDetail" },
              },
            },
          },
          400: errorResponse("Bad request"),
          404: errorResponse("Project not found"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/projects/{id}/history": {
      get: {
        summary: "Score history for a project",
        tags: ["History"],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "integer" } },
          {
            name: "from",
            in: "query",
            schema: { type: "integer" },
            description: "Start timestamp (ms)",
          },
          {
            name: "to",
            in: "query",
            schema: { type: "integer" },
            description: "End timestamp (ms)",
          },
          { name: "format", in: "query", schema: { type: "string", enum: ["json", "csv"] } },
        ],
        responses: {
          200: { description: "Score history entries or CSV download" },
          400: errorResponse("Bad request"),
          404: errorResponse("Project not found"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/projects/{id}/history/trend": {
      get: {
        summary: "Score trend for a project",
        tags: ["History"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
        responses: {
          200: {
            description: "Trend result",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Trend" } } },
          },
          400: errorResponse("Bad request"),
          404: errorResponse("Project not found"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/projects/{id}/price-history": {
      get: {
        summary: "Price and yield chart series for a project (#769)",
        description:
          "Returns `PricePoint[]` = `{date, price, yield?}` for the project's chart. Values are derived from the on-chain `get_score_history` timestamps and the current `get_interest_rate`. `yield` is `rate_bps / 100`; `price` is `100 / (1 + yield/100)` (one-period present value). See API.md for the full formula.",
        tags: ["History"],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "integer" } },
          {
            name: "from",
            in: "query",
            schema: { type: "integer" },
            description: "Start timestamp (unix ms)",
          },
          {
            name: "to",
            in: "query",
            schema: { type: "integer" },
            description: "End timestamp (unix ms)",
          },
          {
            name: "interval",
            in: "query",
            schema: { type: "string", enum: ["day", "week"], default: "day" },
            description: "Bucket size for the series",
          },
        ],
        responses: {
          200: {
            description: "PricePoint series in ascending date order",
            content: {
              "application/json": {
                example: {
                  project_id: 27,
                  interval: "day",
                  count: 3,
                  points: [
                    { date: "2026-09-28", price: 96.15, yield: 4 },
                    { date: "2026-09-29", price: 96.15, yield: 4 },
                    { date: "2026-09-30", price: 96.15, yield: 4 },
                  ],
                },
              },
            },
          },
          400: {
            description: "Invalid range or interval",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
          404: {
            description: "Unknown or archived project",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
          },
        },
      },
    },
    "/portfolio/{address}": {
      get: {
        summary: "Get portfolio summary",
        tags: ["Portfolio"],
        security: [{ ApiKeyAuth: [] }],
        parameters: [
          {
            name: "address",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Stellar account (G...) or contract (C...) strkey",
          },
          {
            name: "cursor",
            in: "query",
            schema: { type: "string" },
            description: "Pagination cursor from a previous response's next_cursor",
          },
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 200 },
            description: "Maximum number of events to return (1-200)",
          },
        ],
        responses: {
          200: { description: "Portfolio metrics" },
          400: errorResponse("Invalid address or pagination parameters"),
          401: errorResponse("Unauthorized"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/admin/update-scores": {
      post: {
        summary: "Trigger a manual score update",
        tags: ["Admin"],
        security: [{ UserId: [] }],
        responses: {
          200: { description: "Score updated" },
          400: errorResponse("Bad request"),
          401: errorResponse("Unauthorized"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/admin/batch/score-update": {
      post: {
        summary: "Enqueue a batch score-update job",
        tags: ["Admin", "Batch"],
        security: [{ UserId: [] }],
        responses: {
          202: {
            description: "Job accepted",
            content: { "application/json": { schema: { $ref: "#/components/schemas/BatchJob" } } },
          },
          400: errorResponse("Bad request"),
          401: errorResponse("Unauthorized"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/admin/batch/{batchId}/status": {
      get: {
        summary: "Get batch job status",
        tags: ["Admin", "Batch"],
        security: [{ UserId: [] }],
        parameters: [{ name: "batchId", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Job status",
            content: { "application/json": { schema: { $ref: "#/components/schemas/BatchJob" } } },
          },
          401: errorResponse("Unauthorized"),
          404: errorResponse("Job not found"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/roles": {
      get: {
        summary: "List all role assignments",
        tags: ["Roles"],
        security: [{ UserId: [] }],
        responses: {
          200: { description: "Array of role entries" },
          401: errorResponse("Unauthorized"),
          403: errorResponse("Forbidden"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
      post: {
        summary: "Assign a role to a user",
        tags: ["Roles"],
        security: [{ UserId: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/Role" },
            },
          },
        },
        responses: {
          201: { description: "Role assigned" },
          400: errorResponse("Invalid role"),
          401: errorResponse("Unauthorized"),
          403: errorResponse("Insufficient permissions"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/roles/{userId}": {
      delete: {
        summary: "Remove a role from a user",
        tags: ["Roles"],
        security: [{ UserId: [] }],
        parameters: [{ name: "userId", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Role removed" },
          401: errorResponse("Unauthorized"),
          403: errorResponse("Forbidden"),
          404: errorResponse("User not found"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/webhooks": {
      get: {
        summary: "List registered webhooks",
        tags: ["Webhooks"],
        security: [{ UserId: [] }],
        responses: {
          200: { description: "Array of webhook configs" },
          401: errorResponse("Unauthorized"),
          403: errorResponse("Forbidden"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
      post: {
        summary: "Register a new webhook",
        tags: ["Webhooks"],
        security: [{ UserId: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["url", "secret"],
                properties: {
                  url: { type: "string" },
                  secret: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: "Webhook registered",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Webhook" } } },
          },
          400: errorResponse("Bad request"),
          401: errorResponse("Unauthorized"),
          403: errorResponse("Forbidden"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/webhooks/{id}": {
      get: {
        summary: "Get a webhook by ID",
        tags: ["Webhooks"],
        security: [{ UserId: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Webhook config" },
          401: errorResponse("Unauthorized"),
          404: errorResponse("Webhook not found"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
      delete: {
        summary: "Remove a webhook",
        tags: ["Webhooks"],
        security: [{ UserId: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Webhook removed" },
          401: errorResponse("Unauthorized"),
          404: errorResponse("Webhook not found"),
          429: errorResponse("Too many requests"),
          500: errorResponse("Internal server error"),
        },
      },
    },
    "/creators/applications": {
      get: {
        summary: "List applications owned by the authenticated wallet",
        tags: ["Creators"],
        security: [{ WalletAddress: [] }],
        parameters: [
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
          },
          { name: "offset", in: "query", schema: { type: "integer", minimum: 0, default: 0 } },
        ],
        responses: {
          200: {
            description: "Wallet-owned applications and pagination metadata",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["applications", "total", "offset", "limit", "hasMore"],
                  properties: {
                    applications: {
                      type: "array",
                      items: { $ref: "#/components/schemas/CreatorApplication" },
                    },
                    total: { type: "integer" },
                    offset: { type: "integer" },
                    limit: { type: "integer" },
                    hasMore: { type: "boolean" },
                  },
                },
              },
            },
          },
          401: { description: "Wallet authentication required" },
        },
      },
      post: {
        summary: "Submit a creator application",
        tags: ["Creators"],
        security: [{ WalletAddress: [] }],
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: false,
            schema: { type: "string", minLength: 1, maxLength: 255 },
            description:
              "Optional wallet-scoped idempotency key for safely retrying application submissions (#1002).",
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name", "location", "capacity_kw", "documents"],
                properties: {
                  name: { type: "string" },
                  location: { type: "string" },
                  capacity_kw: { type: "number" },
                  documents: {
                    type: "array",
                    items: { type: "string" },
                    description: "ipfs://, https:// or ar:// URIs only.",
                  },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description:
              "Idempotent replay returning the existing application for the same wallet, key, and payload",
            headers: {
              "Idempotent-Replayed": {
                description: "Present on a successful replay",
                schema: { type: "string", enum: ["true"] },
              },
            },
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/CreatorApplication" } },
            },
          },
          201: {
            description: "Application submitted",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/CreatorApplication" } },
            },
          },
          400: { description: "Invalid metadata, document URI, or idempotency key" },
          401: { description: "Missing or invalid wallet authentication" },
          409: { description: "Idempotency key already used with different application metadata" },
        },
      },
    },
    "/creators/applications/{id}": {
      get: {
        summary: "Get creator application by id (#1004)",
        tags: ["Creators"],
        security: [{ WalletAddress: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Application details including registration readiness",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/CreatorApplication" } },
            },
          },
          403: { description: "Application belongs to another wallet" },
          404: { description: "Not found" },
        },
      },
    },
    "/creators/applications/{id}/reconcile-whitelist": {
      post: {
        summary: "Reconcile creator application whitelist status against registry (#1004)",
        tags: ["Creators"],
        security: [{ WalletAddress: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Reconciled application",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/CreatorApplication" } },
            },
          },
          403: { description: "Application belongs to another wallet" },
          404: { description: "Not found" },
        },
      },
    },
    "/creators/applications/{id}/create-project-tx": {
      get: {
        summary: "Build an unsigned create_project transaction (#771)",
        tags: ["Creators"],
        security: [{ WalletAddress: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "sequence", in: "query", schema: { type: "string" } },
          {
            name: "maturity_date",
            in: "query",
            description:
              "Unix seconds as a decimal u64 (0..18446744073709551615). Values are carried exactly; out-of-range or non-integer values return 400.",
            schema: { type: "string", pattern: "^[0-9]+$" },
          },
        ],
        responses: {
          200: {
            description: "Unsigned create_project XDR and preparation contract (#1005)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    application_id: { type: "string" },
                    project_id: { type: "integer", nullable: true },
                    metadata_hash: { type: "string" },
                    metadata_uri: { type: "string" },
                    maturity_date: {
                      type: "string",
                      pattern: "^[0-9]+$",
                      description: "Exact decimal u64 echo of the encoded maturity_date",
                    },
                    unsigned_xdr: { type: "string" },
                    signed: { type: "boolean" },
                    prepared: { type: "boolean" },
                    preparation: { $ref: "#/components/schemas/OnboardingTxPreparation" },
                  },
                },
              },
            },
          },
          403: { description: "Application belongs to another wallet" },
          409: { description: "Application is not approved yet" },
        },
      },
    },
    "/admin/creators/applications/{id}": {
      get: {
        summary: "Get a creator application",
        tags: ["Admin", "Creators"],
        security: [{ UserId: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Application",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/CreatorApplication" } },
            },
          },
          404: { description: "Not found" },
        },
      },
      patch: {
        summary: "Advance the creator application review workflow",
        tags: ["Admin", "Creators"],
        security: [{ UserId: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["status"],
                properties: {
                  status: { type: "string", enum: ["in_review", "approved", "rejected"] },
                  actor: { type: "string" },
                  note: { type: "string" },
                  whitelister: {
                    type: "string",
                    description:
                      "Whitelister G... address; when set the response includes the unsigned set_whitelist XDR.",
                  },
                  whitelister_sequence: { type: "string" },
                  whitelist_valid_until: {
                    type: "string",
                    pattern: "^[0-9]+$",
                    description:
                      "set_whitelist valid_until (unix seconds, u64). Omitted or 0 = permanent whitelist.",
                  },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description:
              "Updated application; includes set_whitelist_tx and set_whitelist_valid_until on approval when a whitelister is supplied",
          },
          400: { description: "Invalid transition or input" },
          404: { description: "Not found" },
          409: {
            description:
              "Another review changed the application while this one was in progress; nothing was applied",
          },
          503: {
            description: "Metadata pinning was unavailable or cancelled; the review can be retried",
          },
          504: { description: "Metadata pinning timed out; the review can be retried" },
        },
      },
    },
    "/admin/creators/applications/{id}/confirm-whitelist": {
      post: {
        summary: "Confirm on-chain whitelisting for an application (#1004)",
        tags: ["Admin", "Creators"],
        security: [{ UserId: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  tx_hash: { type: "string" },
                  actor: { type: "string" },
                  note: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Application with confirmed whitelist and updated registration readiness",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/CreatorApplication" } },
            },
          },
          404: { description: "Not found" },
        },
      },
    },
    "/admin/creators/applications/{id}/reconcile-whitelist": {
      post: {
        summary:
          "Reconcile application whitelisting status against on-chain registry state (#1004)",
        tags: ["Admin", "Creators"],
        security: [{ UserId: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Reconciled application",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/CreatorApplication" } },
            },
          },
          404: { description: "Not found" },
        },
      },
    },
  },
};
