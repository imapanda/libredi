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
    "description": "Routes are added here first, then implemented in services/api (contract first): a test of the\napi service fails when its routes and this document disagree.\n\nEvery response carries an `X-Request-Id` header (it is not declared on each response, so that\ngenerated clients stay free of a header-binding runtime). A client may send its own (1 to 128 letters,\ndigits, `.`, `_`, `:` or `-`), otherwise the service generates one. A W3C `traceparent` header\nis honoured and propagated to the calls the service makes. Errors are problem details\n(RFC 9457) with the `application/problem+json` media type.\n\nAuthentication: every operation needs an API token, sent as `Authorization: Bearer <token>`,\nunless it declares `security: []`. `x-libredi-role` names the least role allowed to call it;\nroles are ordered viewer < operator < admin. A missing, unknown, expired or revoked token gets\n401; a token whose role is too low gets 403.\n",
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
    },
    {
      "name": "auth",
      "description": "API tokens and the identity of the caller."
    }
  ],
  "security": [
    {
      "bearerToken": []
    }
  ],
  "paths": {
    "/healthz": {
      "get": {
        "operationId": "getHealth",
        "security": [],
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
        "security": [],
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
        "security": [],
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
    },
    "/auth/me": {
      "get": {
        "operationId": "getCurrentToken",
        "tags": [
          "auth"
        ],
        "summary": "The token of the caller",
        "description": "Who is calling, with which role, until when.",
        "x-libredi-role": "viewer",
        "responses": {
          "200": {
            "description": "The token used for this request.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ApiToken"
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
    "/tokens": {
      "get": {
        "operationId": "listTokens",
        "tags": [
          "auth"
        ],
        "summary": "List the API tokens",
        "description": "Every token, revoked and expired ones included. Secrets are never returned.",
        "x-libredi-role": "admin",
        "responses": {
          "200": {
            "description": "The tokens, newest first.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ApiTokenList"
                }
              }
            }
          },
          "default": {
            "$ref": "#/components/responses/Problem"
          }
        }
      },
      "post": {
        "operationId": "createToken",
        "tags": [
          "auth"
        ],
        "summary": "Create an API token",
        "description": "The secret is in this response only: the service keeps a SHA-256 hash of it, so it cannot\nbe shown again. Store it at once. Creating an admin token with the bootstrap token of\n`.env` (LIBREDI_ADMIN_TOKEN) revokes the bootstrap token.\n",
        "x-libredi-role": "admin",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/NewApiToken"
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "The token, with its secret.",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/CreatedApiToken"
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
    "/tokens/{id}": {
      "delete": {
        "operationId": "revokeToken",
        "tags": [
          "auth"
        ],
        "summary": "Revoke an API token",
        "description": "The token stops working at once. Revoking a revoked token changes nothing. The last\nactive admin token cannot be revoked (409): create another admin token first.\n",
        "x-libredi-role": "admin",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "204": {
            "description": "The token is revoked."
          },
          "default": {
            "$ref": "#/components/responses/Problem"
          }
        }
      }
    }
  },
  "components": {
    "securitySchemes": {
      "bearerToken": {
        "type": "http",
        "scheme": "bearer",
        "description": "An API token, `libredi_<id>_<secret>`."
      }
    },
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
      "Role": {
        "type": "string",
        "description": "What a token may do. viewer reads, operator also acts on messages, admin also manages configuration and tokens.",
        "enum": [
          "viewer",
          "operator",
          "admin"
        ]
      },
      "ApiToken": {
        "type": "object",
        "required": [
          "id",
          "name",
          "role",
          "createdAt",
          "expiresAt",
          "revokedAt"
        ],
        "additionalProperties": false,
        "properties": {
          "id": {
            "type": "string",
            "description": "Public identifier, the part of the token after `libredi_`."
          },
          "name": {
            "type": "string",
            "description": "What the token is for."
          },
          "role": {
            "$ref": "#/components/schemas/Role"
          },
          "createdAt": {
            "type": "string",
            "format": "date-time"
          },
          "expiresAt": {
            "type": [
              "string",
              "null"
            ],
            "format": "date-time",
            "description": "When the token stops working. Tokens created through the API always have one."
          },
          "revokedAt": {
            "type": [
              "string",
              "null"
            ],
            "format": "date-time"
          }
        }
      },
      "ApiTokenList": {
        "type": "object",
        "required": [
          "items"
        ],
        "additionalProperties": false,
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/ApiToken"
            }
          }
        }
      },
      "NewApiToken": {
        "type": "object",
        "required": [
          "name",
          "role"
        ],
        "additionalProperties": false,
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100
          },
          "role": {
            "$ref": "#/components/schemas/Role"
          },
          "expiresInDays": {
            "type": "integer",
            "minimum": 1,
            "maximum": 3650,
            "default": 90,
            "description": "Lifetime of the token, 90 days unless a longer or shorter one is asked for."
          }
        }
      },
      "CreatedApiToken": {
        "type": "object",
        "required": [
          "token",
          "secret"
        ],
        "additionalProperties": false,
        "properties": {
          "token": {
            "$ref": "#/components/schemas/ApiToken"
          },
          "secret": {
            "type": "string",
            "description": "The full token, to send as a bearer token. Shown once."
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
