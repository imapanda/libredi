/**
 * The JSON Schemas of the canonical documents, version 1, as data.
 *
 * Generated from contracts/canonical/v1/*.schema.json by src/generate-types.ts.
 * Do not edit: change the contract, then run `pnpm --filter @libredi/contracts generate`.
 * The tests fail when this file is out of date.
 */

export const canonicalSchemas: {
  readonly common: { readonly [key: string]: unknown };
  readonly documents: { readonly [documentType: string]: { readonly [key: string]: unknown } };
} = {
  "common": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/common.schema.json",
    "title": "Canonical documents, shared definitions (version 1)",
    "description": "Building blocks shared by the order, order response, despatch advice and invoice schemas. Not a document by itself.",
    "$defs": {
      "decimal": {
        "title": "Decimal",
        "description": "A decimal number written as text, so that no digit is lost: no exponent, no thousands separator, a point as decimal mark, and at most 32 characters. Compare values as numbers: 5.5 and 5.50 are the same rate.",
        "type": "string",
        "maxLength": 32,
        "pattern": "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$",
        "examples": [
          "12",
          "2.50"
        ]
      },
      "unsignedDecimal": {
        "title": "UnsignedDecimal",
        "description": "A decimal that cannot be negative: a price, a rate, the amount of a discount or a charge. At most 32 characters.",
        "type": "string",
        "maxLength": 32,
        "pattern": "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"
      },
      "documentFunction": {
        "title": "DocumentFunction",
        "description": "Whether a document is the first one, replaces an earlier one with the same number or cancels it. Absent means original.",
        "enum": [
          "original",
          "replacement",
          "cancellation"
        ]
      },
      "gln": {
        "title": "Gln",
        "description": "Global Location Number, 13 digits. Its check digit is not verified: a wrong one is for the partner to correct, not a reason to stop its message.",
        "type": "string",
        "pattern": "^[0-9]{13}$"
      },
      "gtin": {
        "title": "Gtin",
        "description": "Global Trade Item Number: 8, 12, 13 or 14 digits. Its check digit is not verified.",
        "type": "string",
        "pattern": "^([0-9]{8}|[0-9]{12,14})$"
      },
      "sscc": {
        "title": "Sscc",
        "description": "Serial Shipping Container Code, 18 digits. Its check digit is not verified.",
        "type": "string",
        "pattern": "^[0-9]{18}$"
      },
      "currency": {
        "title": "CurrencyCode",
        "description": "A currency: three upper-case letters (ISO 4217). The code list is not part of this schema.",
        "type": "string",
        "pattern": "^[A-Z]{3}$"
      },
      "country": {
        "title": "CountryCode",
        "description": "A country: two upper-case letters (ISO 3166-1 alpha-2). The code list is not part of this schema.",
        "type": "string",
        "pattern": "^[A-Z]{2}$"
      },
      "unit": {
        "title": "UnitCode",
        "description": "Unit of measure as a short upper-case code (UN/ECE Recommendation 20, for example PCE). The code list is not part of this schema.",
        "type": "string",
        "pattern": "^[A-Z0-9]{2,3}$"
      },
      "date": {
        "title": "CalendarDate",
        "description": "A calendar date, YYYY-MM-DD, without a time zone: the day as the partners write it.",
        "type": "string",
        "format": "date"
      },
      "moment": {
        "title": "Moment",
        "description": "A date, or a date and time with a UTC offset (RFC 3339). A mapping adds the offset of the partner when the message has none.",
        "anyOf": [
          {
            "type": "string",
            "format": "date"
          },
          {
            "type": "string",
            "format": "date-time"
          }
        ]
      },
      "identifier": {
        "title": "Identifier",
        "description": "A document number, item number or other reference chosen by a partner.",
        "type": "string",
        "minLength": 1,
        "maxLength": 70
      },
      "text": {
        "title": "Text",
        "description": "Text for people: a name, a street, a description, a reason.",
        "type": "string",
        "minLength": 1,
        "maxLength": 1000
      },
      "notes": {
        "title": "Notes",
        "description": "Free text, one entry per note.",
        "type": "array",
        "items": {
          "$ref": "#/$defs/text"
        }
      },
      "lineNumber": {
        "title": "LineNumber",
        "description": "Position of a line in its document, starting at 1.",
        "type": "integer",
        "minimum": 1
      },
      "address": {
        "title": "Address",
        "description": "A postal address. `street` holds the number and the street, with what completes them.",
        "type": "object",
        "properties": {
          "street": {
            "$ref": "#/$defs/text"
          },
          "city": {
            "$ref": "#/$defs/text"
          },
          "postalCode": {
            "$ref": "#/$defs/identifier"
          },
          "country": {
            "$ref": "#/$defs/country"
          }
        },
        "minProperties": 1,
        "additionalProperties": false
      },
      "party": {
        "title": "Party",
        "description": "A company or a location. The GLN is the usual key; other identifiers (VAT number, SIRET) go in `identifiers`.",
        "type": "object",
        "properties": {
          "gln": {
            "$ref": "#/$defs/gln"
          },
          "name": {
            "$ref": "#/$defs/text"
          },
          "address": {
            "$ref": "#/$defs/address"
          },
          "identifiers": {
            "description": "Its other numbers, each with the scheme it belongs to.",
            "type": "array",
            "items": {
              "title": "PartyIdentifier",
              "description": "A number of a party in a scheme that is not the GLN.",
              "type": "object",
              "properties": {
                "scheme": {
                  "description": "Lower case name of the numbering scheme, for example vat or siret.",
                  "type": "string",
                  "pattern": "^[a-z][a-z0-9-]*$"
                },
                "value": {
                  "$ref": "#/$defs/identifier"
                }
              },
              "required": [
                "scheme",
                "value"
              ],
              "additionalProperties": false
            }
          }
        },
        "minProperties": 1,
        "additionalProperties": false
      },
      "reference": {
        "title": "Reference",
        "description": "A pointer to another document, a contract or any other reference carried by the message. `label` says what an `other` reference is.",
        "type": "object",
        "properties": {
          "type": {
            "description": "What is referred to. The names are those of Libredi, which a mapping gives from the qualifier of the partner (RFF, DE 1153).",
            "enum": [
              "order",
              "orderResponse",
              "despatchAdvice",
              "invoice",
              "contract",
              "other"
            ]
          },
          "value": {
            "$ref": "#/$defs/identifier"
          },
          "label": {
            "$ref": "#/$defs/text"
          },
          "date": {
            "$ref": "#/$defs/date"
          }
        },
        "required": [
          "type",
          "value"
        ],
        "additionalProperties": false
      },
      "product": {
        "title": "Product",
        "description": "Identifies an item by at least one of its GTIN, the supplier's number, the buyer's number or its description.",
        "type": "object",
        "properties": {
          "gtin": {
            "$ref": "#/$defs/gtin"
          },
          "supplierItemId": {
            "$ref": "#/$defs/identifier"
          },
          "buyerItemId": {
            "$ref": "#/$defs/identifier"
          },
          "description": {
            "$ref": "#/$defs/text"
          }
        },
        "minProperties": 1,
        "additionalProperties": false
      },
      "quantity": {
        "title": "Quantity",
        "description": "How much, and the unit it is counted in. Without `unit`, the unit of the product as the partners agreed on it.",
        "type": "object",
        "properties": {
          "value": {
            "$ref": "#/$defs/decimal"
          },
          "unit": {
            "$ref": "#/$defs/unit"
          }
        },
        "required": [
          "value"
        ],
        "additionalProperties": false
      },
      "unsignedQuantity": {
        "title": "UnsignedQuantity",
        "description": "A quantity that cannot be negative: what was counted or asked for.",
        "type": "object",
        "properties": {
          "value": {
            "$ref": "#/$defs/unsignedDecimal"
          },
          "unit": {
            "$ref": "#/$defs/unit"
          }
        },
        "required": [
          "value"
        ],
        "additionalProperties": false
      },
      "unitPrice": {
        "title": "UnitPrice",
        "description": "Net price of `basisQuantity` units (one unit when absent), in the currency of the document.",
        "type": "object",
        "properties": {
          "amount": {
            "$ref": "#/$defs/unsignedDecimal"
          },
          "basisQuantity": {
            "$ref": "#/$defs/unsignedDecimal"
          }
        },
        "required": [
          "amount"
        ],
        "additionalProperties": false
      },
      "taxCategory": {
        "title": "TaxCategory",
        "description": "How a line is taxed. The rate tells apart the standard, reduced and other non-zero rates.",
        "enum": [
          "standard",
          "zero",
          "exempt",
          "reverseCharge",
          "intraCommunity",
          "export",
          "notSubject"
        ]
      },
      "tax": {
        "title": "Tax",
        "description": "The tax category and its rate in percent, for example 20 or 5.5.",
        "type": "object",
        "properties": {
          "category": {
            "$ref": "#/$defs/taxCategory"
          },
          "rate": {
            "$ref": "#/$defs/unsignedDecimal"
          }
        },
        "required": [
          "category"
        ],
        "additionalProperties": false
      },
      "adjustment": {
        "title": "Adjustment",
        "description": "A discount (allowance) or an extra cost (charge) on a line or on the whole document. The amount is positive.",
        "type": "object",
        "properties": {
          "kind": {
            "description": "Whether the amount is taken off (allowance) or added (charge).",
            "enum": [
              "allowance",
              "charge"
            ]
          },
          "amount": {
            "$ref": "#/$defs/unsignedDecimal"
          },
          "reason": {
            "$ref": "#/$defs/text"
          },
          "tax": {
            "$ref": "#/$defs/tax"
          }
        },
        "required": [
          "kind",
          "amount"
        ],
        "additionalProperties": false
      },
      "package": {
        "title": "Package",
        "description": "A logistic unit, with the lines it holds and the packages inside it (a pallet holding cartons).",
        "type": "object",
        "properties": {
          "sscc": {
            "$ref": "#/$defs/sscc"
          },
          "type": {
            "description": "What the unit is. The names are those of Libredi, which a mapping gives from the code of the partner (PAC, DE 7065).",
            "enum": [
              "pallet",
              "carton",
              "container",
              "other"
            ]
          },
          "contents": {
            "description": "The goods held directly by the package, not those of the packages inside it.",
            "type": "array",
            "items": {
              "title": "PackageContent",
              "description": "A quantity of the despatch line `lineNumber` held by the package.",
              "type": "object",
              "properties": {
                "lineNumber": {
                  "$ref": "#/$defs/lineNumber"
                },
                "quantity": {
                  "$ref": "#/$defs/quantity"
                },
                "batchNumber": {
                  "$ref": "#/$defs/identifier"
                },
                "expiryDate": {
                  "$ref": "#/$defs/date"
                }
              },
              "required": [
                "lineNumber",
                "quantity"
              ],
              "additionalProperties": false
            }
          },
          "packages": {
            "description": "The packages inside this one.",
            "type": "array",
            "items": {
              "$ref": "#/$defs/package"
            }
          }
        },
        "minProperties": 1,
        "additionalProperties": false
      }
    }
  },
  "documents": {
    "order": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/order.schema.json",
      "title": "Order",
      "description": "A purchase order from a buyer to a supplier (canonical document, version 1).",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "order"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "documentFunction": {
          "$ref": "common.schema.json#/$defs/documentFunction"
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "requestedDeliveryDate": {
          "$ref": "common.schema.json#/$defs/date"
        },
        "currency": {
          "$ref": "common.schema.json#/$defs/currency"
        },
        "parties": {
          "description": "`buyer` orders from `supplier`. `shipTo` receives the goods and `invoicee` the invoice, when they are not the buyer.",
          "type": "object",
          "properties": {
            "buyer": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "supplier": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "shipTo": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "invoicee": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "buyer",
            "supplier"
          ],
          "additionalProperties": false
        },
        "references": {
          "description": "What the order refers to, such as the contract it is placed under.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          }
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "What is ordered.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "documentNumber",
        "issueDate",
        "parties",
        "lines"
      ],
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "OrderLine",
          "description": "`quantity` is the ordered quantity.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "product": {
              "$ref": "common.schema.json#/$defs/product"
            },
            "quantity": {
              "$ref": "common.schema.json#/$defs/quantity"
            },
            "unitPrice": {
              "$ref": "common.schema.json#/$defs/unitPrice"
            },
            "requestedDeliveryDate": {
              "$ref": "common.schema.json#/$defs/date"
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "product",
            "quantity"
          ],
          "additionalProperties": false
        }
      }
    },
    "orderResponse": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/order-response.schema.json",
      "title": "OrderResponse",
      "description": "The answer of a supplier to an order: accepted, changed or rejected, as a whole and line by line (canonical document, version 1).",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "orderResponse"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "documentFunction": {
          "$ref": "common.schema.json#/$defs/documentFunction"
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "responseStatus": {
          "description": "The answer to the order as a whole: accepted as it is, accepted with changes, or rejected.",
          "enum": [
            "accepted",
            "changed",
            "rejected"
          ]
        },
        "confirmedDeliveryDate": {
          "$ref": "common.schema.json#/$defs/date"
        },
        "currency": {
          "$ref": "common.schema.json#/$defs/currency"
        },
        "parties": {
          "description": "The buyer and the supplier of the order, and where it is delivered (`shipTo`) when it is not to the buyer.",
          "type": "object",
          "properties": {
            "buyer": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "supplier": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "shipTo": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "buyer",
            "supplier"
          ],
          "additionalProperties": false
        },
        "references": {
          "description": "Includes the reference to the order that is answered.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          }
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "The answer to each line of the order.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "documentNumber",
        "issueDate",
        "responseStatus",
        "parties",
        "lines"
      ],
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "OrderResponseLine",
          "description": "`orderedQuantity` is what the order asked for and `confirmedQuantity` what will be delivered. `confirmedQuantity` is zero for a rejected line, and `unitPrice` is the confirmed price.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "product": {
              "$ref": "common.schema.json#/$defs/product"
            },
            "status": {
              "description": "The answer to this line: accepted as it is, accepted with changes, or rejected.",
              "enum": [
                "accepted",
                "changed",
                "rejected"
              ]
            },
            "orderedQuantity": {
              "$ref": "common.schema.json#/$defs/quantity"
            },
            "confirmedQuantity": {
              "$ref": "common.schema.json#/$defs/quantity"
            },
            "unitPrice": {
              "$ref": "common.schema.json#/$defs/unitPrice"
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "product",
            "status"
          ],
          "additionalProperties": false
        }
      }
    },
    "despatchAdvice": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/despatch-advice.schema.json",
      "title": "DespatchAdvice",
      "description": "A supplier's notice that goods are on their way: what is shipped, and optionally how it is packed, down to the SSCC of each logistic unit (canonical document, version 1).",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "despatchAdvice"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "documentFunction": {
          "$ref": "common.schema.json#/$defs/documentFunction"
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "despatchDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "estimatedDeliveryDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "parties": {
          "description": "The buyer and the supplier of the goods, where they leave from (`shipFrom`) and where they go (`shipTo`), when these are other places.",
          "type": "object",
          "properties": {
            "supplier": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "buyer": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "shipFrom": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "shipTo": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "buyer",
            "supplier"
          ],
          "additionalProperties": false
        },
        "references": {
          "description": "Includes the orders that are delivered.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          }
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "What is despatched. With `packages`, each line has its own number, which their contents name.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        },
        "packages": {
          "description": "The logistic units, outermost first. Their contents point at the lines above.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/package"
          }
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "documentNumber",
        "issueDate",
        "parties",
        "lines"
      ],
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "DespatchLine",
          "description": "`quantity` is the despatched quantity.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "product": {
              "$ref": "common.schema.json#/$defs/product"
            },
            "quantity": {
              "$ref": "common.schema.json#/$defs/quantity"
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "product",
            "quantity"
          ],
          "additionalProperties": false
        }
      }
    },
    "invoice": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/invoice.schema.json",
      "title": "Invoice",
      "description": "An invoice or a credit note, with its lines, taxes and totals (canonical document, version 1). Amounts of a credit note are positive: `invoiceKind` says which way they go.",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "invoice"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "invoiceKind": {
          "description": "Whether the buyer owes the amounts (invoice) or the supplier gives them back (creditNote).",
          "enum": [
            "invoice",
            "creditNote"
          ]
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "deliveryDate": {
          "$ref": "common.schema.json#/$defs/date"
        },
        "currency": {
          "$ref": "common.schema.json#/$defs/currency"
        },
        "operationCategory": {
          "description": "What is invoiced: deliveries of goods, services, or both (mixed). Absent: the message does not say.",
          "enum": [
            "goods",
            "services",
            "mixed"
          ]
        },
        "vatOnDebits": {
          "description": "Whether the supplier opted to pay the VAT on its services when it invoices them, rather than when it is paid. Absent: the message does not say.",
          "type": "boolean"
        },
        "accountingTax": {
          "title": "AccountingTax",
          "description": "The total tax in the currency it is accounted for, when that is not the currency of the invoice, as the sender converted it.",
          "type": "object",
          "properties": {
            "currency": {
              "$ref": "common.schema.json#/$defs/currency"
            },
            "taxTotal": {
              "$ref": "common.schema.json#/$defs/decimal"
            }
          },
          "required": [
            "currency",
            "taxTotal"
          ],
          "additionalProperties": false
        },
        "parties": {
          "description": "`supplier` invoices `buyer`. `invoicee` receives the invoice and `shipTo` the goods, when they are not the buyer.",
          "type": "object",
          "properties": {
            "supplier": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "buyer": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "invoicee": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "shipTo": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "buyer",
            "supplier"
          ],
          "additionalProperties": false
        },
        "references": {
          "description": "Includes the orders and despatch advices that are invoiced, and the invoice a credit note corrects.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          }
        },
        "payment": {
          "description": "How the invoice is paid: by `dueDate`, under the `terms` in words, to the account `iban`.",
          "type": "object",
          "properties": {
            "dueDate": {
              "$ref": "common.schema.json#/$defs/date"
            },
            "terms": {
              "$ref": "common.schema.json#/$defs/text"
            },
            "iban": {
              "description": "The account of the supplier, without spaces (ISO 13616). Its check digits are not verified.",
              "type": "string",
              "pattern": "^[A-Z]{2}[0-9]{2}[A-Z0-9]{1,30}$"
            }
          },
          "minProperties": 1,
          "additionalProperties": false
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "What is invoiced.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        },
        "adjustments": {
          "description": "Discounts and charges on the whole invoice, each with its tax, which `lines` do not count.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/adjustment"
          }
        },
        "taxSubtotals": {
          "description": "The tax of the invoice, one entry per tax category and rate: each category and rate of the lines and of the adjustments has its own.",
          "type": "array",
          "minItems": 1,
          "items": {
            "title": "TaxSubtotal",
            "description": "`taxableAmount` adds the lines and the adjustments of the category and rate, without tax, and `taxAmount` is their tax. `exemptionReason` says why there is none.",
            "type": "object",
            "properties": {
              "category": {
                "$ref": "common.schema.json#/$defs/taxCategory"
              },
              "rate": {
                "$ref": "common.schema.json#/$defs/unsignedDecimal"
              },
              "taxableAmount": {
                "$ref": "common.schema.json#/$defs/decimal"
              },
              "taxAmount": {
                "$ref": "common.schema.json#/$defs/decimal"
              },
              "exemptionReason": {
                "$ref": "common.schema.json#/$defs/text"
              }
            },
            "required": [
              "category",
              "taxableAmount",
              "taxAmount"
            ],
            "additionalProperties": false
          }
        },
        "totals": {
          "description": "`netTotal` adds the lines and the adjustments, without tax; `grossTotal` adds the tax; `payableAmount` is the gross total minus `prepaidAmount`, plus `roundingAmount`: what was added to pay a round amount, such as 0.02 to pay in coins of 0.05, or taken off when it is negative.",
          "type": "object",
          "properties": {
            "netTotal": {
              "$ref": "common.schema.json#/$defs/decimal"
            },
            "taxTotal": {
              "$ref": "common.schema.json#/$defs/decimal"
            },
            "grossTotal": {
              "$ref": "common.schema.json#/$defs/decimal"
            },
            "prepaidAmount": {
              "$ref": "common.schema.json#/$defs/decimal"
            },
            "roundingAmount": {
              "$ref": "common.schema.json#/$defs/decimal"
            },
            "payableAmount": {
              "$ref": "common.schema.json#/$defs/decimal"
            }
          },
          "required": [
            "netTotal",
            "taxTotal",
            "grossTotal",
            "payableAmount"
          ],
          "additionalProperties": false
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "invoiceKind",
        "documentNumber",
        "issueDate",
        "currency",
        "parties",
        "lines",
        "taxSubtotals",
        "totals"
      ],
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "InvoiceLine",
          "description": "`lineAmount` is the quantity times the price, after the line adjustments, without tax.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "product": {
              "$ref": "common.schema.json#/$defs/product"
            },
            "quantity": {
              "$ref": "common.schema.json#/$defs/quantity"
            },
            "unitPrice": {
              "$ref": "common.schema.json#/$defs/unitPrice"
            },
            "adjustments": {
              "description": "Discounts and charges on this line, which `lineAmount` already counts.",
              "type": "array",
              "items": {
                "$ref": "common.schema.json#/$defs/adjustment"
              }
            },
            "lineAmount": {
              "$ref": "common.schema.json#/$defs/decimal"
            },
            "tax": {
              "$ref": "common.schema.json#/$defs/tax"
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "product",
            "quantity",
            "unitPrice",
            "lineAmount",
            "tax"
          ],
          "additionalProperties": false
        }
      }
    },
    "receivingAdvice": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/receiving-advice.schema.json",
      "title": "ReceivingAdvice",
      "description": "What the receiver of a delivery tells its supplier: what was received, what was accepted, and what differs from the despatch advice or the order (canonical document, version 1).",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "receivingAdvice"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "documentFunction": {
          "$ref": "common.schema.json#/$defs/documentFunction"
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "receivedDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "parties": {
          "description": "The buyer and the supplier of the goods, where they came from (`shipFrom`) and where they were received (`shipTo`), when these are other places.",
          "type": "object",
          "properties": {
            "buyer": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "supplier": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "shipFrom": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "shipTo": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "buyer",
            "supplier"
          ],
          "additionalProperties": false
        },
        "references": {
          "description": "Includes the despatch advices and the orders that were delivered.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          }
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "What was received, line by line, a line that is missing included.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "documentNumber",
        "issueDate",
        "parties",
        "lines"
      ],
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "ReceivingLine",
          "description": "`receivedQuantity` is what arrived, accepted or not: zero for a line that is missing. `acceptedQuantity` is the part of it that the receiver keeps; absent means all of it, so a line with goods that are damaged, expired or of another product always gives it.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "product": {
              "$ref": "common.schema.json#/$defs/product"
            },
            "despatchedQuantity": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "receivedQuantity": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "acceptedQuantity": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "discrepancies": {
              "description": "Why the line differs from what was announced, one entry per reason.",
              "type": "array",
              "items": {
                "$ref": "#/$defs/discrepancy"
              }
            },
            "sscc": {
              "description": "The logistic units the goods of the line arrived on.",
              "type": "array",
              "items": {
                "$ref": "common.schema.json#/$defs/sscc"
              }
            },
            "batchNumber": {
              "$ref": "common.schema.json#/$defs/identifier"
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "product",
            "receivedQuantity"
          ],
          "if": {
            "properties": {
              "discrepancies": {
                "type": "array",
                "contains": {
                  "type": "object",
                  "properties": {
                    "reason": {
                      "enum": [
                        "damaged",
                        "expired",
                        "wrongProduct"
                      ]
                    }
                  },
                  "required": [
                    "reason"
                  ]
                }
              }
            },
            "required": [
              "discrepancies"
            ]
          },
          "then": {
            "properties": {
              "acceptedQuantity": {}
            },
            "required": [
              "acceptedQuantity"
            ]
          },
          "additionalProperties": false
        },
        "discrepancy": {
          "title": "ReceivingDiscrepancy",
          "description": "A quantity that is missing, was not announced, or is not accepted: `reason` says which, as the quantity is never negative. `note` says what an `other` reason is.",
          "type": "object",
          "properties": {
            "reason": {
              "description": "What differs, seen from the receiver.",
              "enum": [
                "missing",
                "excess",
                "damaged",
                "expired",
                "notAnnounced",
                "wrongProduct",
                "late",
                "other"
              ]
            },
            "quantity": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "note": {
              "$ref": "common.schema.json#/$defs/text"
            }
          },
          "required": [
            "reason"
          ],
          "additionalProperties": false
        }
      }
    },
    "orderChange": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/order-change.schema.json",
      "title": "OrderChange",
      "description": "A buyer's request to change an order it has already sent, or to cancel it (canonical document, version 1). `documentNumber` is the number of the change, not of the order, and `requestedDeliveryDate` the new date of the whole order.",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "orderChange"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "changeKind": {
          "description": "`change` says what changes and nothing else, each line with its `action`: what it does not mention stays as it was ordered. `replacement` gives the whole order again, as it is now: each line with its quantity and no `action`, and a line that is not in it is no longer ordered. `cancellation` cancels the whole order, and has no line.",
          "enum": [
            "change",
            "replacement",
            "cancellation"
          ]
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "requestedDeliveryDate": {
          "$ref": "common.schema.json#/$defs/date"
        },
        "currency": {
          "$ref": "common.schema.json#/$defs/currency"
        },
        "parties": {
          "description": "The buyer and the supplier of the order, where it is delivered (`shipTo`) and who is invoiced (`invoicee`), when these are not the buyer.",
          "type": "object",
          "properties": {
            "buyer": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "supplier": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "shipTo": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "invoicee": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "buyer",
            "supplier"
          ],
          "additionalProperties": false
        },
        "references": {
          "description": "Includes the order that is changed: at least one reference of type `order`.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          },
          "contains": {
            "type": "object",
            "properties": {
              "type": {
                "const": "order"
              }
            },
            "required": [
              "type"
            ]
          }
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "The lines that change, or all of them in a replacement. Absent from a cancellation, and from a change of the header alone.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "changeKind",
        "documentNumber",
        "issueDate",
        "parties",
        "references"
      ],
      "if": {
        "properties": {
          "changeKind": {
            "const": "cancellation"
          }
        }
      },
      "then": {
        "properties": {
          "lines": false
        }
      },
      "else": {
        "if": {
          "properties": {
            "changeKind": {
              "const": "replacement"
            }
          }
        },
        "then": {
          "properties": {
            "lines": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "action": false,
                  "quantity": {}
                },
                "required": [
                  "quantity"
                ]
              }
            }
          },
          "required": [
            "lines"
          ]
        },
        "else": {
          "properties": {
            "lines": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "action": {}
                },
                "required": [
                  "action"
                ]
              }
            }
          }
        }
      },
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "OrderChangeLine",
          "description": "`lineNumber` is that of the order, or a new one for an added line. `action` says what happens to the line in a `change`. `quantity`, `unitPrice` and `requestedDeliveryDate` are the values after the change; an added line, and a line of a replacement, always has its quantity.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "action": {
              "description": "What happens to the line, in a `change` only: a line `added` gives its quantity, and the others name a line of the order.",
              "enum": [
                "added",
                "changed",
                "cancelled",
                "unchanged"
              ]
            },
            "product": {
              "$ref": "common.schema.json#/$defs/product"
            },
            "quantity": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "previousQuantity": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "unitPrice": {
              "$ref": "common.schema.json#/$defs/unitPrice"
            },
            "requestedDeliveryDate": {
              "$ref": "common.schema.json#/$defs/date"
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "product"
          ],
          "if": {
            "properties": {
              "action": {
                "enum": [
                  "changed",
                  "cancelled",
                  "unchanged"
                ]
              }
            },
            "required": [
              "action"
            ]
          },
          "else": {
            "properties": {
              "quantity": {}
            },
            "required": [
              "quantity"
            ]
          },
          "additionalProperties": false
        }
      }
    },
    "priceCatalogue": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/price-catalogue.schema.json",
      "title": "PriceCatalogue",
      "description": "The products a supplier sells to a buyer, with their prices and ordering conditions (canonical document, version 1). `catalogueKind` says whether it replaces what the buyer knew (`full`) or only says what changes (`changes`).",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "priceCatalogue"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "catalogueKind": {
          "description": "`full` replaces every price and product the buyer knew, `changes` says what changes and nothing else.",
          "enum": [
            "full",
            "changes"
          ]
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "validFrom": {
          "$ref": "common.schema.json#/$defs/date"
        },
        "validTo": {
          "$ref": "common.schema.json#/$defs/date"
        },
        "currency": {
          "$ref": "common.schema.json#/$defs/currency"
        },
        "parties": {
          "description": "`buyer` is absent from a catalogue that is the same for every buyer.",
          "type": "object",
          "properties": {
            "supplier": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "buyer": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "supplier"
          ],
          "additionalProperties": false
        },
        "references": {
          "description": "Other documents this one is about, such as the contract.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          }
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "The products, one line each.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "catalogueKind",
        "documentNumber",
        "issueDate",
        "currency",
        "parties",
        "lines"
      ],
      "if": {
        "properties": {
          "catalogueKind": {
            "const": "changes"
          }
        }
      },
      "then": {
        "properties": {
          "lines": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "action": {}
              },
              "required": [
                "action"
              ]
            }
          }
        }
      },
      "else": {
        "properties": {
          "lines": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "action": false
              }
            }
          }
        }
      },
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "CatalogueLine",
          "description": "A product. `action` says what happens to it in a catalogue of changes (`withdrawn`: no longer sold) and is absent from a full one. `validFrom` and `validTo` are those of the product when they differ from the catalogue's.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "action": {
              "description": "What happens to the product, in a catalogue of changes only.",
              "enum": [
                "added",
                "changed",
                "withdrawn",
                "unchanged"
              ]
            },
            "product": {
              "$ref": "common.schema.json#/$defs/product"
            },
            "brand": {
              "$ref": "common.schema.json#/$defs/text"
            },
            "validFrom": {
              "$ref": "common.schema.json#/$defs/date"
            },
            "validTo": {
              "$ref": "common.schema.json#/$defs/date"
            },
            "prices": {
              "description": "The prices of the product: one for each kind, quantity and period.",
              "type": "array",
              "items": {
                "$ref": "#/$defs/price"
              }
            },
            "tax": {
              "$ref": "common.schema.json#/$defs/tax"
            },
            "ordering": {
              "title": "OrderingConditions",
              "description": "How the product is ordered: the least quantity of an order, and how many consumer units one ordered unit holds.",
              "type": "object",
              "properties": {
                "minimumQuantity": {
                  "$ref": "common.schema.json#/$defs/unsignedQuantity"
                },
                "unitsPerPackage": {
                  "$ref": "common.schema.json#/$defs/unsignedQuantity"
                }
              },
              "minProperties": 1,
              "additionalProperties": false
            },
            "countryOfOrigin": {
              "$ref": "common.schema.json#/$defs/country"
            },
            "netWeight": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "grossWeight": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "product"
          ],
          "additionalProperties": false
        },
        "price": {
          "title": "CataloguePrice",
          "description": "A price of `basisQuantity` units (one when absent) in the currency of the catalogue: `net` is what the buyer pays before tax, `gross` the price before its discounts, `promotional` a net price for a time, `suggestedRetail` the price advised to the consumer, tax included. `minimumQuantity` is the quantity from which it applies.",
          "type": "object",
          "properties": {
            "kind": {
              "description": "What the price is: net, gross, promotional, or advised to the consumer.",
              "enum": [
                "net",
                "gross",
                "promotional",
                "suggestedRetail"
              ]
            },
            "amount": {
              "$ref": "common.schema.json#/$defs/unsignedDecimal"
            },
            "basisQuantity": {
              "$ref": "common.schema.json#/$defs/unsignedDecimal"
            },
            "unit": {
              "$ref": "common.schema.json#/$defs/unit"
            },
            "minimumQuantity": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "validFrom": {
              "$ref": "common.schema.json#/$defs/date"
            },
            "validTo": {
              "$ref": "common.schema.json#/$defs/date"
            }
          },
          "required": [
            "kind",
            "amount"
          ],
          "additionalProperties": false
        }
      }
    },
    "inventoryReport": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/inventory-report.schema.json",
      "title": "InventoryReport",
      "description": "The stock someone holds, product by product, at a moment (canonical document, version 1): a retailer to its supplier, a supplier to its retailer, a warehouse keeper to the owner of the goods.",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "inventoryReport"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "documentFunction": {
          "$ref": "common.schema.json#/$defs/documentFunction"
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "stockDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "parties": {
          "description": "`reporter` counted the stock and `recipient` is told. `supplier` and `buyer` say which of the two sells to the other, when the message does.",
          "type": "object",
          "properties": {
            "reporter": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "recipient": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "supplier": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "buyer": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "reporter",
            "recipient"
          ],
          "additionalProperties": false
        },
        "references": {
          "description": "Other documents this one is about, such as the contract.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          }
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "The stock, one line per product and location.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "documentNumber",
        "issueDate",
        "stockDate",
        "parties",
        "lines"
      ],
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "InventoryLine",
          "description": "The stock of one product at one location; a product at two locations is two lines. Without `location`, the stock is that of the reporter as a whole.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "product": {
              "$ref": "common.schema.json#/$defs/product"
            },
            "location": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "quantities": {
              "description": "The quantity of the product in each state.",
              "type": "array",
              "minItems": 1,
              "items": {
                "$ref": "#/$defs/stock"
              }
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "product",
            "quantities"
          ],
          "additionalProperties": false
        },
        "stock": {
          "title": "StockQuantity",
          "description": "A quantity of the product in one state; a state comes several times when it is given by batch. `onHand` is everything that is there, and includes `available` (free to be sold), `reserved`, `blocked` (on hold or in quality control) and `damaged`. `inTransit` is on its way in and `onOrder` ordered and not yet sent: neither is on hand. `minimum` and `maximum` are the levels the stock is kept between.",
          "type": "object",
          "properties": {
            "kind": {
              "description": "The state of the stock that the quantity is about.",
              "enum": [
                "onHand",
                "available",
                "reserved",
                "blocked",
                "damaged",
                "inTransit",
                "onOrder",
                "minimum",
                "maximum"
              ]
            },
            "quantity": {
              "$ref": "common.schema.json#/$defs/quantity"
            },
            "batchNumber": {
              "$ref": "common.schema.json#/$defs/identifier"
            },
            "expiryDate": {
              "$ref": "common.schema.json#/$defs/date"
            }
          },
          "required": [
            "kind",
            "quantity"
          ],
          "additionalProperties": false
        }
      }
    },
    "salesReport": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/sales-report.schema.json",
      "title": "SalesReport",
      "description": "What was sold over a period, by point of sale and product (canonical document, version 1).",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "salesReport"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "documentFunction": {
          "$ref": "common.schema.json#/$defs/documentFunction"
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "periodStart": {
          "$ref": "common.schema.json#/$defs/date"
        },
        "periodEnd": {
          "$ref": "common.schema.json#/$defs/date"
        },
        "currency": {
          "$ref": "common.schema.json#/$defs/currency"
        },
        "parties": {
          "description": "`reporter` sold the products and `recipient` is told. `supplier` and `buyer` say which of the two sells to the other, when the message does.",
          "type": "object",
          "properties": {
            "reporter": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "recipient": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "supplier": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "buyer": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "reporter",
            "recipient"
          ],
          "additionalProperties": false
        },
        "references": {
          "description": "Other documents this one is about, such as the contract.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          }
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "The sales, one line per product and point of sale, and per period when they are given by day.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "documentNumber",
        "issueDate",
        "periodStart",
        "periodEnd",
        "parties",
        "lines"
      ],
      "if": {
        "properties": {
          "lines": {
            "type": "array",
            "contains": {
              "type": "object",
              "anyOf": [
                {
                  "properties": {
                    "retailPrice": {}
                  },
                  "required": [
                    "retailPrice"
                  ]
                },
                {
                  "properties": {
                    "salesAmount": {}
                  },
                  "required": [
                    "salesAmount"
                  ]
                }
              ]
            }
          }
        }
      },
      "then": {
        "properties": {
          "currency": {}
        },
        "required": [
          "currency"
        ]
      },
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "SalesLine",
          "description": "The sales of one product at one point of sale. `periodStart` and `periodEnd` narrow the period of the report, for a report by day. `returnedQuantity` is not deducted from `soldQuantity`; a correction of sales reported before may make `soldQuantity` and `salesAmount` negative. `retailPrice` is the price of one unit to the consumer and `salesAmount` the sum of what was sold, both tax included and in the `currency` of the document.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "location": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "product": {
              "$ref": "common.schema.json#/$defs/product"
            },
            "periodStart": {
              "$ref": "common.schema.json#/$defs/date"
            },
            "periodEnd": {
              "$ref": "common.schema.json#/$defs/date"
            },
            "soldQuantity": {
              "$ref": "common.schema.json#/$defs/quantity"
            },
            "returnedQuantity": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "retailPrice": {
              "$ref": "common.schema.json#/$defs/unsignedDecimal"
            },
            "salesAmount": {
              "$ref": "common.schema.json#/$defs/decimal"
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "product",
            "soldQuantity"
          ],
          "additionalProperties": false
        }
      }
    },
    "remittanceAdvice": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/remittance-advice.schema.json",
      "title": "RemittanceAdvice",
      "description": "What a payment settles: the invoices and credit notes it is for, the amount paid for each and what was deducted from it (canonical document, version 1). It announces a payment and does not make one.",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "remittanceAdvice"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "documentFunction": {
          "$ref": "common.schema.json#/$defs/documentFunction"
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "currency": {
          "$ref": "common.schema.json#/$defs/currency"
        },
        "parties": {
          "description": "Who pays (`payer`) and who is paid (`payee`).",
          "type": "object",
          "properties": {
            "payer": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "payee": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "payer",
            "payee"
          ],
          "additionalProperties": false
        },
        "payment": {
          "title": "RemittedPayment",
          "description": "The payment itself. `amount` is its total: what is paid for the invoices and the debit notes, less the credit notes. `reference` is what the bank statement shows.",
          "type": "object",
          "properties": {
            "date": {
              "$ref": "common.schema.json#/$defs/date"
            },
            "amount": {
              "$ref": "common.schema.json#/$defs/unsignedDecimal"
            },
            "method": {
              "description": "How the payment is made.",
              "enum": [
                "creditTransfer",
                "directDebit",
                "cheque",
                "card",
                "other"
              ]
            },
            "reference": {
              "$ref": "common.schema.json#/$defs/identifier"
            },
            "payeeIban": {
              "description": "The IBAN of the account that is paid.",
              "type": "string",
              "pattern": "^[A-Z]{2}[0-9]{2}[A-Z0-9]{1,30}$"
            }
          },
          "required": [
            "date",
            "amount"
          ],
          "additionalProperties": false
        },
        "references": {
          "description": "Other documents this one is about, such as the contract.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          }
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "The documents the payment settles, one line each.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "documentNumber",
        "issueDate",
        "currency",
        "parties",
        "payment",
        "lines"
      ],
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "RemittanceLine",
          "description": "A document that the payment settles. Amounts are positive, also those of a credit note: `document.kind` says that they are taken off the payment. `paidAmount` is `dueAmount` less the deductions, or a part of it.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "document": {
              "description": "The document that is settled.",
              "title": "SettledDocument",
              "type": "object",
              "properties": {
                "kind": {
                  "description": "What the document is, which says which way its amounts go.",
                  "enum": [
                    "invoice",
                    "debitNote",
                    "creditNote"
                  ]
                },
                "number": {
                  "$ref": "common.schema.json#/$defs/identifier"
                },
                "date": {
                  "$ref": "common.schema.json#/$defs/date"
                }
              },
              "required": [
                "kind",
                "number"
              ],
              "additionalProperties": false
            },
            "dueAmount": {
              "$ref": "common.schema.json#/$defs/unsignedDecimal"
            },
            "paidAmount": {
              "$ref": "common.schema.json#/$defs/unsignedDecimal"
            },
            "deductions": {
              "description": "What was kept back from the amount due, one entry per reason.",
              "type": "array",
              "items": {
                "$ref": "#/$defs/deduction"
              }
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "document",
            "paidAmount"
          ],
          "additionalProperties": false
        },
        "deduction": {
          "title": "Deduction",
          "description": "An amount the payer keeps back from a document, and why. `note` says what an `other` reason is.",
          "type": "object",
          "properties": {
            "reason": {
              "description": "Why the amount was kept back.",
              "enum": [
                "discount",
                "shortDelivery",
                "damagedGoods",
                "returnedGoods",
                "priceDifference",
                "invoiceError",
                "lateDelivery",
                "bankCharges",
                "offset",
                "other"
              ]
            },
            "amount": {
              "$ref": "common.schema.json#/$defs/unsignedDecimal"
            },
            "note": {
              "$ref": "common.schema.json#/$defs/text"
            }
          },
          "required": [
            "reason",
            "amount"
          ],
          "additionalProperties": false
        }
      }
    },
    "partyInformation": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/party-information.schema.json",
      "title": "PartyInformation",
      "description": "The companies and locations one side of a trade tells the other about: where to deliver, whom to invoice, whom to call (canonical document, version 1). `listKind` says whether it replaces what the recipient knew of the sender (`full`) or only says what changes (`changes`).",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "partyInformation"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "listKind": {
          "description": "`full` replaces every location the recipient knew of the sender, `changes` says what changes and nothing else.",
          "enum": [
            "full",
            "changes"
          ]
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "parties": {
          "description": "`sender` and `recipient` of the information, which is about the parties of the lines.",
          "type": "object",
          "properties": {
            "sender": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "recipient": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "sender",
            "recipient"
          ],
          "additionalProperties": false
        },
        "references": {
          "description": "Other documents this one is about, such as the contract.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          }
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "The companies and locations, one line per role.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "listKind",
        "documentNumber",
        "issueDate",
        "parties",
        "lines"
      ],
      "if": {
        "properties": {
          "listKind": {
            "const": "changes"
          }
        }
      },
      "then": {
        "properties": {
          "lines": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "action": {}
              },
              "required": [
                "action"
              ]
            }
          }
        }
      },
      "else": {
        "properties": {
          "lines": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "action": false
              }
            }
          }
        }
      },
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "PartyLine",
          "description": "A company or a location in one role; the same one in two roles is two lines. `action` says what happens to it in a list of changes, which always gives it. `parentGln` is the GLN of the company a location belongs to.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "action": {
              "description": "What happens to the company or the location, in a list of changes only.",
              "enum": [
                "added",
                "changed",
                "removed",
                "unchanged"
              ]
            },
            "role": {
              "description": "What the company or the location is to the trade. The `notes` of the line say what an `other` role is.",
              "enum": [
                "buyer",
                "supplier",
                "shipTo",
                "shipFrom",
                "invoicee",
                "payer",
                "payee",
                "headOffice",
                "warehouse",
                "pointOfSale",
                "other"
              ]
            },
            "party": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "parentGln": {
              "$ref": "common.schema.json#/$defs/gln"
            },
            "validFrom": {
              "$ref": "common.schema.json#/$defs/date"
            },
            "validTo": {
              "$ref": "common.schema.json#/$defs/date"
            },
            "contacts": {
              "description": "Whom to reach there, one entry per purpose.",
              "type": "array",
              "items": {
                "$ref": "#/$defs/contact"
              }
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "role",
            "party"
          ],
          "additionalProperties": false
        },
        "contact": {
          "title": "Contact",
          "description": "Whom to reach about what: a service rather than a person wherever one exists, since the name of a person is personal data.",
          "type": "object",
          "properties": {
            "purpose": {
              "description": "What the contact is for.",
              "enum": [
                "orders",
                "deliveries",
                "invoices",
                "payments",
                "edi",
                "other"
              ]
            },
            "name": {
              "$ref": "common.schema.json#/$defs/text"
            },
            "phone": {
              "$ref": "common.schema.json#/$defs/identifier"
            },
            "email": {
              "$ref": "common.schema.json#/$defs/identifier"
            }
          },
          "minProperties": 1,
          "additionalProperties": false
        }
      }
    },
    "transportInstruction": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "$id": "https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/transport-instruction.schema.json",
      "title": "TransportInstruction",
      "description": "What the sender of goods asks a carrier to do: where to collect them, where and when to deliver them, and what the consignment is made of (canonical document, version 1). One instruction is one consignment, by road. Dangerous goods and goods under a controlled temperature need more than this document says: a mapping refuses them rather than leave it out.",
      "type": "object",
      "properties": {
        "documentType": {
          "description": "What the document is.",
          "const": "transportInstruction"
        },
        "schemaVersion": {
          "description": "The version of this schema.",
          "const": 1
        },
        "documentFunction": {
          "$ref": "common.schema.json#/$defs/documentFunction"
        },
        "documentNumber": {
          "$ref": "common.schema.json#/$defs/identifier"
        },
        "issueDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "pickupDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "deliveryDate": {
          "$ref": "common.schema.json#/$defs/moment"
        },
        "serviceLevel": {
          "description": "How fast the goods travel, as agreed with the carrier.",
          "enum": [
            "economy",
            "standard",
            "express",
            "sameDay"
          ]
        },
        "chargesPaidBy": {
          "description": "Who pays the carrier. `thirdParty` is the `freightPayer` of the parties, who is named then and only then.",
          "enum": [
            "consignor",
            "consignee",
            "thirdParty"
          ]
        },
        "parties": {
          "description": "`consignor` sends the goods, `carrier` moves them and `consignee` receives them. `shipFrom` and `shipTo` are where they are collected and delivered, when these are other places.",
          "type": "object",
          "properties": {
            "consignor": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "carrier": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "consignee": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "shipFrom": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "shipTo": {
              "$ref": "common.schema.json#/$defs/party"
            },
            "freightPayer": {
              "$ref": "common.schema.json#/$defs/party"
            }
          },
          "required": [
            "consignor",
            "carrier",
            "consignee"
          ],
          "additionalProperties": false
        },
        "deliveryContact": {
          "title": "DeliveryContact",
          "description": "Whom the carrier calls before it delivers: a service rather than a person wherever one exists, since the name of a person is personal data.",
          "type": "object",
          "properties": {
            "name": {
              "$ref": "common.schema.json#/$defs/text"
            },
            "phone": {
              "$ref": "common.schema.json#/$defs/identifier"
            },
            "email": {
              "$ref": "common.schema.json#/$defs/identifier"
            }
          },
          "minProperties": 1,
          "additionalProperties": false
        },
        "references": {
          "description": "Includes the orders and the despatch advices of the goods.",
          "type": "array",
          "items": {
            "$ref": "common.schema.json#/$defs/reference"
          }
        },
        "notes": {
          "$ref": "common.schema.json#/$defs/notes"
        },
        "lines": {
          "description": "The goods, one line per kind of package.",
          "type": "array",
          "minItems": 1,
          "items": {
            "$ref": "#/$defs/line"
          }
        },
        "totals": {
          "title": "TransportTotals",
          "description": "The whole consignment, as its sender counted and weighed it.",
          "type": "object",
          "properties": {
            "packageCount": {
              "description": "How many packages the carrier collects.",
              "type": "integer",
              "minimum": 1
            },
            "grossWeight": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "volume": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            }
          },
          "minProperties": 1,
          "additionalProperties": false
        }
      },
      "required": [
        "documentType",
        "schemaVersion",
        "documentNumber",
        "issueDate",
        "parties",
        "lines"
      ],
      "if": {
        "properties": {
          "chargesPaidBy": {
            "const": "thirdParty"
          }
        },
        "required": [
          "chargesPaidBy"
        ]
      },
      "then": {
        "properties": {
          "parties": {
            "type": "object",
            "properties": {
              "freightPayer": {}
            },
            "required": [
              "freightPayer"
            ]
          }
        }
      },
      "else": {
        "properties": {
          "parties": {
            "type": "object",
            "properties": {
              "freightPayer": false
            }
          }
        }
      },
      "additionalProperties": false,
      "$defs": {
        "line": {
          "title": "TransportLine",
          "description": "Packages of one kind that hold the same goods. `grossWeight` and `volume` are those of all of them together.",
          "type": "object",
          "properties": {
            "lineNumber": {
              "$ref": "common.schema.json#/$defs/lineNumber"
            },
            "packageCount": {
              "description": "How many packages the line is about.",
              "type": "integer",
              "minimum": 1
            },
            "packageType": {
              "description": "What the packages are.",
              "enum": [
                "pallet",
                "carton",
                "container",
                "other"
              ]
            },
            "description": {
              "$ref": "common.schema.json#/$defs/text"
            },
            "grossWeight": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "volume": {
              "$ref": "common.schema.json#/$defs/unsignedQuantity"
            },
            "sscc": {
              "description": "The number on the label of each package.",
              "type": "array",
              "items": {
                "$ref": "common.schema.json#/$defs/sscc"
              }
            },
            "notes": {
              "$ref": "common.schema.json#/$defs/notes"
            }
          },
          "required": [
            "lineNumber",
            "packageCount",
            "packageType"
          ],
          "additionalProperties": false
        }
      }
    }
  }
};
