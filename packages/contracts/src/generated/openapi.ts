/**
 * The OpenAPI contract of the REST API, as data.
 *
 * Generated from contracts/openapi/api.yaml by src/generate-types.ts.
 * Do not edit: change the contract, then run `pnpm --filter @libredi/contracts generate`.
 * The tests fail when this file is out of date.
 */

export const openapi: { readonly [key: string]: unknown } = {
  "openapi": "3.1.1",
  "info": {
    "title": "Libredi API",
    "version": "0.0.0",
    "summary": "REST API of the Libredi EDI gateway.",
    "description": "Routes are added here first, then implemented in services/api (contract first): a test of the\napi service fails when its routes and this document disagree.\n\nEvery response carries an `X-Request-Id` header (it is not declared on each response, so that\ngenerated clients stay free of a header-binding runtime). A client may send its own (1 to 128 letters,\ndigits, `.`, `_`, `:` or `-`), otherwise the service generates one. A W3C `traceparent` header\nis honoured and propagated to the calls the service makes. Errors are problem details\n(RFC 9457) with the `application/problem+json` media type.\n",
    "license": {
      "name": "AGPL-3.0-only",
      "identifier": "AGPL-3.0-only"
    }
  },
  "servers": [
    {
      "url": "/api",
      "description": "Through the reverse proxy, which strips the /api prefix."
    }
  ],
  "tags": [
    {
      "name": "health",
      "description": "Liveness and readiness of the service."
    },
    {
      "name": "meta",
      "description": "Description of the API itself."
    }
  ],
  "paths": {
    "/healthz": {
      "get": {
        "operationId": "getHealth",
        "tags": [
          "health"
        ],
        "summary": "Liveness of the process",
        "description": "Answers 200 as long as the process is running. It never touches the database.",
        "responses": {
          "200": {
            "description": "The process is alive.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Health"
                }
              }
            }
          },
          "default": {
            "$ref": "#/components/responses/Problem"
          }
        }
      }
    },
    "/readyz": {
      "get": {
        "operationId": "getReadiness",
        "tags": [
          "health"
        ],
        "summary": "Readiness to serve requests",
        "description": "Runs every dependency check (the database first) and answers 200 when all pass, 503\notherwise. A load balancer stops routing to a replica that is not ready. Check details\nstay in the logs: the response only says which check failed.\n",
        "responses": {
          "200": {
            "description": "Every dependency is available.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Readiness"
                }
              }
            }
          },
          "503": {
            "description": "At least one dependency is unavailable.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Readiness"
                }
              }
            }
          },
          "default": {
            "$ref": "#/components/responses/Problem"
          }
        }
      }
    },
    "/openapi.json": {
      "get": {
        "operationId": "getOpenApi",
        "tags": [
          "meta"
        ],
        "summary": "This OpenAPI document",
        "description": "The contract the service implements, as JSON.",
        "responses": {
          "200": {
            "description": "The OpenAPI 3.1 document.",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object"
                }
              }
            }
          },
          "default": {
            "$ref": "#/components/responses/Problem"
          }
        }
      }
    }
  },
  "components": {
    "responses": {
      "Problem": {
        "description": "An error, as problem details.",
        "content": {
          "application/problem+json": {
            "schema": {
              "$ref": "#/components/schemas/Problem"
            }
          }
        }
      }
    },
    "schemas": {
      "Health": {
        "type": "object",
        "required": [
          "status",
          "service"
        ],
        "additionalProperties": false,
        "properties": {
          "status": {
            "type": "string",
            "const": "ok"
          },
          "service": {
            "type": "string",
            "description": "Name of the service that answered.",
            "examples": [
              "api"
            ]
          }
        }
      },
      "Readiness": {
        "type": "object",
        "required": [
          "status",
          "service",
          "checks"
        ],
        "additionalProperties": false,
        "properties": {
          "status": {
            "type": "string",
            "enum": [
              "ready",
              "not_ready"
            ]
          },
          "service": {
            "type": "string",
            "description": "Name of the service that answered.",
            "examples": [
              "api"
            ]
          },
          "checks": {
            "type": "object",
            "description": "Result of each dependency check, by name.",
            "additionalProperties": {
              "type": "string",
              "enum": [
                "ok",
                "failed"
              ]
            },
            "examples": [
              {
                "database": "ok"
              }
            ]
          }
        }
      },
      "Problem": {
        "description": "Problem details for HTTP APIs (RFC 9457).",
        "type": "object",
        "required": [
          "type",
          "title",
          "status"
        ],
        "properties": {
          "type": {
            "type": "string",
            "description": "URI reference that identifies the problem type.",
            "default": "about:blank"
          },
          "title": {
            "type": "string"
          },
          "status": {
            "type": "integer",
            "minimum": 400,
            "maximum": 599
          },
          "detail": {
            "type": "string"
          },
          "instance": {
            "type": "string"
          },
          "requestId": {
            "type": "string",
            "description": "Identifier of the request, as in the X-Request-Id header."
          },
          "errors": {
            "type": "array",
            "description": "Each part of the request that does not match the schema (status 400).",
            "items": {
              "type": "object",
              "required": [
                "location",
                "message"
              ],
              "additionalProperties": false,
              "properties": {
                "location": {
                  "type": "string",
                  "enum": [
                    "body",
                    "querystring",
                    "params",
                    "headers"
                  ]
                },
                "path": {
                  "type": "string",
                  "description": "JSON Pointer to the offending value."
                },
                "message": {
                  "type": "string"
                }
              }
            }
          }
        }
      }
    }
  }
};
