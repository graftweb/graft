/**
 * JSON Schema of graft.json (docs/design/01 §2.4). The package ships it as schema/graft.v1.json (build-schema.mjs),
 * served from npm by jsDelivr at its $id (MANIFEST_SCHEMA_URL).
 */
const names = { type: "array", items: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9-]*(\\.[a-zA-Z][a-zA-Z0-9-]*)*$", maxLength: 128 } } as const;
const namePatterns = { type: "array", items: { type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9-]*(\\.[a-zA-Z][a-zA-Z0-9-]*)*(\\.\\*)?$", maxLength: 128 } } as const;
const absPath = { type: "string", pattern: "^/" } as const;

export const manifestSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://cdn.jsdelivr.net/npm/@graftweb/protocol@0/schema/graft.v1.json",
  title: "Graft app manifest (graft.json)",
  type: "object",
  required: ["graft", "id", "version"],
  properties: {
    $schema: { type: "string" },
    graft: { const: 1, description: "Manifest format version." },
    id: {
      type: "string",
      pattern: "^(?!.*--)[a-z0-9][a-z0-9.-]{1,126}[a-z0-9]$",
      description: "App id: a reverse domain name or slug of a–z, 0–9, '.', '-'; no \"--\".",
    },
    version: { type: "string", description: "Semantic version.", pattern: "^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$" },
    name: { type: "string" },
    description: { type: "string" },
    icon: absPath,
    entry: { ...absPath, default: "/index.html" },
    routes: {
      type: "object",
      additionalProperties: false,
      properties: {
        mode: { enum: ["spa", "static"], default: "spa" },
        fallback: absPath,
        exclude: { type: "array", items: absPath },
        cleanUrls: { type: "boolean", default: true },
        trailingSlash: { enum: ["auto", "always", "never"], default: "auto" },
        notFound: absPath,
        rewrites: {
          type: "array",
          items: { type: "object", required: ["source", "destination"], additionalProperties: false, properties: { source: absPath, destination: absPath } },
        },
      },
    },
    headers: {
      type: "array",
      items: {
        type: "object",
        required: ["source", "headers"],
        properties: { source: absPath, headers: { type: "object", additionalProperties: { type: "string" } } },
      },
    },
    csp: { type: "object", additionalProperties: { type: "array", items: { type: "string" } } },
    permissions: {
      type: "object",
      additionalProperties: false,
      properties: {
        browser: { type: "array", items: { type: "string", pattern: "^[a-z][a-z0-9-]*$" } },
        popups: { type: "boolean", default: true },
        downloads: { type: "boolean", default: true },
        forms: { type: "boolean", default: true },
        modals: { type: "boolean", default: true },
      },
    },
    storage: {
      type: "object",
      additionalProperties: false,
      properties: {
        shared: {
          type: "array",
          items: {
            type: "object",
            required: ["name"],
            properties: { name: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9.-]*/[a-zA-Z0-9][a-zA-Z0-9._-]*$" }, access: { enum: ["r", "rw"], default: "r" } },
          },
        },
        quota: { type: ["string", "number"] },
      },
    },
    exports: { type: "object", additionalProperties: false, properties: { methods: names, events: names } },
    uses: { type: "object", additionalProperties: false, properties: { methods: namePatterns, events: namePatterns } },
    activation: { enum: ["on-open", "on-demand"], default: "on-open" },
    wakeOn: names,
    preload: { type: "boolean", default: false },
    diagnostics: {
      oneOf: [
        { type: "boolean" },
        { type: "object", additionalProperties: false, properties: { errors: { type: "boolean" }, console: { type: "boolean" }, early: { type: "boolean" } } },
      ],
    },
    instances: { type: "object", properties: { multiple: { type: "boolean", default: true } } },
    isolation: { enum: ["app", "instance"], default: "app" },
    update: { enum: ["reload", "prompt", "next-launch"], default: "prompt" },
    requires: { type: "object", properties: { graft: { type: "string" }, crossOriginIsolated: { type: "boolean", default: false } } },
    routing: {
      type: "object",
      description: "Route binding: whether a host can bind the app's routes to its own URL.",
      properties: { bindable: { type: "boolean", default: false, description: "The runtime origin inserts the history shim into the app's HTML documents." } },
    },
    extensions: {
      type: "object",
      description: "Metadata for the platforms a host is part of, by namespace (a platform's name or reverse domain name). Graft keeps it as given and does not read it.",
      propertyNames: { pattern: "^[a-z][a-z0-9-]*(\\.[a-z0-9][a-z0-9-]*)*$", maxLength: 128 },
      additionalProperties: true,
    },
  },
} as const;
