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
    }
  }
};
