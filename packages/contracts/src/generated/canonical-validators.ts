// @ts-nocheck: written by Ajv, whose types are in ../canonical-check.ts.
/**
 * The validators of the canonical documents, version 1, by document type.
 *
 * Generated from contracts/canonical/v1/*.schema.json by src/generate-types.ts.
 * Do not edit: change the contract, then run `pnpm --filter @libredi/contracts generate`.
 * The tests fail when this file is out of date.
 */
import lengthModule from "ajv/dist/runtime/ucs2length.js";
import { fullFormats } from "ajv-formats/dist/formats.js";

// Node.js gives the exports of a CommonJS module as its default, a bundler the default of them.
const ucs2length = lengthModule.default ?? lengthModule;

const schema31 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/order.schema.json","title":"Order","description":"A purchase order from a buyer to a supplier (canonical document, version 1).","type":"object","properties":{"documentType":{"description":"What the document is.","const":"order"},"schemaVersion":{"description":"The version of this schema.","const":1},"documentFunction":{"$ref":"common.schema.json#/$defs/documentFunction"},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"requestedDeliveryDate":{"$ref":"common.schema.json#/$defs/date"},"currency":{"$ref":"common.schema.json#/$defs/currency"},"parties":{"description":"`buyer` orders from `supplier`. `shipTo` receives the goods and `invoicee` the invoice, when they are not the buyer.","type":"object","properties":{"buyer":{"$ref":"common.schema.json#/$defs/party"},"supplier":{"$ref":"common.schema.json#/$defs/party"},"shipTo":{"$ref":"common.schema.json#/$defs/party"},"invoicee":{"$ref":"common.schema.json#/$defs/party"}},"required":["buyer","supplier"],"additionalProperties":false},"references":{"description":"What the order refers to, such as the contract it is placed under.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"}},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"What is ordered.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}}},"required":["documentType","schemaVersion","documentNumber","issueDate","parties","lines"],"additionalProperties":false,"$defs":{"line":{"title":"OrderLine","description":"`quantity` is the ordered quantity.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"quantity":{"$ref":"common.schema.json#/$defs/quantity"},"unitPrice":{"$ref":"common.schema.json#/$defs/unitPrice"},"requestedDeliveryDate":{"$ref":"common.schema.json#/$defs/date"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","quantity"],"additionalProperties":false}}};
const schema33 = {"title":"DocumentFunction","description":"Whether a document is the first one, replaces an earlier one with the same number or cancels it. Absent means original.","enum":["original","replacement","cancellation"]};
const schema34 = {"title":"Identifier","description":"A document number, item number or other reference chosen by a partner.","type":"string","minLength":1,"maxLength":70};
const schema35 = {"title":"Moment","description":"A date, or a date and time with a UTC offset (RFC 3339). A mapping adds the offset of the partner when the message has none.","anyOf":[{"type":"string","format":"date"},{"type":"string","format":"date-time"}]};
const schema36 = {"title":"CalendarDate","description":"A calendar date, YYYY-MM-DD, without a time zone: the day as the partners write it.","type":"string","format":"date"};
const schema37 = {"title":"CurrencyCode","description":"A currency: three upper-case letters (ISO 4217). The code list is not part of this schema.","type":"string","pattern":"^[A-Z]{3}$"};
const func1 = Object.prototype.hasOwnProperty;
const func2 = ucs2length;
const formats0 = fullFormats.date;
const formats2 = fullFormats["date-time"];
const pattern4 = new RegExp("^[A-Z]{3}$", "u");
const schema38 = {"title":"Party","description":"A company or a location. The GLN is the usual key; other identifiers (VAT number, SIRET) go in `identifiers`.","type":"object","properties":{"gln":{"$ref":"#/$defs/gln"},"name":{"$ref":"#/$defs/text"},"address":{"$ref":"#/$defs/address"},"identifiers":{"description":"Its other numbers, each with the scheme it belongs to.","type":"array","items":{"title":"PartyIdentifier","description":"A number of a party in a scheme that is not the GLN.","type":"object","properties":{"scheme":{"description":"Lower case name of the numbering scheme, for example vat or siret.","type":"string","pattern":"^[a-z][a-z0-9-]*$"},"value":{"$ref":"#/$defs/identifier"}},"required":["scheme","value"],"additionalProperties":false}}},"minProperties":1,"additionalProperties":false};
const schema39 = {"title":"Gln","description":"Global Location Number, 13 digits. Its check digit is not verified: a wrong one is for the partner to correct, not a reason to stop its message.","type":"string","pattern":"^[0-9]{13}$"};
const schema40 = {"title":"Text","description":"Text for people: a name, a street, a description, a reason.","type":"string","minLength":1,"maxLength":1000};
const pattern5 = new RegExp("^[0-9]{13}$", "u");
const pattern7 = new RegExp("^[a-z][a-z0-9-]*$", "u");
const schema41 = {"title":"Address","description":"A postal address. `street` holds the number and the street, with what completes them.","type":"object","properties":{"street":{"$ref":"#/$defs/text"},"city":{"$ref":"#/$defs/text"},"postalCode":{"$ref":"#/$defs/identifier"},"country":{"$ref":"#/$defs/country"}},"minProperties":1,"additionalProperties":false};
const schema45 = {"title":"CountryCode","description":"A country: two upper-case letters (ISO 3166-1 alpha-2). The code list is not part of this schema.","type":"string","pattern":"^[A-Z]{2}$"};
const pattern6 = new RegExp("^[A-Z]{2}$", "u");

function validate23(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate23.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate23.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "street") || (key0 === "city")) || (key0 === "postalCode")) || (key0 === "country"))){
validate23.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.street !== undefined){
let data0 = data.street;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate23.errors = [{instancePath:instancePath+"/street",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate23.errors = [{instancePath:instancePath+"/street",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate23.errors = [{instancePath:instancePath+"/street",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.city !== undefined){
let data1 = data.city;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate23.errors = [{instancePath:instancePath+"/city",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate23.errors = [{instancePath:instancePath+"/city",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate23.errors = [{instancePath:instancePath+"/city",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.postalCode !== undefined){
let data2 = data.postalCode;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate23.errors = [{instancePath:instancePath+"/postalCode",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate23.errors = [{instancePath:instancePath+"/postalCode",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate23.errors = [{instancePath:instancePath+"/postalCode",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.country !== undefined){
let data3 = data.country;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data3 === "string"){
if(!pattern6.test(data3)){
validate23.errors = [{instancePath:instancePath+"/country",schemaPath:"#/$defs/country/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{2}$"},message:"must match pattern \""+"^[A-Z]{2}$"+"\""}];
return false;
}
}
else {
validate23.errors = [{instancePath:instancePath+"/country",schemaPath:"#/$defs/country/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate23.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate23.errors = vErrors;
return errors === 0;
}
validate23.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate22(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate22.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate22.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate22.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate22.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate22.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate22.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate22.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate22.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate22.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate22.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate22.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate22.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate22.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate22.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate22.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate22.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate22.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate22.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate22.errors = vErrors;
return errors === 0;
}
validate22.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const schema47 = {"title":"Reference","description":"A pointer to another document, a contract or any other reference carried by the message. `label` says what an `other` reference is.","type":"object","properties":{"type":{"description":"What is referred to. The names are those of Libredi, which a mapping gives from the qualifier of the partner (RFF, DE 1153).","enum":["order","orderResponse","despatchAdvice","invoice","contract","other"]},"value":{"$ref":"#/$defs/identifier"},"label":{"$ref":"#/$defs/text"},"date":{"$ref":"#/$defs/date"}},"required":["type","value"],"additionalProperties":false};

function validate29(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate29.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate29.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate29.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate29.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate29.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate29.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate29.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate29.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate29.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate29.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate29.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate29.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate29.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate29.errors = vErrors;
return errors === 0;
}
validate29.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const schema51 = {"title":"Notes","description":"Free text, one entry per note.","type":"array","items":{"$ref":"#/$defs/text"}};

function validate31(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate31.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate31.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate31.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate31.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate31.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate31.errors = vErrors;
return errors === 0;
}
validate31.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema53 = {"title":"OrderLine","description":"`quantity` is the ordered quantity.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"quantity":{"$ref":"common.schema.json#/$defs/quantity"},"unitPrice":{"$ref":"common.schema.json#/$defs/unitPrice"},"requestedDeliveryDate":{"$ref":"common.schema.json#/$defs/date"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","quantity"],"additionalProperties":false};
const schema54 = {"title":"LineNumber","description":"Position of a line in its document, starting at 1.","type":"integer","minimum":1};
const schema55 = {"title":"Product","description":"Identifies an item by at least one of its GTIN, the supplier's number, the buyer's number or its description.","type":"object","properties":{"gtin":{"$ref":"#/$defs/gtin"},"supplierItemId":{"$ref":"#/$defs/identifier"},"buyerItemId":{"$ref":"#/$defs/identifier"},"description":{"$ref":"#/$defs/text"}},"minProperties":1,"additionalProperties":false};
const schema56 = {"title":"Gtin","description":"Global Trade Item Number: 8, 12, 13 or 14 digits. Its check digit is not verified.","type":"string","pattern":"^([0-9]{8}|[0-9]{12,14})$"};
const pattern8 = new RegExp("^([0-9]{8}|[0-9]{12,14})$", "u");

function validate34(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate34.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate34.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gtin") || (key0 === "supplierItemId")) || (key0 === "buyerItemId")) || (key0 === "description"))){
validate34.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gtin !== undefined){
let data0 = data.gtin;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern8.test(data0)){
validate34.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/pattern",keyword:"pattern",params:{pattern: "^([0-9]{8}|[0-9]{12,14})$"},message:"must match pattern \""+"^([0-9]{8}|[0-9]{12,14})$"+"\""}];
return false;
}
}
else {
validate34.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.supplierItemId !== undefined){
let data1 = data.supplierItemId;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate34.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate34.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate34.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.buyerItemId !== undefined){
let data2 = data.buyerItemId;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate34.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate34.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate34.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.description !== undefined){
let data3 = data.description;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data3 === "string"){
if(func2(data3) > 1000){
validate34.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate34.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate34.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate34.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate34.errors = vErrors;
return errors === 0;
}
validate34.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const schema60 = {"title":"Quantity","description":"How much, and the unit it is counted in. Without `unit`, the unit of the product as the partners agreed on it.","type":"object","properties":{"value":{"$ref":"#/$defs/decimal"},"unit":{"$ref":"#/$defs/unit"}},"required":["value"],"additionalProperties":false};
const schema61 = {"title":"Decimal","description":"A decimal number written as text, so that no digit is lost: no exponent, no thousands separator, a point as decimal mark, and at most 32 characters. Compare values as numbers: 5.5 and 5.50 are the same rate.","type":"string","maxLength":32,"pattern":"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$","examples":["12","2.50"]};
const schema62 = {"title":"UnitCode","description":"Unit of measure as a short upper-case code (UN/ECE Recommendation 20, for example PCE). The code list is not part of this schema.","type":"string","pattern":"^[A-Z0-9]{2,3}$"};
const pattern9 = new RegExp("^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$", "u");
const pattern10 = new RegExp("^[A-Z0-9]{2,3}$", "u");

function validate36(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate36.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate36.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate36.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate36.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data0)){
validate36.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate36.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate36.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate36.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate36.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate36.errors = vErrors;
return errors === 0;
}
validate36.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const schema63 = {"title":"UnitPrice","description":"Net price of `basisQuantity` units (one unit when absent), in the currency of the document.","type":"object","properties":{"amount":{"$ref":"#/$defs/unsignedDecimal"},"basisQuantity":{"$ref":"#/$defs/unsignedDecimal"}},"required":["amount"],"additionalProperties":false};
const schema64 = {"title":"UnsignedDecimal","description":"A decimal that cannot be negative: a price, a rate, the amount of a discount or a charge. At most 32 characters.","type":"string","maxLength":32,"pattern":"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"};
const pattern11 = new RegExp("^(0|[1-9][0-9]*)(\\.[0-9]+)?$", "u");

function validate38(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate38.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.amount === undefined) && (missing0 = "amount")){
validate38.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "amount") || (key0 === "basisQuantity"))){
validate38.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.amount !== undefined){
let data0 = data.amount;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate38.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data0)){
validate38.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate38.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.basisQuantity !== undefined){
let data1 = data.basisQuantity;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 32){
validate38.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data1)){
validate38.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate38.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate38.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate38.errors = vErrors;
return errors === 0;
}
validate38.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate33(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate33.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((((data.lineNumber === undefined) && (missing0 = "lineNumber")) || ((data.product === undefined) && (missing0 = "product"))) || ((data.quantity === undefined) && (missing0 = "quantity"))){
validate33.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((((key0 === "lineNumber") || (key0 === "product")) || (key0 === "quantity")) || (key0 === "unitPrice")) || (key0 === "requestedDeliveryDate")) || (key0 === "notes"))){
validate33.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.lineNumber !== undefined){
let data0 = data.lineNumber;
const _errs2 = errors;
const _errs3 = errors;
if(!(((typeof data0 == "number") && (!(data0 % 1) && !isNaN(data0))) && (isFinite(data0)))){
validate33.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs3){
if((typeof data0 == "number") && (isFinite(data0))){
if(data0 < 1 || isNaN(data0)){
validate33.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.product !== undefined){
const _errs5 = errors;
if(!(validate34(data.product, {instancePath:instancePath+"/product",parentData:data,parentDataProperty:"product",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate34.errors : vErrors.concat(validate34.errors);
errors = vErrors.length;
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.quantity !== undefined){
const _errs6 = errors;
if(!(validate36(data.quantity, {instancePath:instancePath+"/quantity",parentData:data,parentDataProperty:"quantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate36.errors : vErrors.concat(validate36.errors);
errors = vErrors.length;
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unitPrice !== undefined){
const _errs7 = errors;
if(!(validate38(data.unitPrice, {instancePath:instancePath+"/unitPrice",parentData:data,parentDataProperty:"unitPrice",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate38.errors : vErrors.concat(validate38.errors);
errors = vErrors.length;
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.requestedDeliveryDate !== undefined){
let data4 = data.requestedDeliveryDate;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(errors === _errs9){
if(typeof data4 === "string"){
if(!(formats0.validate(data4))){
validate33.errors = [{instancePath:instancePath+"/requestedDeliveryDate",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate33.errors = [{instancePath:instancePath+"/requestedDeliveryDate",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs11 = errors;
if(!(validate31(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate31.errors : vErrors.concat(validate31.errors);
errors = vErrors.length;
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
else {
validate33.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate33.errors = vErrors;
return errors === 0;
}
validate33.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate20(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/order.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate20.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((((((data.documentType === undefined) && (missing0 = "documentType")) || ((data.schemaVersion === undefined) && (missing0 = "schemaVersion"))) || ((data.documentNumber === undefined) && (missing0 = "documentNumber"))) || ((data.issueDate === undefined) && (missing0 = "issueDate"))) || ((data.parties === undefined) && (missing0 = "parties"))) || ((data.lines === undefined) && (missing0 = "lines"))){
validate20.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(func1.call(schema31.properties, key0))){
validate20.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.documentType !== undefined){
const _errs2 = errors;
if("order" !== data.documentType){
validate20.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "order"},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.schemaVersion !== undefined){
const _errs3 = errors;
if(1 !== data.schemaVersion){
validate20.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentFunction !== undefined){
let data2 = data.documentFunction;
const _errs4 = errors;
if(!(((data2 === "original") || (data2 === "replacement")) || (data2 === "cancellation"))){
validate20.errors = [{instancePath:instancePath+"/documentFunction",schemaPath:"common.schema.json#/$defs/documentFunction/enum",keyword:"enum",params:{allowedValues: schema33.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentNumber !== undefined){
let data3 = data.documentNumber;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data3 === "string"){
if(func2(data3) > 70){
validate20.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate20.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate20.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.issueDate !== undefined){
let data4 = data.issueDate;
const _errs9 = errors;
const _errs11 = errors;
let valid4 = false;
const _errs12 = errors;
if(errors === _errs12){
if(errors === _errs12){
if(typeof data4 === "string"){
if(!(formats0.validate(data4))){
const err0 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
}
else {
const err1 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
}
}
var _valid0 = _errs12 === errors;
valid4 = valid4 || _valid0;
const _errs14 = errors;
if(errors === _errs14){
if(errors === _errs14){
if(typeof data4 === "string"){
if(!(formats2.validate(data4))){
const err2 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
else {
const err3 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
}
var _valid0 = _errs14 === errors;
valid4 = valid4 || _valid0;
if(!valid4){
const err4 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
validate20.errors = vErrors;
return false;
}
else {
errors = _errs11;
if(vErrors !== null){
if(_errs11){
vErrors.length = _errs11;
}
else {
vErrors = null;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.requestedDeliveryDate !== undefined){
let data5 = data.requestedDeliveryDate;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(errors === _errs17){
if(typeof data5 === "string"){
if(!(formats0.validate(data5))){
validate20.errors = [{instancePath:instancePath+"/requestedDeliveryDate",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate20.errors = [{instancePath:instancePath+"/requestedDeliveryDate",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs16 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.currency !== undefined){
let data6 = data.currency;
const _errs19 = errors;
const _errs20 = errors;
if(errors === _errs20){
if(typeof data6 === "string"){
if(!pattern4.test(data6)){
validate20.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{3}$"},message:"must match pattern \""+"^[A-Z]{3}$"+"\""}];
return false;
}
}
else {
validate20.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs19 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.parties !== undefined){
let data7 = data.parties;
const _errs22 = errors;
if(errors === _errs22){
if(data7 && typeof data7 == "object" && !Array.isArray(data7)){
let missing1;
if(((data7.buyer === undefined) && (missing1 = "buyer")) || ((data7.supplier === undefined) && (missing1 = "supplier"))){
validate20.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
else {
const _errs24 = errors;
for(const key1 in data7){
if(!((((key1 === "buyer") || (key1 === "supplier")) || (key1 === "shipTo")) || (key1 === "invoicee"))){
validate20.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs24 === errors){
if(data7.buyer !== undefined){
const _errs25 = errors;
if(!(validate22(data7.buyer, {instancePath:instancePath+"/parties/buyer",parentData:data7,parentDataProperty:"buyer",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate22.errors : vErrors.concat(validate22.errors);
errors = vErrors.length;
}
var valid7 = _errs25 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data7.supplier !== undefined){
const _errs26 = errors;
if(!(validate22(data7.supplier, {instancePath:instancePath+"/parties/supplier",parentData:data7,parentDataProperty:"supplier",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate22.errors : vErrors.concat(validate22.errors);
errors = vErrors.length;
}
var valid7 = _errs26 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data7.shipTo !== undefined){
const _errs27 = errors;
if(!(validate22(data7.shipTo, {instancePath:instancePath+"/parties/shipTo",parentData:data7,parentDataProperty:"shipTo",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate22.errors : vErrors.concat(validate22.errors);
errors = vErrors.length;
}
var valid7 = _errs27 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data7.invoicee !== undefined){
const _errs28 = errors;
if(!(validate22(data7.invoicee, {instancePath:instancePath+"/parties/invoicee",parentData:data7,parentDataProperty:"invoicee",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate22.errors : vErrors.concat(validate22.errors);
errors = vErrors.length;
}
var valid7 = _errs28 === errors;
}
else {
var valid7 = true;
}
}
}
}
}
}
}
else {
validate20.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs22 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.references !== undefined){
let data12 = data.references;
const _errs29 = errors;
if(errors === _errs29){
if(Array.isArray(data12)){
var valid8 = true;
const len0 = data12.length;
for(let i0=0; i0<len0; i0++){
const _errs31 = errors;
if(!(validate29(data12[i0], {instancePath:instancePath+"/references/" + i0,parentData:data12,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate29.errors : vErrors.concat(validate29.errors);
errors = vErrors.length;
}
var valid8 = _errs31 === errors;
if(!valid8){
break;
}
}
}
else {
validate20.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs29 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs32 = errors;
if(!(validate31(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate31.errors : vErrors.concat(validate31.errors);
errors = vErrors.length;
}
var valid0 = _errs32 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.lines !== undefined){
let data15 = data.lines;
const _errs33 = errors;
if(errors === _errs33){
if(Array.isArray(data15)){
if(data15.length < 1){
validate20.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid9 = true;
const len1 = data15.length;
for(let i1=0; i1<len1; i1++){
const _errs35 = errors;
if(!(validate33(data15[i1], {instancePath:instancePath+"/lines/" + i1,parentData:data15,parentDataProperty:i1,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate33.errors : vErrors.concat(validate33.errors);
errors = vErrors.length;
}
var valid9 = _errs35 === errors;
if(!valid9){
break;
}
}
}
}
else {
validate20.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs33 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate20.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate20.errors = vErrors;
return errors === 0;
}
validate20.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


const schema67 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/order-response.schema.json","title":"OrderResponse","description":"The answer of a supplier to an order: accepted, changed or rejected, as a whole and line by line (canonical document, version 1).","type":"object","properties":{"documentType":{"description":"What the document is.","const":"orderResponse"},"schemaVersion":{"description":"The version of this schema.","const":1},"documentFunction":{"$ref":"common.schema.json#/$defs/documentFunction"},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"responseStatus":{"description":"The answer to the order as a whole: accepted as it is, accepted with changes, or rejected.","enum":["accepted","changed","rejected"]},"confirmedDeliveryDate":{"$ref":"common.schema.json#/$defs/date"},"currency":{"$ref":"common.schema.json#/$defs/currency"},"parties":{"description":"The buyer and the supplier of the order, and where it is delivered (`shipTo`) when it is not to the buyer.","type":"object","properties":{"buyer":{"$ref":"common.schema.json#/$defs/party"},"supplier":{"$ref":"common.schema.json#/$defs/party"},"shipTo":{"$ref":"common.schema.json#/$defs/party"}},"required":["buyer","supplier"],"additionalProperties":false},"references":{"description":"Includes the reference to the order that is answered.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"}},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"The answer to each line of the order.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}}},"required":["documentType","schemaVersion","documentNumber","issueDate","responseStatus","parties","lines"],"additionalProperties":false,"$defs":{"line":{"title":"OrderResponseLine","description":"`orderedQuantity` is what the order asked for and `confirmedQuantity` what will be delivered. `confirmedQuantity` is zero for a rejected line, and `unitPrice` is the confirmed price.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"status":{"description":"The answer to this line: accepted as it is, accepted with changes, or rejected.","enum":["accepted","changed","rejected"]},"orderedQuantity":{"$ref":"common.schema.json#/$defs/quantity"},"confirmedQuantity":{"$ref":"common.schema.json#/$defs/quantity"},"unitPrice":{"$ref":"common.schema.json#/$defs/unitPrice"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","status"],"additionalProperties":false}}};

function validate43(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate43.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate43.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate43.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate43.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate43.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate43.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate43.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate43.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate43.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate43.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate43.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate43.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate43.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate43.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate43.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate43.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate43.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate43.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate43.errors = vErrors;
return errors === 0;
}
validate43.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate48(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate48.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate48.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate48.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate48.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate48.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate48.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate48.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate48.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate48.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate48.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate48.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate48.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate48.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate48.errors = vErrors;
return errors === 0;
}
validate48.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate50(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate50.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate50.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate50.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate50.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate50.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate50.errors = vErrors;
return errors === 0;
}
validate50.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema83 = {"title":"OrderResponseLine","description":"`orderedQuantity` is what the order asked for and `confirmedQuantity` what will be delivered. `confirmedQuantity` is zero for a rejected line, and `unitPrice` is the confirmed price.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"status":{"description":"The answer to this line: accepted as it is, accepted with changes, or rejected.","enum":["accepted","changed","rejected"]},"orderedQuantity":{"$ref":"common.schema.json#/$defs/quantity"},"confirmedQuantity":{"$ref":"common.schema.json#/$defs/quantity"},"unitPrice":{"$ref":"common.schema.json#/$defs/unitPrice"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","status"],"additionalProperties":false};

function validate53(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate53.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate53.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gtin") || (key0 === "supplierItemId")) || (key0 === "buyerItemId")) || (key0 === "description"))){
validate53.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gtin !== undefined){
let data0 = data.gtin;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern8.test(data0)){
validate53.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/pattern",keyword:"pattern",params:{pattern: "^([0-9]{8}|[0-9]{12,14})$"},message:"must match pattern \""+"^([0-9]{8}|[0-9]{12,14})$"+"\""}];
return false;
}
}
else {
validate53.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.supplierItemId !== undefined){
let data1 = data.supplierItemId;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate53.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate53.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate53.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.buyerItemId !== undefined){
let data2 = data.buyerItemId;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate53.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate53.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate53.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.description !== undefined){
let data3 = data.description;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data3 === "string"){
if(func2(data3) > 1000){
validate53.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate53.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate53.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate53.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate53.errors = vErrors;
return errors === 0;
}
validate53.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate55(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate55.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate55.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate55.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate55.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data0)){
validate55.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate55.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate55.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate55.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate55.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate55.errors = vErrors;
return errors === 0;
}
validate55.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate58(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate58.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.amount === undefined) && (missing0 = "amount")){
validate58.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "amount") || (key0 === "basisQuantity"))){
validate58.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.amount !== undefined){
let data0 = data.amount;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate58.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data0)){
validate58.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate58.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.basisQuantity !== undefined){
let data1 = data.basisQuantity;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 32){
validate58.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data1)){
validate58.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate58.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate58.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate58.errors = vErrors;
return errors === 0;
}
validate58.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate52(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate52.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((((data.lineNumber === undefined) && (missing0 = "lineNumber")) || ((data.product === undefined) && (missing0 = "product"))) || ((data.status === undefined) && (missing0 = "status"))){
validate52.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(((((((key0 === "lineNumber") || (key0 === "product")) || (key0 === "status")) || (key0 === "orderedQuantity")) || (key0 === "confirmedQuantity")) || (key0 === "unitPrice")) || (key0 === "notes"))){
validate52.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.lineNumber !== undefined){
let data0 = data.lineNumber;
const _errs2 = errors;
const _errs3 = errors;
if(!(((typeof data0 == "number") && (!(data0 % 1) && !isNaN(data0))) && (isFinite(data0)))){
validate52.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs3){
if((typeof data0 == "number") && (isFinite(data0))){
if(data0 < 1 || isNaN(data0)){
validate52.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.product !== undefined){
const _errs5 = errors;
if(!(validate53(data.product, {instancePath:instancePath+"/product",parentData:data,parentDataProperty:"product",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate53.errors : vErrors.concat(validate53.errors);
errors = vErrors.length;
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.status !== undefined){
let data2 = data.status;
const _errs6 = errors;
if(!(((data2 === "accepted") || (data2 === "changed")) || (data2 === "rejected"))){
validate52.errors = [{instancePath:instancePath+"/status",schemaPath:"#/properties/status/enum",keyword:"enum",params:{allowedValues: schema83.properties.status.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.orderedQuantity !== undefined){
const _errs7 = errors;
if(!(validate55(data.orderedQuantity, {instancePath:instancePath+"/orderedQuantity",parentData:data,parentDataProperty:"orderedQuantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate55.errors : vErrors.concat(validate55.errors);
errors = vErrors.length;
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.confirmedQuantity !== undefined){
const _errs8 = errors;
if(!(validate55(data.confirmedQuantity, {instancePath:instancePath+"/confirmedQuantity",parentData:data,parentDataProperty:"confirmedQuantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate55.errors : vErrors.concat(validate55.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unitPrice !== undefined){
const _errs9 = errors;
if(!(validate58(data.unitPrice, {instancePath:instancePath+"/unitPrice",parentData:data,parentDataProperty:"unitPrice",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate58.errors : vErrors.concat(validate58.errors);
errors = vErrors.length;
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs10 = errors;
if(!(validate50(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate50.errors : vErrors.concat(validate50.errors);
errors = vErrors.length;
}
var valid0 = _errs10 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
else {
validate52.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate52.errors = vErrors;
return errors === 0;
}
validate52.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate42(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/order-response.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate42.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((((((((data.documentType === undefined) && (missing0 = "documentType")) || ((data.schemaVersion === undefined) && (missing0 = "schemaVersion"))) || ((data.documentNumber === undefined) && (missing0 = "documentNumber"))) || ((data.issueDate === undefined) && (missing0 = "issueDate"))) || ((data.responseStatus === undefined) && (missing0 = "responseStatus"))) || ((data.parties === undefined) && (missing0 = "parties"))) || ((data.lines === undefined) && (missing0 = "lines"))){
validate42.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(func1.call(schema67.properties, key0))){
validate42.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.documentType !== undefined){
const _errs2 = errors;
if("orderResponse" !== data.documentType){
validate42.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "orderResponse"},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.schemaVersion !== undefined){
const _errs3 = errors;
if(1 !== data.schemaVersion){
validate42.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentFunction !== undefined){
let data2 = data.documentFunction;
const _errs4 = errors;
if(!(((data2 === "original") || (data2 === "replacement")) || (data2 === "cancellation"))){
validate42.errors = [{instancePath:instancePath+"/documentFunction",schemaPath:"common.schema.json#/$defs/documentFunction/enum",keyword:"enum",params:{allowedValues: schema33.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentNumber !== undefined){
let data3 = data.documentNumber;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data3 === "string"){
if(func2(data3) > 70){
validate42.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate42.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate42.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.issueDate !== undefined){
let data4 = data.issueDate;
const _errs9 = errors;
const _errs11 = errors;
let valid4 = false;
const _errs12 = errors;
if(errors === _errs12){
if(errors === _errs12){
if(typeof data4 === "string"){
if(!(formats0.validate(data4))){
const err0 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
}
else {
const err1 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
}
}
var _valid0 = _errs12 === errors;
valid4 = valid4 || _valid0;
const _errs14 = errors;
if(errors === _errs14){
if(errors === _errs14){
if(typeof data4 === "string"){
if(!(formats2.validate(data4))){
const err2 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
else {
const err3 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
}
var _valid0 = _errs14 === errors;
valid4 = valid4 || _valid0;
if(!valid4){
const err4 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
validate42.errors = vErrors;
return false;
}
else {
errors = _errs11;
if(vErrors !== null){
if(_errs11){
vErrors.length = _errs11;
}
else {
vErrors = null;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.responseStatus !== undefined){
let data5 = data.responseStatus;
const _errs16 = errors;
if(!(((data5 === "accepted") || (data5 === "changed")) || (data5 === "rejected"))){
validate42.errors = [{instancePath:instancePath+"/responseStatus",schemaPath:"#/properties/responseStatus/enum",keyword:"enum",params:{allowedValues: schema67.properties.responseStatus.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs16 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.confirmedDeliveryDate !== undefined){
let data6 = data.confirmedDeliveryDate;
const _errs17 = errors;
const _errs18 = errors;
if(errors === _errs18){
if(errors === _errs18){
if(typeof data6 === "string"){
if(!(formats0.validate(data6))){
validate42.errors = [{instancePath:instancePath+"/confirmedDeliveryDate",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate42.errors = [{instancePath:instancePath+"/confirmedDeliveryDate",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs17 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.currency !== undefined){
let data7 = data.currency;
const _errs20 = errors;
const _errs21 = errors;
if(errors === _errs21){
if(typeof data7 === "string"){
if(!pattern4.test(data7)){
validate42.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{3}$"},message:"must match pattern \""+"^[A-Z]{3}$"+"\""}];
return false;
}
}
else {
validate42.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs20 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.parties !== undefined){
let data8 = data.parties;
const _errs23 = errors;
if(errors === _errs23){
if(data8 && typeof data8 == "object" && !Array.isArray(data8)){
let missing1;
if(((data8.buyer === undefined) && (missing1 = "buyer")) || ((data8.supplier === undefined) && (missing1 = "supplier"))){
validate42.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
else {
const _errs25 = errors;
for(const key1 in data8){
if(!(((key1 === "buyer") || (key1 === "supplier")) || (key1 === "shipTo"))){
validate42.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs25 === errors){
if(data8.buyer !== undefined){
const _errs26 = errors;
if(!(validate43(data8.buyer, {instancePath:instancePath+"/parties/buyer",parentData:data8,parentDataProperty:"buyer",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate43.errors : vErrors.concat(validate43.errors);
errors = vErrors.length;
}
var valid7 = _errs26 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data8.supplier !== undefined){
const _errs27 = errors;
if(!(validate43(data8.supplier, {instancePath:instancePath+"/parties/supplier",parentData:data8,parentDataProperty:"supplier",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate43.errors : vErrors.concat(validate43.errors);
errors = vErrors.length;
}
var valid7 = _errs27 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data8.shipTo !== undefined){
const _errs28 = errors;
if(!(validate43(data8.shipTo, {instancePath:instancePath+"/parties/shipTo",parentData:data8,parentDataProperty:"shipTo",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate43.errors : vErrors.concat(validate43.errors);
errors = vErrors.length;
}
var valid7 = _errs28 === errors;
}
else {
var valid7 = true;
}
}
}
}
}
}
else {
validate42.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs23 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.references !== undefined){
let data12 = data.references;
const _errs29 = errors;
if(errors === _errs29){
if(Array.isArray(data12)){
var valid8 = true;
const len0 = data12.length;
for(let i0=0; i0<len0; i0++){
const _errs31 = errors;
if(!(validate48(data12[i0], {instancePath:instancePath+"/references/" + i0,parentData:data12,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate48.errors : vErrors.concat(validate48.errors);
errors = vErrors.length;
}
var valid8 = _errs31 === errors;
if(!valid8){
break;
}
}
}
else {
validate42.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs29 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs32 = errors;
if(!(validate50(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate50.errors : vErrors.concat(validate50.errors);
errors = vErrors.length;
}
var valid0 = _errs32 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.lines !== undefined){
let data15 = data.lines;
const _errs33 = errors;
if(errors === _errs33){
if(Array.isArray(data15)){
if(data15.length < 1){
validate42.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid9 = true;
const len1 = data15.length;
for(let i1=0; i1<len1; i1++){
const _errs35 = errors;
if(!(validate52(data15[i1], {instancePath:instancePath+"/lines/" + i1,parentData:data15,parentDataProperty:i1,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate52.errors : vErrors.concat(validate52.errors);
errors = vErrors.length;
}
var valid9 = _errs35 === errors;
if(!valid9){
break;
}
}
}
}
else {
validate42.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs33 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate42.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate42.errors = vErrors;
return errors === 0;
}
validate42.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


const schema96 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/despatch-advice.schema.json","title":"DespatchAdvice","description":"A supplier's notice that goods are on their way: what is shipped, and optionally how it is packed, down to the SSCC of each logistic unit (canonical document, version 1).","type":"object","properties":{"documentType":{"description":"What the document is.","const":"despatchAdvice"},"schemaVersion":{"description":"The version of this schema.","const":1},"documentFunction":{"$ref":"common.schema.json#/$defs/documentFunction"},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"despatchDate":{"$ref":"common.schema.json#/$defs/moment"},"estimatedDeliveryDate":{"$ref":"common.schema.json#/$defs/moment"},"parties":{"description":"The buyer and the supplier of the goods, where they leave from (`shipFrom`) and where they go (`shipTo`), when these are other places.","type":"object","properties":{"supplier":{"$ref":"common.schema.json#/$defs/party"},"buyer":{"$ref":"common.schema.json#/$defs/party"},"shipFrom":{"$ref":"common.schema.json#/$defs/party"},"shipTo":{"$ref":"common.schema.json#/$defs/party"}},"required":["buyer","supplier"],"additionalProperties":false},"references":{"description":"Includes the orders that are delivered.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"}},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"What is despatched. With `packages`, each line has its own number, which their contents name.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}},"packages":{"description":"The logistic units, outermost first. Their contents point at the lines above.","type":"array","items":{"$ref":"common.schema.json#/$defs/package"}}},"required":["documentType","schemaVersion","documentNumber","issueDate","parties","lines"],"additionalProperties":false,"$defs":{"line":{"title":"DespatchLine","description":"`quantity` is the despatched quantity.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"quantity":{"$ref":"common.schema.json#/$defs/quantity"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","quantity"],"additionalProperties":false}}};

function validate63(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate63.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate63.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate63.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate63.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate63.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate63.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate63.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate63.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate63.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate63.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate63.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate63.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate63.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate63.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate63.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate63.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate63.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate63.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate63.errors = vErrors;
return errors === 0;
}
validate63.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate69(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate69.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate69.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate69.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate69.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate69.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate69.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate69.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate69.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate69.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate69.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate69.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate69.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate69.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate69.errors = vErrors;
return errors === 0;
}
validate69.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate71(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate71.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate71.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate71.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate71.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate71.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate71.errors = vErrors;
return errors === 0;
}
validate71.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema112 = {"title":"DespatchLine","description":"`quantity` is the despatched quantity.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"quantity":{"$ref":"common.schema.json#/$defs/quantity"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","quantity"],"additionalProperties":false};

function validate74(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate74.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate74.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gtin") || (key0 === "supplierItemId")) || (key0 === "buyerItemId")) || (key0 === "description"))){
validate74.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gtin !== undefined){
let data0 = data.gtin;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern8.test(data0)){
validate74.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/pattern",keyword:"pattern",params:{pattern: "^([0-9]{8}|[0-9]{12,14})$"},message:"must match pattern \""+"^([0-9]{8}|[0-9]{12,14})$"+"\""}];
return false;
}
}
else {
validate74.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.supplierItemId !== undefined){
let data1 = data.supplierItemId;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate74.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate74.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate74.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.buyerItemId !== undefined){
let data2 = data.buyerItemId;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate74.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate74.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate74.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.description !== undefined){
let data3 = data.description;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data3 === "string"){
if(func2(data3) > 1000){
validate74.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate74.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate74.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate74.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate74.errors = vErrors;
return errors === 0;
}
validate74.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate76(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate76.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate76.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate76.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate76.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data0)){
validate76.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate76.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate76.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate76.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate76.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate76.errors = vErrors;
return errors === 0;
}
validate76.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate73(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate73.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((((data.lineNumber === undefined) && (missing0 = "lineNumber")) || ((data.product === undefined) && (missing0 = "product"))) || ((data.quantity === undefined) && (missing0 = "quantity"))){
validate73.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "lineNumber") || (key0 === "product")) || (key0 === "quantity")) || (key0 === "notes"))){
validate73.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.lineNumber !== undefined){
let data0 = data.lineNumber;
const _errs2 = errors;
const _errs3 = errors;
if(!(((typeof data0 == "number") && (!(data0 % 1) && !isNaN(data0))) && (isFinite(data0)))){
validate73.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs3){
if((typeof data0 == "number") && (isFinite(data0))){
if(data0 < 1 || isNaN(data0)){
validate73.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.product !== undefined){
const _errs5 = errors;
if(!(validate74(data.product, {instancePath:instancePath+"/product",parentData:data,parentDataProperty:"product",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate74.errors : vErrors.concat(validate74.errors);
errors = vErrors.length;
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.quantity !== undefined){
const _errs6 = errors;
if(!(validate76(data.quantity, {instancePath:instancePath+"/quantity",parentData:data,parentDataProperty:"quantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate76.errors : vErrors.concat(validate76.errors);
errors = vErrors.length;
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs7 = errors;
if(!(validate71(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate71.errors : vErrors.concat(validate71.errors);
errors = vErrors.length;
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate73.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate73.errors = vErrors;
return errors === 0;
}
validate73.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const schema122 = {"title":"Package","description":"A logistic unit, with the lines it holds and the packages inside it (a pallet holding cartons).","type":"object","properties":{"sscc":{"$ref":"#/$defs/sscc"},"type":{"description":"What the unit is. The names are those of Libredi, which a mapping gives from the code of the partner (PAC, DE 7065).","enum":["pallet","carton","container","other"]},"contents":{"description":"The goods held directly by the package, not those of the packages inside it.","type":"array","items":{"title":"PackageContent","description":"A quantity of the despatch line `lineNumber` held by the package.","type":"object","properties":{"lineNumber":{"$ref":"#/$defs/lineNumber"},"quantity":{"$ref":"#/$defs/quantity"},"batchNumber":{"$ref":"#/$defs/identifier"},"expiryDate":{"$ref":"#/$defs/date"}},"required":["lineNumber","quantity"],"additionalProperties":false}},"packages":{"description":"The packages inside this one.","type":"array","items":{"$ref":"#/$defs/package"}}},"minProperties":1,"additionalProperties":false};
const schema123 = {"title":"Sscc","description":"Serial Shipping Container Code, 18 digits. Its check digit is not verified.","type":"string","pattern":"^[0-9]{18}$"};
const pattern26 = new RegExp("^[0-9]{18}$", "u");

function validate81(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate81.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate81.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate81.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate81.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data0)){
validate81.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate81.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate81.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate81.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate81.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate81.errors = vErrors;
return errors === 0;
}
validate81.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const wrapper0 = {validate: validate80};

function validate80(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate80.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate80.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "sscc") || (key0 === "type")) || (key0 === "contents")) || (key0 === "packages"))){
validate80.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.sscc !== undefined){
let data0 = data.sscc;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern26.test(data0)){
validate80.errors = [{instancePath:instancePath+"/sscc",schemaPath:"#/$defs/sscc/pattern",keyword:"pattern",params:{pattern: "^[0-9]{18}$"},message:"must match pattern \""+"^[0-9]{18}$"+"\""}];
return false;
}
}
else {
validate80.errors = [{instancePath:instancePath+"/sscc",schemaPath:"#/$defs/sscc/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.type !== undefined){
let data1 = data.type;
const _errs5 = errors;
if(!((((data1 === "pallet") || (data1 === "carton")) || (data1 === "container")) || (data1 === "other"))){
validate80.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema122.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.contents !== undefined){
let data2 = data.contents;
const _errs6 = errors;
if(errors === _errs6){
if(Array.isArray(data2)){
var valid2 = true;
const len0 = data2.length;
for(let i0=0; i0<len0; i0++){
let data3 = data2[i0];
const _errs8 = errors;
if(errors === _errs8){
if(data3 && typeof data3 == "object" && !Array.isArray(data3)){
let missing0;
if(((data3.lineNumber === undefined) && (missing0 = "lineNumber")) || ((data3.quantity === undefined) && (missing0 = "quantity"))){
validate80.errors = [{instancePath:instancePath+"/contents/" + i0,schemaPath:"#/properties/contents/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs10 = errors;
for(const key1 in data3){
if(!((((key1 === "lineNumber") || (key1 === "quantity")) || (key1 === "batchNumber")) || (key1 === "expiryDate"))){
validate80.errors = [{instancePath:instancePath+"/contents/" + i0,schemaPath:"#/properties/contents/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs10 === errors){
if(data3.lineNumber !== undefined){
let data4 = data3.lineNumber;
const _errs11 = errors;
const _errs12 = errors;
if(!(((typeof data4 == "number") && (!(data4 % 1) && !isNaN(data4))) && (isFinite(data4)))){
validate80.errors = [{instancePath:instancePath+"/contents/" + i0+"/lineNumber",schemaPath:"#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs12){
if((typeof data4 == "number") && (isFinite(data4))){
if(data4 < 1 || isNaN(data4)){
validate80.errors = [{instancePath:instancePath+"/contents/" + i0+"/lineNumber",schemaPath:"#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid3 = _errs11 === errors;
}
else {
var valid3 = true;
}
if(valid3){
if(data3.quantity !== undefined){
const _errs14 = errors;
if(!(validate81(data3.quantity, {instancePath:instancePath+"/contents/" + i0+"/quantity",parentData:data3,parentDataProperty:"quantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate81.errors : vErrors.concat(validate81.errors);
errors = vErrors.length;
}
var valid3 = _errs14 === errors;
}
else {
var valid3 = true;
}
if(valid3){
if(data3.batchNumber !== undefined){
let data6 = data3.batchNumber;
const _errs15 = errors;
const _errs16 = errors;
if(errors === _errs16){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate80.errors = [{instancePath:instancePath+"/contents/" + i0+"/batchNumber",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate80.errors = [{instancePath:instancePath+"/contents/" + i0+"/batchNumber",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate80.errors = [{instancePath:instancePath+"/contents/" + i0+"/batchNumber",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid3 = _errs15 === errors;
}
else {
var valid3 = true;
}
if(valid3){
if(data3.expiryDate !== undefined){
let data7 = data3.expiryDate;
const _errs18 = errors;
const _errs19 = errors;
if(errors === _errs19){
if(errors === _errs19){
if(typeof data7 === "string"){
if(!(formats0.validate(data7))){
validate80.errors = [{instancePath:instancePath+"/contents/" + i0+"/expiryDate",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate80.errors = [{instancePath:instancePath+"/contents/" + i0+"/expiryDate",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid3 = _errs18 === errors;
}
else {
var valid3 = true;
}
}
}
}
}
}
}
else {
validate80.errors = [{instancePath:instancePath+"/contents/" + i0,schemaPath:"#/properties/contents/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid2 = _errs8 === errors;
if(!valid2){
break;
}
}
}
else {
validate80.errors = [{instancePath:instancePath+"/contents",schemaPath:"#/properties/contents/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.packages !== undefined){
let data8 = data.packages;
const _errs21 = errors;
if(errors === _errs21){
if(Array.isArray(data8)){
var valid7 = true;
const len1 = data8.length;
for(let i1=0; i1<len1; i1++){
const _errs23 = errors;
if(!(wrapper0.validate(data8[i1], {instancePath:instancePath+"/packages/" + i1,parentData:data8,parentDataProperty:i1,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? wrapper0.validate.errors : vErrors.concat(wrapper0.validate.errors);
errors = vErrors.length;
}
var valid7 = _errs23 === errors;
if(!valid7){
break;
}
}
}
else {
validate80.errors = [{instancePath:instancePath+"/packages",schemaPath:"#/properties/packages/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs21 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate80.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate80.errors = vErrors;
return errors === 0;
}
validate80.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate62(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/despatch-advice.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate62.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((((((data.documentType === undefined) && (missing0 = "documentType")) || ((data.schemaVersion === undefined) && (missing0 = "schemaVersion"))) || ((data.documentNumber === undefined) && (missing0 = "documentNumber"))) || ((data.issueDate === undefined) && (missing0 = "issueDate"))) || ((data.parties === undefined) && (missing0 = "parties"))) || ((data.lines === undefined) && (missing0 = "lines"))){
validate62.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(func1.call(schema96.properties, key0))){
validate62.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.documentType !== undefined){
const _errs2 = errors;
if("despatchAdvice" !== data.documentType){
validate62.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "despatchAdvice"},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.schemaVersion !== undefined){
const _errs3 = errors;
if(1 !== data.schemaVersion){
validate62.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentFunction !== undefined){
let data2 = data.documentFunction;
const _errs4 = errors;
if(!(((data2 === "original") || (data2 === "replacement")) || (data2 === "cancellation"))){
validate62.errors = [{instancePath:instancePath+"/documentFunction",schemaPath:"common.schema.json#/$defs/documentFunction/enum",keyword:"enum",params:{allowedValues: schema33.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentNumber !== undefined){
let data3 = data.documentNumber;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data3 === "string"){
if(func2(data3) > 70){
validate62.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate62.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate62.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.issueDate !== undefined){
let data4 = data.issueDate;
const _errs9 = errors;
const _errs11 = errors;
let valid4 = false;
const _errs12 = errors;
if(errors === _errs12){
if(errors === _errs12){
if(typeof data4 === "string"){
if(!(formats0.validate(data4))){
const err0 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
}
else {
const err1 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
}
}
var _valid0 = _errs12 === errors;
valid4 = valid4 || _valid0;
const _errs14 = errors;
if(errors === _errs14){
if(errors === _errs14){
if(typeof data4 === "string"){
if(!(formats2.validate(data4))){
const err2 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
else {
const err3 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
}
var _valid0 = _errs14 === errors;
valid4 = valid4 || _valid0;
if(!valid4){
const err4 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
validate62.errors = vErrors;
return false;
}
else {
errors = _errs11;
if(vErrors !== null){
if(_errs11){
vErrors.length = _errs11;
}
else {
vErrors = null;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.despatchDate !== undefined){
let data5 = data.despatchDate;
const _errs16 = errors;
const _errs18 = errors;
let valid6 = false;
const _errs19 = errors;
if(errors === _errs19){
if(errors === _errs19){
if(typeof data5 === "string"){
if(!(formats0.validate(data5))){
const err5 = {instancePath:instancePath+"/despatchDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err5];
}
else {
vErrors.push(err5);
}
errors++;
}
}
else {
const err6 = {instancePath:instancePath+"/despatchDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err6];
}
else {
vErrors.push(err6);
}
errors++;
}
}
}
var _valid1 = _errs19 === errors;
valid6 = valid6 || _valid1;
const _errs21 = errors;
if(errors === _errs21){
if(errors === _errs21){
if(typeof data5 === "string"){
if(!(formats2.validate(data5))){
const err7 = {instancePath:instancePath+"/despatchDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err7];
}
else {
vErrors.push(err7);
}
errors++;
}
}
else {
const err8 = {instancePath:instancePath+"/despatchDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err8];
}
else {
vErrors.push(err8);
}
errors++;
}
}
}
var _valid1 = _errs21 === errors;
valid6 = valid6 || _valid1;
if(!valid6){
const err9 = {instancePath:instancePath+"/despatchDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err9];
}
else {
vErrors.push(err9);
}
errors++;
validate62.errors = vErrors;
return false;
}
else {
errors = _errs18;
if(vErrors !== null){
if(_errs18){
vErrors.length = _errs18;
}
else {
vErrors = null;
}
}
}
var valid0 = _errs16 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.estimatedDeliveryDate !== undefined){
let data6 = data.estimatedDeliveryDate;
const _errs23 = errors;
const _errs25 = errors;
let valid8 = false;
const _errs26 = errors;
if(errors === _errs26){
if(errors === _errs26){
if(typeof data6 === "string"){
if(!(formats0.validate(data6))){
const err10 = {instancePath:instancePath+"/estimatedDeliveryDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err10];
}
else {
vErrors.push(err10);
}
errors++;
}
}
else {
const err11 = {instancePath:instancePath+"/estimatedDeliveryDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err11];
}
else {
vErrors.push(err11);
}
errors++;
}
}
}
var _valid2 = _errs26 === errors;
valid8 = valid8 || _valid2;
const _errs28 = errors;
if(errors === _errs28){
if(errors === _errs28){
if(typeof data6 === "string"){
if(!(formats2.validate(data6))){
const err12 = {instancePath:instancePath+"/estimatedDeliveryDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err12];
}
else {
vErrors.push(err12);
}
errors++;
}
}
else {
const err13 = {instancePath:instancePath+"/estimatedDeliveryDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err13];
}
else {
vErrors.push(err13);
}
errors++;
}
}
}
var _valid2 = _errs28 === errors;
valid8 = valid8 || _valid2;
if(!valid8){
const err14 = {instancePath:instancePath+"/estimatedDeliveryDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err14];
}
else {
vErrors.push(err14);
}
errors++;
validate62.errors = vErrors;
return false;
}
else {
errors = _errs25;
if(vErrors !== null){
if(_errs25){
vErrors.length = _errs25;
}
else {
vErrors = null;
}
}
}
var valid0 = _errs23 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.parties !== undefined){
let data7 = data.parties;
const _errs30 = errors;
if(errors === _errs30){
if(data7 && typeof data7 == "object" && !Array.isArray(data7)){
let missing1;
if(((data7.buyer === undefined) && (missing1 = "buyer")) || ((data7.supplier === undefined) && (missing1 = "supplier"))){
validate62.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
else {
const _errs32 = errors;
for(const key1 in data7){
if(!((((key1 === "supplier") || (key1 === "buyer")) || (key1 === "shipFrom")) || (key1 === "shipTo"))){
validate62.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs32 === errors){
if(data7.supplier !== undefined){
const _errs33 = errors;
if(!(validate63(data7.supplier, {instancePath:instancePath+"/parties/supplier",parentData:data7,parentDataProperty:"supplier",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate63.errors : vErrors.concat(validate63.errors);
errors = vErrors.length;
}
var valid9 = _errs33 === errors;
}
else {
var valid9 = true;
}
if(valid9){
if(data7.buyer !== undefined){
const _errs34 = errors;
if(!(validate63(data7.buyer, {instancePath:instancePath+"/parties/buyer",parentData:data7,parentDataProperty:"buyer",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate63.errors : vErrors.concat(validate63.errors);
errors = vErrors.length;
}
var valid9 = _errs34 === errors;
}
else {
var valid9 = true;
}
if(valid9){
if(data7.shipFrom !== undefined){
const _errs35 = errors;
if(!(validate63(data7.shipFrom, {instancePath:instancePath+"/parties/shipFrom",parentData:data7,parentDataProperty:"shipFrom",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate63.errors : vErrors.concat(validate63.errors);
errors = vErrors.length;
}
var valid9 = _errs35 === errors;
}
else {
var valid9 = true;
}
if(valid9){
if(data7.shipTo !== undefined){
const _errs36 = errors;
if(!(validate63(data7.shipTo, {instancePath:instancePath+"/parties/shipTo",parentData:data7,parentDataProperty:"shipTo",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate63.errors : vErrors.concat(validate63.errors);
errors = vErrors.length;
}
var valid9 = _errs36 === errors;
}
else {
var valid9 = true;
}
}
}
}
}
}
}
else {
validate62.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs30 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.references !== undefined){
let data12 = data.references;
const _errs37 = errors;
if(errors === _errs37){
if(Array.isArray(data12)){
var valid10 = true;
const len0 = data12.length;
for(let i0=0; i0<len0; i0++){
const _errs39 = errors;
if(!(validate69(data12[i0], {instancePath:instancePath+"/references/" + i0,parentData:data12,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate69.errors : vErrors.concat(validate69.errors);
errors = vErrors.length;
}
var valid10 = _errs39 === errors;
if(!valid10){
break;
}
}
}
else {
validate62.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs37 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs40 = errors;
if(!(validate71(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate71.errors : vErrors.concat(validate71.errors);
errors = vErrors.length;
}
var valid0 = _errs40 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.lines !== undefined){
let data15 = data.lines;
const _errs41 = errors;
if(errors === _errs41){
if(Array.isArray(data15)){
if(data15.length < 1){
validate62.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid11 = true;
const len1 = data15.length;
for(let i1=0; i1<len1; i1++){
const _errs43 = errors;
if(!(validate73(data15[i1], {instancePath:instancePath+"/lines/" + i1,parentData:data15,parentDataProperty:i1,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate73.errors : vErrors.concat(validate73.errors);
errors = vErrors.length;
}
var valid11 = _errs43 === errors;
if(!valid11){
break;
}
}
}
}
else {
validate62.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs41 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.packages !== undefined){
let data17 = data.packages;
const _errs44 = errors;
if(errors === _errs44){
if(Array.isArray(data17)){
var valid12 = true;
const len2 = data17.length;
for(let i2=0; i2<len2; i2++){
const _errs46 = errors;
if(!(validate80(data17[i2], {instancePath:instancePath+"/packages/" + i2,parentData:data17,parentDataProperty:i2,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate80.errors : vErrors.concat(validate80.errors);
errors = vErrors.length;
}
var valid12 = _errs46 === errors;
if(!valid12){
break;
}
}
}
else {
validate62.errors = [{instancePath:instancePath+"/packages",schemaPath:"#/properties/packages/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs44 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate62.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate62.errors = vErrors;
return errors === 0;
}
validate62.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


const schema130 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/invoice.schema.json","title":"Invoice","description":"An invoice or a credit note, with its lines, taxes and totals (canonical document, version 1). Amounts of a credit note are positive: `invoiceKind` says which way they go.","type":"object","properties":{"documentType":{"description":"What the document is.","const":"invoice"},"schemaVersion":{"description":"The version of this schema.","const":1},"invoiceKind":{"description":"Whether the buyer owes the amounts (invoice) or the supplier gives them back (creditNote).","enum":["invoice","creditNote"]},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"deliveryDate":{"$ref":"common.schema.json#/$defs/date"},"currency":{"$ref":"common.schema.json#/$defs/currency"},"operationCategory":{"description":"What is invoiced: deliveries of goods, services, or both (mixed). Absent: the message does not say.","enum":["goods","services","mixed"]},"vatOnDebits":{"description":"Whether the supplier opted to pay the VAT on its services when it invoices them, rather than when it is paid. Absent: the message does not say.","type":"boolean"},"accountingTax":{"title":"AccountingTax","description":"The total tax in the currency it is accounted for, when that is not the currency of the invoice, as the sender converted it.","type":"object","properties":{"currency":{"$ref":"common.schema.json#/$defs/currency"},"taxTotal":{"$ref":"common.schema.json#/$defs/decimal"}},"required":["currency","taxTotal"],"additionalProperties":false},"parties":{"description":"`supplier` invoices `buyer`. `invoicee` receives the invoice and `shipTo` the goods, when they are not the buyer.","type":"object","properties":{"supplier":{"$ref":"common.schema.json#/$defs/party"},"buyer":{"$ref":"common.schema.json#/$defs/party"},"invoicee":{"$ref":"common.schema.json#/$defs/party"},"shipTo":{"$ref":"common.schema.json#/$defs/party"}},"required":["buyer","supplier"],"additionalProperties":false},"references":{"description":"Includes the orders and despatch advices that are invoiced, and the invoice a credit note corrects.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"}},"payment":{"description":"How the invoice is paid: by `dueDate`, under the `terms` in words, to the account `iban`.","type":"object","properties":{"dueDate":{"$ref":"common.schema.json#/$defs/date"},"terms":{"$ref":"common.schema.json#/$defs/text"},"iban":{"description":"The account of the supplier, without spaces (ISO 13616). Its check digits are not verified.","type":"string","pattern":"^[A-Z]{2}[0-9]{2}[A-Z0-9]{1,30}$"}},"minProperties":1,"additionalProperties":false},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"What is invoiced.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}},"adjustments":{"description":"Discounts and charges on the whole invoice, each with its tax, which `lines` do not count.","type":"array","items":{"$ref":"common.schema.json#/$defs/adjustment"}},"taxSubtotals":{"description":"The tax of the invoice, one entry per tax category and rate: each category and rate of the lines and of the adjustments has its own.","type":"array","minItems":1,"items":{"title":"TaxSubtotal","description":"`taxableAmount` adds the lines and the adjustments of the category and rate, without tax, and `taxAmount` is their tax. `exemptionReason` says why there is none.","type":"object","properties":{"category":{"$ref":"common.schema.json#/$defs/taxCategory"},"rate":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"taxableAmount":{"$ref":"common.schema.json#/$defs/decimal"},"taxAmount":{"$ref":"common.schema.json#/$defs/decimal"},"exemptionReason":{"$ref":"common.schema.json#/$defs/text"}},"required":["category","taxableAmount","taxAmount"],"additionalProperties":false}},"totals":{"description":"`netTotal` adds the lines and the adjustments, without tax; `grossTotal` adds the tax; `payableAmount` is the gross total minus `prepaidAmount`, plus `roundingAmount`: what was added to pay a round amount, such as 0.02 to pay in coins of 0.05, or taken off when it is negative.","type":"object","properties":{"netTotal":{"$ref":"common.schema.json#/$defs/decimal"},"taxTotal":{"$ref":"common.schema.json#/$defs/decimal"},"grossTotal":{"$ref":"common.schema.json#/$defs/decimal"},"prepaidAmount":{"$ref":"common.schema.json#/$defs/decimal"},"roundingAmount":{"$ref":"common.schema.json#/$defs/decimal"},"payableAmount":{"$ref":"common.schema.json#/$defs/decimal"}},"required":["netTotal","taxTotal","grossTotal","payableAmount"],"additionalProperties":false}},"required":["documentType","schemaVersion","invoiceKind","documentNumber","issueDate","currency","parties","lines","taxSubtotals","totals"],"additionalProperties":false,"$defs":{"line":{"title":"InvoiceLine","description":"`lineAmount` is the quantity times the price, after the line adjustments, without tax.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"quantity":{"$ref":"common.schema.json#/$defs/quantity"},"unitPrice":{"$ref":"common.schema.json#/$defs/unitPrice"},"adjustments":{"description":"Discounts and charges on this line, which `lineAmount` already counts.","type":"array","items":{"$ref":"common.schema.json#/$defs/adjustment"}},"lineAmount":{"$ref":"common.schema.json#/$defs/decimal"},"tax":{"$ref":"common.schema.json#/$defs/tax"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","quantity","unitPrice","lineAmount","tax"],"additionalProperties":false}}};
const schema166 = {"title":"TaxCategory","description":"How a line is taxed. The rate tells apart the standard, reduced and other non-zero rates.","enum":["standard","zero","exempt","reverseCharge","intraCommunity","export","notSubject"]};
const pattern34 = new RegExp("^[A-Z]{2}[0-9]{2}[A-Z0-9]{1,30}$", "u");

function validate85(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate85.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate85.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate85.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate85.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate85.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate85.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate85.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate85.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate85.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate85.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate85.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate85.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate85.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate85.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate85.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate85.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate85.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate85.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate85.errors = vErrors;
return errors === 0;
}
validate85.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate91(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate91.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate91.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate91.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate91.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate91.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate91.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate91.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate91.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate91.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate91.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate91.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate91.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate91.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate91.errors = vErrors;
return errors === 0;
}
validate91.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate93(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate93.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate93.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate93.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate93.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate93.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate93.errors = vErrors;
return errors === 0;
}
validate93.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema149 = {"title":"InvoiceLine","description":"`lineAmount` is the quantity times the price, after the line adjustments, without tax.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"quantity":{"$ref":"common.schema.json#/$defs/quantity"},"unitPrice":{"$ref":"common.schema.json#/$defs/unitPrice"},"adjustments":{"description":"Discounts and charges on this line, which `lineAmount` already counts.","type":"array","items":{"$ref":"common.schema.json#/$defs/adjustment"}},"lineAmount":{"$ref":"common.schema.json#/$defs/decimal"},"tax":{"$ref":"common.schema.json#/$defs/tax"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","quantity","unitPrice","lineAmount","tax"],"additionalProperties":false};

function validate96(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate96.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate96.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gtin") || (key0 === "supplierItemId")) || (key0 === "buyerItemId")) || (key0 === "description"))){
validate96.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gtin !== undefined){
let data0 = data.gtin;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern8.test(data0)){
validate96.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/pattern",keyword:"pattern",params:{pattern: "^([0-9]{8}|[0-9]{12,14})$"},message:"must match pattern \""+"^([0-9]{8}|[0-9]{12,14})$"+"\""}];
return false;
}
}
else {
validate96.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.supplierItemId !== undefined){
let data1 = data.supplierItemId;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate96.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate96.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate96.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.buyerItemId !== undefined){
let data2 = data.buyerItemId;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate96.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate96.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate96.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.description !== undefined){
let data3 = data.description;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data3 === "string"){
if(func2(data3) > 1000){
validate96.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate96.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate96.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate96.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate96.errors = vErrors;
return errors === 0;
}
validate96.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate98(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate98.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate98.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate98.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate98.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data0)){
validate98.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate98.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate98.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate98.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate98.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate98.errors = vErrors;
return errors === 0;
}
validate98.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate100(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate100.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.amount === undefined) && (missing0 = "amount")){
validate100.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "amount") || (key0 === "basisQuantity"))){
validate100.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.amount !== undefined){
let data0 = data.amount;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate100.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data0)){
validate100.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate100.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.basisQuantity !== undefined){
let data1 = data.basisQuantity;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 32){
validate100.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data1)){
validate100.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate100.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate100.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate100.errors = vErrors;
return errors === 0;
}
validate100.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const schema162 = {"title":"Adjustment","description":"A discount (allowance) or an extra cost (charge) on a line or on the whole document. The amount is positive.","type":"object","properties":{"kind":{"description":"Whether the amount is taken off (allowance) or added (charge).","enum":["allowance","charge"]},"amount":{"$ref":"#/$defs/unsignedDecimal"},"reason":{"$ref":"#/$defs/text"},"tax":{"$ref":"#/$defs/tax"}},"required":["kind","amount"],"additionalProperties":false};
const schema165 = {"title":"Tax","description":"The tax category and its rate in percent, for example 20 or 5.5.","type":"object","properties":{"category":{"$ref":"#/$defs/taxCategory"},"rate":{"$ref":"#/$defs/unsignedDecimal"}},"required":["category"],"additionalProperties":false};

function validate103(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate103.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.category === undefined) && (missing0 = "category")){
validate103.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "category") || (key0 === "rate"))){
validate103.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.category !== undefined){
let data0 = data.category;
const _errs2 = errors;
if(!(((((((data0 === "standard") || (data0 === "zero")) || (data0 === "exempt")) || (data0 === "reverseCharge")) || (data0 === "intraCommunity")) || (data0 === "export")) || (data0 === "notSubject"))){
validate103.errors = [{instancePath:instancePath+"/category",schemaPath:"#/$defs/taxCategory/enum",keyword:"enum",params:{allowedValues: schema166.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.rate !== undefined){
let data1 = data.rate;
const _errs4 = errors;
const _errs5 = errors;
if(errors === _errs5){
if(typeof data1 === "string"){
if(func2(data1) > 32){
validate103.errors = [{instancePath:instancePath+"/rate",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data1)){
validate103.errors = [{instancePath:instancePath+"/rate",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate103.errors = [{instancePath:instancePath+"/rate",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate103.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate103.errors = vErrors;
return errors === 0;
}
validate103.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate102(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate102.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.kind === undefined) && (missing0 = "kind")) || ((data.amount === undefined) && (missing0 = "amount"))){
validate102.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "kind") || (key0 === "amount")) || (key0 === "reason")) || (key0 === "tax"))){
validate102.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.kind !== undefined){
let data0 = data.kind;
const _errs2 = errors;
if(!((data0 === "allowance") || (data0 === "charge"))){
validate102.errors = [{instancePath:instancePath+"/kind",schemaPath:"#/properties/kind/enum",keyword:"enum",params:{allowedValues: schema162.properties.kind.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.amount !== undefined){
let data1 = data.amount;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 32){
validate102.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data1)){
validate102.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate102.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.reason !== undefined){
let data2 = data.reason;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate102.errors = [{instancePath:instancePath+"/reason",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate102.errors = [{instancePath:instancePath+"/reason",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate102.errors = [{instancePath:instancePath+"/reason",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.tax !== undefined){
const _errs9 = errors;
if(!(validate103(data.tax, {instancePath:instancePath+"/tax",parentData:data,parentDataProperty:"tax",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate103.errors : vErrors.concat(validate103.errors);
errors = vErrors.length;
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate102.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate102.errors = vErrors;
return errors === 0;
}
validate102.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate106(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate106.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.category === undefined) && (missing0 = "category")){
validate106.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "category") || (key0 === "rate"))){
validate106.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.category !== undefined){
let data0 = data.category;
const _errs2 = errors;
if(!(((((((data0 === "standard") || (data0 === "zero")) || (data0 === "exempt")) || (data0 === "reverseCharge")) || (data0 === "intraCommunity")) || (data0 === "export")) || (data0 === "notSubject"))){
validate106.errors = [{instancePath:instancePath+"/category",schemaPath:"#/$defs/taxCategory/enum",keyword:"enum",params:{allowedValues: schema166.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.rate !== undefined){
let data1 = data.rate;
const _errs4 = errors;
const _errs5 = errors;
if(errors === _errs5){
if(typeof data1 === "string"){
if(func2(data1) > 32){
validate106.errors = [{instancePath:instancePath+"/rate",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data1)){
validate106.errors = [{instancePath:instancePath+"/rate",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate106.errors = [{instancePath:instancePath+"/rate",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate106.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate106.errors = vErrors;
return errors === 0;
}
validate106.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate95(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate95.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((((((data.lineNumber === undefined) && (missing0 = "lineNumber")) || ((data.product === undefined) && (missing0 = "product"))) || ((data.quantity === undefined) && (missing0 = "quantity"))) || ((data.unitPrice === undefined) && (missing0 = "unitPrice"))) || ((data.lineAmount === undefined) && (missing0 = "lineAmount"))) || ((data.tax === undefined) && (missing0 = "tax"))){
validate95.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((((((key0 === "lineNumber") || (key0 === "product")) || (key0 === "quantity")) || (key0 === "unitPrice")) || (key0 === "adjustments")) || (key0 === "lineAmount")) || (key0 === "tax")) || (key0 === "notes"))){
validate95.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.lineNumber !== undefined){
let data0 = data.lineNumber;
const _errs2 = errors;
const _errs3 = errors;
if(!(((typeof data0 == "number") && (!(data0 % 1) && !isNaN(data0))) && (isFinite(data0)))){
validate95.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs3){
if((typeof data0 == "number") && (isFinite(data0))){
if(data0 < 1 || isNaN(data0)){
validate95.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.product !== undefined){
const _errs5 = errors;
if(!(validate96(data.product, {instancePath:instancePath+"/product",parentData:data,parentDataProperty:"product",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate96.errors : vErrors.concat(validate96.errors);
errors = vErrors.length;
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.quantity !== undefined){
const _errs6 = errors;
if(!(validate98(data.quantity, {instancePath:instancePath+"/quantity",parentData:data,parentDataProperty:"quantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate98.errors : vErrors.concat(validate98.errors);
errors = vErrors.length;
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unitPrice !== undefined){
const _errs7 = errors;
if(!(validate100(data.unitPrice, {instancePath:instancePath+"/unitPrice",parentData:data,parentDataProperty:"unitPrice",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate100.errors : vErrors.concat(validate100.errors);
errors = vErrors.length;
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.adjustments !== undefined){
let data4 = data.adjustments;
const _errs8 = errors;
if(errors === _errs8){
if(Array.isArray(data4)){
var valid2 = true;
const len0 = data4.length;
for(let i0=0; i0<len0; i0++){
const _errs10 = errors;
if(!(validate102(data4[i0], {instancePath:instancePath+"/adjustments/" + i0,parentData:data4,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate102.errors : vErrors.concat(validate102.errors);
errors = vErrors.length;
}
var valid2 = _errs10 === errors;
if(!valid2){
break;
}
}
}
else {
validate95.errors = [{instancePath:instancePath+"/adjustments",schemaPath:"#/properties/adjustments/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.lineAmount !== undefined){
let data6 = data.lineAmount;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data6 === "string"){
if(func2(data6) > 32){
validate95.errors = [{instancePath:instancePath+"/lineAmount",schemaPath:"common.schema.json#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data6)){
validate95.errors = [{instancePath:instancePath+"/lineAmount",schemaPath:"common.schema.json#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate95.errors = [{instancePath:instancePath+"/lineAmount",schemaPath:"common.schema.json#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.tax !== undefined){
const _errs14 = errors;
if(!(validate106(data.tax, {instancePath:instancePath+"/tax",parentData:data,parentDataProperty:"tax",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate106.errors : vErrors.concat(validate106.errors);
errors = vErrors.length;
}
var valid0 = _errs14 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs15 = errors;
if(!(validate93(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate93.errors : vErrors.concat(validate93.errors);
errors = vErrors.length;
}
var valid0 = _errs15 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
else {
validate95.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate95.errors = vErrors;
return errors === 0;
}
validate95.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate84(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/invoice.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate84.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((((((((((data.documentType === undefined) && (missing0 = "documentType")) || ((data.schemaVersion === undefined) && (missing0 = "schemaVersion"))) || ((data.invoiceKind === undefined) && (missing0 = "invoiceKind"))) || ((data.documentNumber === undefined) && (missing0 = "documentNumber"))) || ((data.issueDate === undefined) && (missing0 = "issueDate"))) || ((data.currency === undefined) && (missing0 = "currency"))) || ((data.parties === undefined) && (missing0 = "parties"))) || ((data.lines === undefined) && (missing0 = "lines"))) || ((data.taxSubtotals === undefined) && (missing0 = "taxSubtotals"))) || ((data.totals === undefined) && (missing0 = "totals"))){
validate84.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(func1.call(schema130.properties, key0))){
validate84.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.documentType !== undefined){
const _errs2 = errors;
if("invoice" !== data.documentType){
validate84.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "invoice"},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.schemaVersion !== undefined){
const _errs3 = errors;
if(1 !== data.schemaVersion){
validate84.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.invoiceKind !== undefined){
let data2 = data.invoiceKind;
const _errs4 = errors;
if(!((data2 === "invoice") || (data2 === "creditNote"))){
validate84.errors = [{instancePath:instancePath+"/invoiceKind",schemaPath:"#/properties/invoiceKind/enum",keyword:"enum",params:{allowedValues: schema130.properties.invoiceKind.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentNumber !== undefined){
let data3 = data.documentNumber;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data3 === "string"){
if(func2(data3) > 70){
validate84.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate84.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.issueDate !== undefined){
let data4 = data.issueDate;
const _errs8 = errors;
const _errs10 = errors;
let valid3 = false;
const _errs11 = errors;
if(errors === _errs11){
if(errors === _errs11){
if(typeof data4 === "string"){
if(!(formats0.validate(data4))){
const err0 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
}
else {
const err1 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
}
}
var _valid0 = _errs11 === errors;
valid3 = valid3 || _valid0;
const _errs13 = errors;
if(errors === _errs13){
if(errors === _errs13){
if(typeof data4 === "string"){
if(!(formats2.validate(data4))){
const err2 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
else {
const err3 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
}
var _valid0 = _errs13 === errors;
valid3 = valid3 || _valid0;
if(!valid3){
const err4 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
validate84.errors = vErrors;
return false;
}
else {
errors = _errs10;
if(vErrors !== null){
if(_errs10){
vErrors.length = _errs10;
}
else {
vErrors = null;
}
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.deliveryDate !== undefined){
let data5 = data.deliveryDate;
const _errs15 = errors;
const _errs16 = errors;
if(errors === _errs16){
if(errors === _errs16){
if(typeof data5 === "string"){
if(!(formats0.validate(data5))){
validate84.errors = [{instancePath:instancePath+"/deliveryDate",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate84.errors = [{instancePath:instancePath+"/deliveryDate",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs15 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.currency !== undefined){
let data6 = data.currency;
const _errs18 = errors;
const _errs19 = errors;
if(errors === _errs19){
if(typeof data6 === "string"){
if(!pattern4.test(data6)){
validate84.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{3}$"},message:"must match pattern \""+"^[A-Z]{3}$"+"\""}];
return false;
}
}
else {
validate84.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs18 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.operationCategory !== undefined){
let data7 = data.operationCategory;
const _errs21 = errors;
if(!(((data7 === "goods") || (data7 === "services")) || (data7 === "mixed"))){
validate84.errors = [{instancePath:instancePath+"/operationCategory",schemaPath:"#/properties/operationCategory/enum",keyword:"enum",params:{allowedValues: schema130.properties.operationCategory.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs21 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.vatOnDebits !== undefined){
const _errs22 = errors;
if(typeof data.vatOnDebits !== "boolean"){
validate84.errors = [{instancePath:instancePath+"/vatOnDebits",schemaPath:"#/properties/vatOnDebits/type",keyword:"type",params:{type: "boolean"},message:"must be boolean"}];
return false;
}
var valid0 = _errs22 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.accountingTax !== undefined){
let data9 = data.accountingTax;
const _errs24 = errors;
if(errors === _errs24){
if(data9 && typeof data9 == "object" && !Array.isArray(data9)){
let missing1;
if(((data9.currency === undefined) && (missing1 = "currency")) || ((data9.taxTotal === undefined) && (missing1 = "taxTotal"))){
validate84.errors = [{instancePath:instancePath+"/accountingTax",schemaPath:"#/properties/accountingTax/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
else {
const _errs26 = errors;
for(const key1 in data9){
if(!((key1 === "currency") || (key1 === "taxTotal"))){
validate84.errors = [{instancePath:instancePath+"/accountingTax",schemaPath:"#/properties/accountingTax/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs26 === errors){
if(data9.currency !== undefined){
let data10 = data9.currency;
const _errs27 = errors;
const _errs28 = errors;
if(errors === _errs28){
if(typeof data10 === "string"){
if(!pattern4.test(data10)){
validate84.errors = [{instancePath:instancePath+"/accountingTax/currency",schemaPath:"common.schema.json#/$defs/currency/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{3}$"},message:"must match pattern \""+"^[A-Z]{3}$"+"\""}];
return false;
}
}
else {
validate84.errors = [{instancePath:instancePath+"/accountingTax/currency",schemaPath:"common.schema.json#/$defs/currency/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid6 = _errs27 === errors;
}
else {
var valid6 = true;
}
if(valid6){
if(data9.taxTotal !== undefined){
let data11 = data9.taxTotal;
const _errs30 = errors;
const _errs31 = errors;
if(errors === _errs31){
if(typeof data11 === "string"){
if(func2(data11) > 32){
validate84.errors = [{instancePath:instancePath+"/accountingTax/taxTotal",schemaPath:"common.schema.json#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data11)){
validate84.errors = [{instancePath:instancePath+"/accountingTax/taxTotal",schemaPath:"common.schema.json#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/accountingTax/taxTotal",schemaPath:"common.schema.json#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid6 = _errs30 === errors;
}
else {
var valid6 = true;
}
}
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/accountingTax",schemaPath:"#/properties/accountingTax/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs24 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.parties !== undefined){
let data12 = data.parties;
const _errs33 = errors;
if(errors === _errs33){
if(data12 && typeof data12 == "object" && !Array.isArray(data12)){
let missing2;
if(((data12.buyer === undefined) && (missing2 = "buyer")) || ((data12.supplier === undefined) && (missing2 = "supplier"))){
validate84.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing2},message:"must have required property '"+missing2+"'"}];
return false;
}
else {
const _errs35 = errors;
for(const key2 in data12){
if(!((((key2 === "supplier") || (key2 === "buyer")) || (key2 === "invoicee")) || (key2 === "shipTo"))){
validate84.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key2},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs35 === errors){
if(data12.supplier !== undefined){
const _errs36 = errors;
if(!(validate85(data12.supplier, {instancePath:instancePath+"/parties/supplier",parentData:data12,parentDataProperty:"supplier",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate85.errors : vErrors.concat(validate85.errors);
errors = vErrors.length;
}
var valid9 = _errs36 === errors;
}
else {
var valid9 = true;
}
if(valid9){
if(data12.buyer !== undefined){
const _errs37 = errors;
if(!(validate85(data12.buyer, {instancePath:instancePath+"/parties/buyer",parentData:data12,parentDataProperty:"buyer",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate85.errors : vErrors.concat(validate85.errors);
errors = vErrors.length;
}
var valid9 = _errs37 === errors;
}
else {
var valid9 = true;
}
if(valid9){
if(data12.invoicee !== undefined){
const _errs38 = errors;
if(!(validate85(data12.invoicee, {instancePath:instancePath+"/parties/invoicee",parentData:data12,parentDataProperty:"invoicee",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate85.errors : vErrors.concat(validate85.errors);
errors = vErrors.length;
}
var valid9 = _errs38 === errors;
}
else {
var valid9 = true;
}
if(valid9){
if(data12.shipTo !== undefined){
const _errs39 = errors;
if(!(validate85(data12.shipTo, {instancePath:instancePath+"/parties/shipTo",parentData:data12,parentDataProperty:"shipTo",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate85.errors : vErrors.concat(validate85.errors);
errors = vErrors.length;
}
var valid9 = _errs39 === errors;
}
else {
var valid9 = true;
}
}
}
}
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs33 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.references !== undefined){
let data17 = data.references;
const _errs40 = errors;
if(errors === _errs40){
if(Array.isArray(data17)){
var valid10 = true;
const len0 = data17.length;
for(let i0=0; i0<len0; i0++){
const _errs42 = errors;
if(!(validate91(data17[i0], {instancePath:instancePath+"/references/" + i0,parentData:data17,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate91.errors : vErrors.concat(validate91.errors);
errors = vErrors.length;
}
var valid10 = _errs42 === errors;
if(!valid10){
break;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs40 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.payment !== undefined){
let data19 = data.payment;
const _errs43 = errors;
if(errors === _errs43){
if(data19 && typeof data19 == "object" && !Array.isArray(data19)){
if(Object.keys(data19).length < 1){
validate84.errors = [{instancePath:instancePath+"/payment",schemaPath:"#/properties/payment/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs45 = errors;
for(const key3 in data19){
if(!(((key3 === "dueDate") || (key3 === "terms")) || (key3 === "iban"))){
validate84.errors = [{instancePath:instancePath+"/payment",schemaPath:"#/properties/payment/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key3},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs45 === errors){
if(data19.dueDate !== undefined){
let data20 = data19.dueDate;
const _errs46 = errors;
const _errs47 = errors;
if(errors === _errs47){
if(errors === _errs47){
if(typeof data20 === "string"){
if(!(formats0.validate(data20))){
validate84.errors = [{instancePath:instancePath+"/payment/dueDate",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate84.errors = [{instancePath:instancePath+"/payment/dueDate",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid11 = _errs46 === errors;
}
else {
var valid11 = true;
}
if(valid11){
if(data19.terms !== undefined){
let data21 = data19.terms;
const _errs49 = errors;
const _errs50 = errors;
if(errors === _errs50){
if(typeof data21 === "string"){
if(func2(data21) > 1000){
validate84.errors = [{instancePath:instancePath+"/payment/terms",schemaPath:"common.schema.json#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data21) < 1){
validate84.errors = [{instancePath:instancePath+"/payment/terms",schemaPath:"common.schema.json#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/payment/terms",schemaPath:"common.schema.json#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid11 = _errs49 === errors;
}
else {
var valid11 = true;
}
if(valid11){
if(data19.iban !== undefined){
let data22 = data19.iban;
const _errs52 = errors;
if(errors === _errs52){
if(typeof data22 === "string"){
if(!pattern34.test(data22)){
validate84.errors = [{instancePath:instancePath+"/payment/iban",schemaPath:"#/properties/payment/properties/iban/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{2}[0-9]{2}[A-Z0-9]{1,30}$"},message:"must match pattern \""+"^[A-Z]{2}[0-9]{2}[A-Z0-9]{1,30}$"+"\""}];
return false;
}
}
else {
validate84.errors = [{instancePath:instancePath+"/payment/iban",schemaPath:"#/properties/payment/properties/iban/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid11 = _errs52 === errors;
}
else {
var valid11 = true;
}
}
}
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/payment",schemaPath:"#/properties/payment/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs43 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs54 = errors;
if(!(validate93(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate93.errors : vErrors.concat(validate93.errors);
errors = vErrors.length;
}
var valid0 = _errs54 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.lines !== undefined){
let data24 = data.lines;
const _errs55 = errors;
if(errors === _errs55){
if(Array.isArray(data24)){
if(data24.length < 1){
validate84.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid14 = true;
const len1 = data24.length;
for(let i1=0; i1<len1; i1++){
const _errs57 = errors;
if(!(validate95(data24[i1], {instancePath:instancePath+"/lines/" + i1,parentData:data24,parentDataProperty:i1,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate95.errors : vErrors.concat(validate95.errors);
errors = vErrors.length;
}
var valid14 = _errs57 === errors;
if(!valid14){
break;
}
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs55 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.adjustments !== undefined){
let data26 = data.adjustments;
const _errs58 = errors;
if(errors === _errs58){
if(Array.isArray(data26)){
var valid15 = true;
const len2 = data26.length;
for(let i2=0; i2<len2; i2++){
const _errs60 = errors;
if(!(validate102(data26[i2], {instancePath:instancePath+"/adjustments/" + i2,parentData:data26,parentDataProperty:i2,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate102.errors : vErrors.concat(validate102.errors);
errors = vErrors.length;
}
var valid15 = _errs60 === errors;
if(!valid15){
break;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/adjustments",schemaPath:"#/properties/adjustments/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs58 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.taxSubtotals !== undefined){
let data28 = data.taxSubtotals;
const _errs61 = errors;
if(errors === _errs61){
if(Array.isArray(data28)){
if(data28.length < 1){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals",schemaPath:"#/properties/taxSubtotals/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid16 = true;
const len3 = data28.length;
for(let i3=0; i3<len3; i3++){
let data29 = data28[i3];
const _errs63 = errors;
if(errors === _errs63){
if(data29 && typeof data29 == "object" && !Array.isArray(data29)){
let missing3;
if((((data29.category === undefined) && (missing3 = "category")) || ((data29.taxableAmount === undefined) && (missing3 = "taxableAmount"))) || ((data29.taxAmount === undefined) && (missing3 = "taxAmount"))){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3,schemaPath:"#/properties/taxSubtotals/items/required",keyword:"required",params:{missingProperty: missing3},message:"must have required property '"+missing3+"'"}];
return false;
}
else {
const _errs65 = errors;
for(const key4 in data29){
if(!(((((key4 === "category") || (key4 === "rate")) || (key4 === "taxableAmount")) || (key4 === "taxAmount")) || (key4 === "exemptionReason"))){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3,schemaPath:"#/properties/taxSubtotals/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key4},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs65 === errors){
if(data29.category !== undefined){
let data30 = data29.category;
const _errs66 = errors;
if(!(((((((data30 === "standard") || (data30 === "zero")) || (data30 === "exempt")) || (data30 === "reverseCharge")) || (data30 === "intraCommunity")) || (data30 === "export")) || (data30 === "notSubject"))){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/category",schemaPath:"common.schema.json#/$defs/taxCategory/enum",keyword:"enum",params:{allowedValues: schema166.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid17 = _errs66 === errors;
}
else {
var valid17 = true;
}
if(valid17){
if(data29.rate !== undefined){
let data31 = data29.rate;
const _errs68 = errors;
const _errs69 = errors;
if(errors === _errs69){
if(typeof data31 === "string"){
if(func2(data31) > 32){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/rate",schemaPath:"common.schema.json#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data31)){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/rate",schemaPath:"common.schema.json#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/rate",schemaPath:"common.schema.json#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid17 = _errs68 === errors;
}
else {
var valid17 = true;
}
if(valid17){
if(data29.taxableAmount !== undefined){
let data32 = data29.taxableAmount;
const _errs71 = errors;
const _errs72 = errors;
if(errors === _errs72){
if(typeof data32 === "string"){
if(func2(data32) > 32){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/taxableAmount",schemaPath:"common.schema.json#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data32)){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/taxableAmount",schemaPath:"common.schema.json#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/taxableAmount",schemaPath:"common.schema.json#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid17 = _errs71 === errors;
}
else {
var valid17 = true;
}
if(valid17){
if(data29.taxAmount !== undefined){
let data33 = data29.taxAmount;
const _errs74 = errors;
const _errs75 = errors;
if(errors === _errs75){
if(typeof data33 === "string"){
if(func2(data33) > 32){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/taxAmount",schemaPath:"common.schema.json#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data33)){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/taxAmount",schemaPath:"common.schema.json#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/taxAmount",schemaPath:"common.schema.json#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid17 = _errs74 === errors;
}
else {
var valid17 = true;
}
if(valid17){
if(data29.exemptionReason !== undefined){
let data34 = data29.exemptionReason;
const _errs77 = errors;
const _errs78 = errors;
if(errors === _errs78){
if(typeof data34 === "string"){
if(func2(data34) > 1000){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/exemptionReason",schemaPath:"common.schema.json#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data34) < 1){
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/exemptionReason",schemaPath:"common.schema.json#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3+"/exemptionReason",schemaPath:"common.schema.json#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid17 = _errs77 === errors;
}
else {
var valid17 = true;
}
}
}
}
}
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/taxSubtotals/" + i3,schemaPath:"#/properties/taxSubtotals/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid16 = _errs63 === errors;
if(!valid16){
break;
}
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/taxSubtotals",schemaPath:"#/properties/taxSubtotals/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs61 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.totals !== undefined){
let data35 = data.totals;
const _errs80 = errors;
if(errors === _errs80){
if(data35 && typeof data35 == "object" && !Array.isArray(data35)){
let missing4;
if(((((data35.netTotal === undefined) && (missing4 = "netTotal")) || ((data35.taxTotal === undefined) && (missing4 = "taxTotal"))) || ((data35.grossTotal === undefined) && (missing4 = "grossTotal"))) || ((data35.payableAmount === undefined) && (missing4 = "payableAmount"))){
validate84.errors = [{instancePath:instancePath+"/totals",schemaPath:"#/properties/totals/required",keyword:"required",params:{missingProperty: missing4},message:"must have required property '"+missing4+"'"}];
return false;
}
else {
const _errs82 = errors;
for(const key5 in data35){
if(!((((((key5 === "netTotal") || (key5 === "taxTotal")) || (key5 === "grossTotal")) || (key5 === "prepaidAmount")) || (key5 === "roundingAmount")) || (key5 === "payableAmount"))){
validate84.errors = [{instancePath:instancePath+"/totals",schemaPath:"#/properties/totals/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key5},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs82 === errors){
if(data35.netTotal !== undefined){
let data36 = data35.netTotal;
const _errs83 = errors;
const _errs84 = errors;
if(errors === _errs84){
if(typeof data36 === "string"){
if(func2(data36) > 32){
validate84.errors = [{instancePath:instancePath+"/totals/netTotal",schemaPath:"common.schema.json#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data36)){
validate84.errors = [{instancePath:instancePath+"/totals/netTotal",schemaPath:"common.schema.json#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/totals/netTotal",schemaPath:"common.schema.json#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid23 = _errs83 === errors;
}
else {
var valid23 = true;
}
if(valid23){
if(data35.taxTotal !== undefined){
let data37 = data35.taxTotal;
const _errs86 = errors;
const _errs87 = errors;
if(errors === _errs87){
if(typeof data37 === "string"){
if(func2(data37) > 32){
validate84.errors = [{instancePath:instancePath+"/totals/taxTotal",schemaPath:"common.schema.json#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data37)){
validate84.errors = [{instancePath:instancePath+"/totals/taxTotal",schemaPath:"common.schema.json#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/totals/taxTotal",schemaPath:"common.schema.json#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid23 = _errs86 === errors;
}
else {
var valid23 = true;
}
if(valid23){
if(data35.grossTotal !== undefined){
let data38 = data35.grossTotal;
const _errs89 = errors;
const _errs90 = errors;
if(errors === _errs90){
if(typeof data38 === "string"){
if(func2(data38) > 32){
validate84.errors = [{instancePath:instancePath+"/totals/grossTotal",schemaPath:"common.schema.json#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data38)){
validate84.errors = [{instancePath:instancePath+"/totals/grossTotal",schemaPath:"common.schema.json#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/totals/grossTotal",schemaPath:"common.schema.json#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid23 = _errs89 === errors;
}
else {
var valid23 = true;
}
if(valid23){
if(data35.prepaidAmount !== undefined){
let data39 = data35.prepaidAmount;
const _errs92 = errors;
const _errs93 = errors;
if(errors === _errs93){
if(typeof data39 === "string"){
if(func2(data39) > 32){
validate84.errors = [{instancePath:instancePath+"/totals/prepaidAmount",schemaPath:"common.schema.json#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data39)){
validate84.errors = [{instancePath:instancePath+"/totals/prepaidAmount",schemaPath:"common.schema.json#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/totals/prepaidAmount",schemaPath:"common.schema.json#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid23 = _errs92 === errors;
}
else {
var valid23 = true;
}
if(valid23){
if(data35.roundingAmount !== undefined){
let data40 = data35.roundingAmount;
const _errs95 = errors;
const _errs96 = errors;
if(errors === _errs96){
if(typeof data40 === "string"){
if(func2(data40) > 32){
validate84.errors = [{instancePath:instancePath+"/totals/roundingAmount",schemaPath:"common.schema.json#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data40)){
validate84.errors = [{instancePath:instancePath+"/totals/roundingAmount",schemaPath:"common.schema.json#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/totals/roundingAmount",schemaPath:"common.schema.json#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid23 = _errs95 === errors;
}
else {
var valid23 = true;
}
if(valid23){
if(data35.payableAmount !== undefined){
let data41 = data35.payableAmount;
const _errs98 = errors;
const _errs99 = errors;
if(errors === _errs99){
if(typeof data41 === "string"){
if(func2(data41) > 32){
validate84.errors = [{instancePath:instancePath+"/totals/payableAmount",schemaPath:"common.schema.json#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data41)){
validate84.errors = [{instancePath:instancePath+"/totals/payableAmount",schemaPath:"common.schema.json#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/totals/payableAmount",schemaPath:"common.schema.json#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid23 = _errs98 === errors;
}
else {
var valid23 = true;
}
}
}
}
}
}
}
}
}
else {
validate84.errors = [{instancePath:instancePath+"/totals",schemaPath:"#/properties/totals/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs80 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate84.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate84.errors = vErrors;
return errors === 0;
}
validate84.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


const schema183 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/receiving-advice.schema.json","title":"ReceivingAdvice","description":"What the receiver of a delivery tells its supplier: what was received, what was accepted, and what differs from the despatch advice or the order (canonical document, version 1).","type":"object","properties":{"documentType":{"description":"What the document is.","const":"receivingAdvice"},"schemaVersion":{"description":"The version of this schema.","const":1},"documentFunction":{"$ref":"common.schema.json#/$defs/documentFunction"},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"receivedDate":{"$ref":"common.schema.json#/$defs/moment"},"parties":{"description":"The buyer and the supplier of the goods, where they came from (`shipFrom`) and where they were received (`shipTo`), when these are other places.","type":"object","properties":{"buyer":{"$ref":"common.schema.json#/$defs/party"},"supplier":{"$ref":"common.schema.json#/$defs/party"},"shipFrom":{"$ref":"common.schema.json#/$defs/party"},"shipTo":{"$ref":"common.schema.json#/$defs/party"}},"required":["buyer","supplier"],"additionalProperties":false},"references":{"description":"Includes the despatch advices and the orders that were delivered.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"}},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"What was received, line by line, a line that is missing included.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}}},"required":["documentType","schemaVersion","documentNumber","issueDate","parties","lines"],"additionalProperties":false,"$defs":{"line":{"title":"ReceivingLine","description":"`receivedQuantity` is what arrived, accepted or not: zero for a line that is missing. `acceptedQuantity` is the part of it that the receiver keeps; absent means all of it, so a line with goods that are damaged, expired or of another product always gives it.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"despatchedQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"receivedQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"acceptedQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"discrepancies":{"description":"Why the line differs from what was announced, one entry per reason.","type":"array","items":{"$ref":"#/$defs/discrepancy"}},"sscc":{"description":"The logistic units the goods of the line arrived on.","type":"array","items":{"$ref":"common.schema.json#/$defs/sscc"}},"batchNumber":{"$ref":"common.schema.json#/$defs/identifier"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","receivedQuantity"],"if":{"properties":{"discrepancies":{"type":"array","contains":{"type":"object","properties":{"reason":{"enum":["damaged","expired","wrongProduct"]}},"required":["reason"]}}},"required":["discrepancies"]},"then":{"properties":{"acceptedQuantity":{}},"required":["acceptedQuantity"]},"additionalProperties":false},"discrepancy":{"title":"ReceivingDiscrepancy","description":"A quantity that is missing, was not announced, or is not accepted: `reason` says which, as the quantity is never negative. `note` says what an `other` reason is.","type":"object","properties":{"reason":{"description":"What differs, seen from the receiver.","enum":["missing","excess","damaged","expired","notAnnounced","wrongProduct","late","other"]},"quantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"note":{"$ref":"common.schema.json#/$defs/text"}},"required":["reason"],"additionalProperties":false}}};

function validate112(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate112.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate112.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate112.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate112.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate112.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate112.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate112.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate112.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate112.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate112.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate112.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate112.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate112.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate112.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate112.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate112.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate112.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate112.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate112.errors = vErrors;
return errors === 0;
}
validate112.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate118(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate118.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate118.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate118.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate118.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate118.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate118.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate118.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate118.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate118.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate118.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate118.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate118.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate118.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate118.errors = vErrors;
return errors === 0;
}
validate118.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate120(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate120.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate120.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate120.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate120.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate120.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate120.errors = vErrors;
return errors === 0;
}
validate120.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema198 = {"title":"ReceivingLine","description":"`receivedQuantity` is what arrived, accepted or not: zero for a line that is missing. `acceptedQuantity` is the part of it that the receiver keeps; absent means all of it, so a line with goods that are damaged, expired or of another product always gives it.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"despatchedQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"receivedQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"acceptedQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"discrepancies":{"description":"Why the line differs from what was announced, one entry per reason.","type":"array","items":{"$ref":"#/$defs/discrepancy"}},"sscc":{"description":"The logistic units the goods of the line arrived on.","type":"array","items":{"$ref":"common.schema.json#/$defs/sscc"}},"batchNumber":{"$ref":"common.schema.json#/$defs/identifier"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","receivedQuantity"],"if":{"properties":{"discrepancies":{"type":"array","contains":{"type":"object","properties":{"reason":{"enum":["damaged","expired","wrongProduct"]}},"required":["reason"]}}},"required":["discrepancies"]},"then":{"properties":{"acceptedQuantity":{}},"required":["acceptedQuantity"]},"additionalProperties":false};

function validate123(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate123.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate123.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gtin") || (key0 === "supplierItemId")) || (key0 === "buyerItemId")) || (key0 === "description"))){
validate123.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gtin !== undefined){
let data0 = data.gtin;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern8.test(data0)){
validate123.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/pattern",keyword:"pattern",params:{pattern: "^([0-9]{8}|[0-9]{12,14})$"},message:"must match pattern \""+"^([0-9]{8}|[0-9]{12,14})$"+"\""}];
return false;
}
}
else {
validate123.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.supplierItemId !== undefined){
let data1 = data.supplierItemId;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate123.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate123.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate123.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.buyerItemId !== undefined){
let data2 = data.buyerItemId;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate123.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate123.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate123.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.description !== undefined){
let data3 = data.description;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data3 === "string"){
if(func2(data3) > 1000){
validate123.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate123.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate123.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate123.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate123.errors = vErrors;
return errors === 0;
}
validate123.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const schema205 = {"title":"UnsignedQuantity","description":"A quantity that cannot be negative: what was counted or asked for.","type":"object","properties":{"value":{"$ref":"#/$defs/unsignedDecimal"},"unit":{"$ref":"#/$defs/unit"}},"required":["value"],"additionalProperties":false};

function validate125(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate125.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate125.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate125.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate125.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data0)){
validate125.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate125.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate125.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate125.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate125.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate125.errors = vErrors;
return errors === 0;
}
validate125.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const schema208 = {"title":"ReceivingDiscrepancy","description":"A quantity that is missing, was not announced, or is not accepted: `reason` says which, as the quantity is never negative. `note` says what an `other` reason is.","type":"object","properties":{"reason":{"description":"What differs, seen from the receiver.","enum":["missing","excess","damaged","expired","notAnnounced","wrongProduct","late","other"]},"quantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"note":{"$ref":"common.schema.json#/$defs/text"}},"required":["reason"],"additionalProperties":false};

function validate129(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate129.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.reason === undefined) && (missing0 = "reason")){
validate129.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(((key0 === "reason") || (key0 === "quantity")) || (key0 === "note"))){
validate129.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.reason !== undefined){
let data0 = data.reason;
const _errs2 = errors;
if(!((((((((data0 === "missing") || (data0 === "excess")) || (data0 === "damaged")) || (data0 === "expired")) || (data0 === "notAnnounced")) || (data0 === "wrongProduct")) || (data0 === "late")) || (data0 === "other"))){
validate129.errors = [{instancePath:instancePath+"/reason",schemaPath:"#/properties/reason/enum",keyword:"enum",params:{allowedValues: schema208.properties.reason.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.quantity !== undefined){
const _errs3 = errors;
if(!(validate125(data.quantity, {instancePath:instancePath+"/quantity",parentData:data,parentDataProperty:"quantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate125.errors : vErrors.concat(validate125.errors);
errors = vErrors.length;
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.note !== undefined){
let data2 = data.note;
const _errs4 = errors;
const _errs5 = errors;
if(errors === _errs5){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate129.errors = [{instancePath:instancePath+"/note",schemaPath:"common.schema.json#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate129.errors = [{instancePath:instancePath+"/note",schemaPath:"common.schema.json#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate129.errors = [{instancePath:instancePath+"/note",schemaPath:"common.schema.json#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
else {
validate129.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate129.errors = vErrors;
return errors === 0;
}
validate129.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate122(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate122.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
const _errs1 = errors;
let valid0 = true;
const _errs2 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.discrepancies === undefined) && (missing0 = "discrepancies")){
const err0 = {};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
else {
if(data.discrepancies !== undefined){
let data0 = data.discrepancies;
const _errs3 = errors;
if(errors === _errs3){
if(Array.isArray(data0)){
const _errs5 = errors;
const len0 = data0.length;
for(let i0=0; i0<len0; i0++){
let data1 = data0[i0];
const _errs6 = errors;
if(errors === _errs6){
if(data1 && typeof data1 == "object" && !Array.isArray(data1)){
let missing1;
if((data1.reason === undefined) && (missing1 = "reason")){
const err1 = {};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
else {
if(data1.reason !== undefined){
let data2 = data1.reason;
if(!(((data2 === "damaged") || (data2 === "expired")) || (data2 === "wrongProduct"))){
const err2 = {};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
}
}
else {
const err3 = {};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
var valid2 = _errs6 === errors;
if(valid2){
break;
}
}
if(!valid2){
const err4 = {};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
}
else {
errors = _errs5;
if(vErrors !== null){
if(_errs5){
vErrors.length = _errs5;
}
else {
vErrors = null;
}
}
}
}
else {
const err5 = {};
if(vErrors === null){
vErrors = [err5];
}
else {
vErrors.push(err5);
}
errors++;
}
}
}
}
}
var _valid0 = _errs2 === errors;
errors = _errs1;
if(vErrors !== null){
if(_errs1){
vErrors.length = _errs1;
}
else {
vErrors = null;
}
}
if(_valid0){
const _errs9 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
let missing2;
if((data.acceptedQuantity === undefined) && (missing2 = "acceptedQuantity")){
validate122.errors = [{instancePath,schemaPath:"#/then/required",keyword:"required",params:{missingProperty: missing2},message:"must have required property '"+missing2+"'"}];
return false;
}
}
var _valid0 = _errs9 === errors;
valid0 = _valid0;
if(valid0){
var props0 = {};
props0.acceptedQuantity = true;
props0.discrepancies = true;
}
}
if(!valid0){
const err6 = {instancePath,schemaPath:"#/if",keyword:"if",params:{failingKeyword: "then"},message:"must match \"then\" schema"};
if(vErrors === null){
vErrors = [err6];
}
else {
vErrors.push(err6);
}
errors++;
validate122.errors = vErrors;
return false;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing3;
if((((data.lineNumber === undefined) && (missing3 = "lineNumber")) || ((data.product === undefined) && (missing3 = "product"))) || ((data.receivedQuantity === undefined) && (missing3 = "receivedQuantity"))){
validate122.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing3},message:"must have required property '"+missing3+"'"}];
return false;
}
else {
const _errs10 = errors;
for(const key0 in data){
if(!(func1.call(schema198.properties, key0))){
validate122.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs10 === errors){
if(data.lineNumber !== undefined){
let data3 = data.lineNumber;
const _errs11 = errors;
const _errs12 = errors;
if(!(((typeof data3 == "number") && (!(data3 % 1) && !isNaN(data3))) && (isFinite(data3)))){
validate122.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs12){
if((typeof data3 == "number") && (isFinite(data3))){
if(data3 < 1 || isNaN(data3)){
validate122.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid4 = _errs11 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.product !== undefined){
const _errs14 = errors;
if(!(validate123(data.product, {instancePath:instancePath+"/product",parentData:data,parentDataProperty:"product",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate123.errors : vErrors.concat(validate123.errors);
errors = vErrors.length;
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.despatchedQuantity !== undefined){
const _errs15 = errors;
if(!(validate125(data.despatchedQuantity, {instancePath:instancePath+"/despatchedQuantity",parentData:data,parentDataProperty:"despatchedQuantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate125.errors : vErrors.concat(validate125.errors);
errors = vErrors.length;
}
var valid4 = _errs15 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.receivedQuantity !== undefined){
const _errs16 = errors;
if(!(validate125(data.receivedQuantity, {instancePath:instancePath+"/receivedQuantity",parentData:data,parentDataProperty:"receivedQuantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate125.errors : vErrors.concat(validate125.errors);
errors = vErrors.length;
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.acceptedQuantity !== undefined){
const _errs17 = errors;
if(!(validate125(data.acceptedQuantity, {instancePath:instancePath+"/acceptedQuantity",parentData:data,parentDataProperty:"acceptedQuantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate125.errors : vErrors.concat(validate125.errors);
errors = vErrors.length;
}
var valid4 = _errs17 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.discrepancies !== undefined){
let data8 = data.discrepancies;
const _errs18 = errors;
if(errors === _errs18){
if(Array.isArray(data8)){
var valid6 = true;
const len1 = data8.length;
for(let i1=0; i1<len1; i1++){
const _errs20 = errors;
if(!(validate129(data8[i1], {instancePath:instancePath+"/discrepancies/" + i1,parentData:data8,parentDataProperty:i1,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate129.errors : vErrors.concat(validate129.errors);
errors = vErrors.length;
}
var valid6 = _errs20 === errors;
if(!valid6){
break;
}
}
}
else {
validate122.errors = [{instancePath:instancePath+"/discrepancies",schemaPath:"#/properties/discrepancies/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid4 = _errs18 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.sscc !== undefined){
let data10 = data.sscc;
const _errs21 = errors;
if(errors === _errs21){
if(Array.isArray(data10)){
var valid7 = true;
const len2 = data10.length;
for(let i2=0; i2<len2; i2++){
let data11 = data10[i2];
const _errs23 = errors;
const _errs24 = errors;
if(errors === _errs24){
if(typeof data11 === "string"){
if(!pattern26.test(data11)){
validate122.errors = [{instancePath:instancePath+"/sscc/" + i2,schemaPath:"common.schema.json#/$defs/sscc/pattern",keyword:"pattern",params:{pattern: "^[0-9]{18}$"},message:"must match pattern \""+"^[0-9]{18}$"+"\""}];
return false;
}
}
else {
validate122.errors = [{instancePath:instancePath+"/sscc/" + i2,schemaPath:"common.schema.json#/$defs/sscc/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid7 = _errs23 === errors;
if(!valid7){
break;
}
}
}
else {
validate122.errors = [{instancePath:instancePath+"/sscc",schemaPath:"#/properties/sscc/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid4 = _errs21 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.batchNumber !== undefined){
let data12 = data.batchNumber;
const _errs26 = errors;
const _errs27 = errors;
if(errors === _errs27){
if(typeof data12 === "string"){
if(func2(data12) > 70){
validate122.errors = [{instancePath:instancePath+"/batchNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data12) < 1){
validate122.errors = [{instancePath:instancePath+"/batchNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate122.errors = [{instancePath:instancePath+"/batchNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs26 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.notes !== undefined){
const _errs29 = errors;
if(!(validate120(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate120.errors : vErrors.concat(validate120.errors);
errors = vErrors.length;
}
var valid4 = _errs29 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate122.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate122.errors = vErrors;
return errors === 0;
}
validate122.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate111(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/receiving-advice.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate111.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((((((data.documentType === undefined) && (missing0 = "documentType")) || ((data.schemaVersion === undefined) && (missing0 = "schemaVersion"))) || ((data.documentNumber === undefined) && (missing0 = "documentNumber"))) || ((data.issueDate === undefined) && (missing0 = "issueDate"))) || ((data.parties === undefined) && (missing0 = "parties"))) || ((data.lines === undefined) && (missing0 = "lines"))){
validate111.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(func1.call(schema183.properties, key0))){
validate111.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.documentType !== undefined){
const _errs2 = errors;
if("receivingAdvice" !== data.documentType){
validate111.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "receivingAdvice"},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.schemaVersion !== undefined){
const _errs3 = errors;
if(1 !== data.schemaVersion){
validate111.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentFunction !== undefined){
let data2 = data.documentFunction;
const _errs4 = errors;
if(!(((data2 === "original") || (data2 === "replacement")) || (data2 === "cancellation"))){
validate111.errors = [{instancePath:instancePath+"/documentFunction",schemaPath:"common.schema.json#/$defs/documentFunction/enum",keyword:"enum",params:{allowedValues: schema33.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentNumber !== undefined){
let data3 = data.documentNumber;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data3 === "string"){
if(func2(data3) > 70){
validate111.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate111.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate111.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.issueDate !== undefined){
let data4 = data.issueDate;
const _errs9 = errors;
const _errs11 = errors;
let valid4 = false;
const _errs12 = errors;
if(errors === _errs12){
if(errors === _errs12){
if(typeof data4 === "string"){
if(!(formats0.validate(data4))){
const err0 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
}
else {
const err1 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
}
}
var _valid0 = _errs12 === errors;
valid4 = valid4 || _valid0;
const _errs14 = errors;
if(errors === _errs14){
if(errors === _errs14){
if(typeof data4 === "string"){
if(!(formats2.validate(data4))){
const err2 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
else {
const err3 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
}
var _valid0 = _errs14 === errors;
valid4 = valid4 || _valid0;
if(!valid4){
const err4 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
validate111.errors = vErrors;
return false;
}
else {
errors = _errs11;
if(vErrors !== null){
if(_errs11){
vErrors.length = _errs11;
}
else {
vErrors = null;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.receivedDate !== undefined){
let data5 = data.receivedDate;
const _errs16 = errors;
const _errs18 = errors;
let valid6 = false;
const _errs19 = errors;
if(errors === _errs19){
if(errors === _errs19){
if(typeof data5 === "string"){
if(!(formats0.validate(data5))){
const err5 = {instancePath:instancePath+"/receivedDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err5];
}
else {
vErrors.push(err5);
}
errors++;
}
}
else {
const err6 = {instancePath:instancePath+"/receivedDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err6];
}
else {
vErrors.push(err6);
}
errors++;
}
}
}
var _valid1 = _errs19 === errors;
valid6 = valid6 || _valid1;
const _errs21 = errors;
if(errors === _errs21){
if(errors === _errs21){
if(typeof data5 === "string"){
if(!(formats2.validate(data5))){
const err7 = {instancePath:instancePath+"/receivedDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err7];
}
else {
vErrors.push(err7);
}
errors++;
}
}
else {
const err8 = {instancePath:instancePath+"/receivedDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err8];
}
else {
vErrors.push(err8);
}
errors++;
}
}
}
var _valid1 = _errs21 === errors;
valid6 = valid6 || _valid1;
if(!valid6){
const err9 = {instancePath:instancePath+"/receivedDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err9];
}
else {
vErrors.push(err9);
}
errors++;
validate111.errors = vErrors;
return false;
}
else {
errors = _errs18;
if(vErrors !== null){
if(_errs18){
vErrors.length = _errs18;
}
else {
vErrors = null;
}
}
}
var valid0 = _errs16 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.parties !== undefined){
let data6 = data.parties;
const _errs23 = errors;
if(errors === _errs23){
if(data6 && typeof data6 == "object" && !Array.isArray(data6)){
let missing1;
if(((data6.buyer === undefined) && (missing1 = "buyer")) || ((data6.supplier === undefined) && (missing1 = "supplier"))){
validate111.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
else {
const _errs25 = errors;
for(const key1 in data6){
if(!((((key1 === "buyer") || (key1 === "supplier")) || (key1 === "shipFrom")) || (key1 === "shipTo"))){
validate111.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs25 === errors){
if(data6.buyer !== undefined){
const _errs26 = errors;
if(!(validate112(data6.buyer, {instancePath:instancePath+"/parties/buyer",parentData:data6,parentDataProperty:"buyer",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate112.errors : vErrors.concat(validate112.errors);
errors = vErrors.length;
}
var valid7 = _errs26 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data6.supplier !== undefined){
const _errs27 = errors;
if(!(validate112(data6.supplier, {instancePath:instancePath+"/parties/supplier",parentData:data6,parentDataProperty:"supplier",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate112.errors : vErrors.concat(validate112.errors);
errors = vErrors.length;
}
var valid7 = _errs27 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data6.shipFrom !== undefined){
const _errs28 = errors;
if(!(validate112(data6.shipFrom, {instancePath:instancePath+"/parties/shipFrom",parentData:data6,parentDataProperty:"shipFrom",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate112.errors : vErrors.concat(validate112.errors);
errors = vErrors.length;
}
var valid7 = _errs28 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data6.shipTo !== undefined){
const _errs29 = errors;
if(!(validate112(data6.shipTo, {instancePath:instancePath+"/parties/shipTo",parentData:data6,parentDataProperty:"shipTo",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate112.errors : vErrors.concat(validate112.errors);
errors = vErrors.length;
}
var valid7 = _errs29 === errors;
}
else {
var valid7 = true;
}
}
}
}
}
}
}
else {
validate111.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs23 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.references !== undefined){
let data11 = data.references;
const _errs30 = errors;
if(errors === _errs30){
if(Array.isArray(data11)){
var valid8 = true;
const len0 = data11.length;
for(let i0=0; i0<len0; i0++){
const _errs32 = errors;
if(!(validate118(data11[i0], {instancePath:instancePath+"/references/" + i0,parentData:data11,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate118.errors : vErrors.concat(validate118.errors);
errors = vErrors.length;
}
var valid8 = _errs32 === errors;
if(!valid8){
break;
}
}
}
else {
validate111.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs30 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs33 = errors;
if(!(validate120(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate120.errors : vErrors.concat(validate120.errors);
errors = vErrors.length;
}
var valid0 = _errs33 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.lines !== undefined){
let data14 = data.lines;
const _errs34 = errors;
if(errors === _errs34){
if(Array.isArray(data14)){
if(data14.length < 1){
validate111.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid9 = true;
const len1 = data14.length;
for(let i1=0; i1<len1; i1++){
const _errs36 = errors;
if(!(validate122(data14[i1], {instancePath:instancePath+"/lines/" + i1,parentData:data14,parentDataProperty:i1,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate122.errors : vErrors.concat(validate122.errors);
errors = vErrors.length;
}
var valid9 = _errs36 === errors;
if(!valid9){
break;
}
}
}
}
else {
validate111.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs34 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate111.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate111.errors = vErrors;
return errors === 0;
}
validate111.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


const schema212 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/order-change.schema.json","title":"OrderChange","description":"A buyer's request to change an order it has already sent, or to cancel it (canonical document, version 1). `documentNumber` is the number of the change, not of the order, and `requestedDeliveryDate` the new date of the whole order.","type":"object","properties":{"documentType":{"description":"What the document is.","const":"orderChange"},"schemaVersion":{"description":"The version of this schema.","const":1},"changeKind":{"description":"`change` says what changes and nothing else, each line with its `action`: what it does not mention stays as it was ordered. `replacement` gives the whole order again, as it is now: each line with its quantity and no `action`, and a line that is not in it is no longer ordered. `cancellation` cancels the whole order, and has no line.","enum":["change","replacement","cancellation"]},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"requestedDeliveryDate":{"$ref":"common.schema.json#/$defs/date"},"currency":{"$ref":"common.schema.json#/$defs/currency"},"parties":{"description":"The buyer and the supplier of the order, where it is delivered (`shipTo`) and who is invoiced (`invoicee`), when these are not the buyer.","type":"object","properties":{"buyer":{"$ref":"common.schema.json#/$defs/party"},"supplier":{"$ref":"common.schema.json#/$defs/party"},"shipTo":{"$ref":"common.schema.json#/$defs/party"},"invoicee":{"$ref":"common.schema.json#/$defs/party"}},"required":["buyer","supplier"],"additionalProperties":false},"references":{"description":"Includes the order that is changed: at least one reference of type `order`.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"},"contains":{"type":"object","properties":{"type":{"const":"order"}},"required":["type"]}},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"The lines that change, or all of them in a replacement. Absent from a cancellation, and from a change of the header alone.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}}},"required":["documentType","schemaVersion","changeKind","documentNumber","issueDate","parties","references"],"if":{"properties":{"changeKind":{"const":"cancellation"}}},"then":{"properties":{"lines":false}},"else":{"if":{"properties":{"changeKind":{"const":"replacement"}}},"then":{"properties":{"lines":{"type":"array","items":{"type":"object","properties":{"action":false,"quantity":{}},"required":["quantity"]}}},"required":["lines"]},"else":{"properties":{"lines":{"type":"array","items":{"type":"object","properties":{"action":{}},"required":["action"]}}}}},"additionalProperties":false,"$defs":{"line":{"title":"OrderChangeLine","description":"`lineNumber` is that of the order, or a new one for an added line. `action` says what happens to the line in a `change`. `quantity`, `unitPrice` and `requestedDeliveryDate` are the values after the change; an added line, and a line of a replacement, always has its quantity.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"action":{"description":"What happens to the line, in a `change` only: a line `added` gives its quantity, and the others name a line of the order.","enum":["added","changed","cancelled","unchanged"]},"product":{"$ref":"common.schema.json#/$defs/product"},"quantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"previousQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"unitPrice":{"$ref":"common.schema.json#/$defs/unitPrice"},"requestedDeliveryDate":{"$ref":"common.schema.json#/$defs/date"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product"],"if":{"properties":{"action":{"enum":["changed","cancelled","unchanged"]}},"required":["action"]},"else":{"properties":{"quantity":{}},"required":["quantity"]},"additionalProperties":false}}};

function validate135(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate135.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate135.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate135.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate135.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate135.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate135.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate135.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate135.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate135.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate135.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate135.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate135.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate135.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate135.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate135.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate135.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate135.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate135.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate135.errors = vErrors;
return errors === 0;
}
validate135.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate141(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate141.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate141.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate141.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate141.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate141.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate141.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate141.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate141.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate141.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate141.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate141.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate141.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate141.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate141.errors = vErrors;
return errors === 0;
}
validate141.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate143(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate143.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate143.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate143.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate143.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate143.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate143.errors = vErrors;
return errors === 0;
}
validate143.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema227 = {"title":"OrderChangeLine","description":"`lineNumber` is that of the order, or a new one for an added line. `action` says what happens to the line in a `change`. `quantity`, `unitPrice` and `requestedDeliveryDate` are the values after the change; an added line, and a line of a replacement, always has its quantity.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"action":{"description":"What happens to the line, in a `change` only: a line `added` gives its quantity, and the others name a line of the order.","enum":["added","changed","cancelled","unchanged"]},"product":{"$ref":"common.schema.json#/$defs/product"},"quantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"previousQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"unitPrice":{"$ref":"common.schema.json#/$defs/unitPrice"},"requestedDeliveryDate":{"$ref":"common.schema.json#/$defs/date"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product"],"if":{"properties":{"action":{"enum":["changed","cancelled","unchanged"]}},"required":["action"]},"else":{"properties":{"quantity":{}},"required":["quantity"]},"additionalProperties":false};

function validate146(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate146.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate146.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gtin") || (key0 === "supplierItemId")) || (key0 === "buyerItemId")) || (key0 === "description"))){
validate146.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gtin !== undefined){
let data0 = data.gtin;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern8.test(data0)){
validate146.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/pattern",keyword:"pattern",params:{pattern: "^([0-9]{8}|[0-9]{12,14})$"},message:"must match pattern \""+"^([0-9]{8}|[0-9]{12,14})$"+"\""}];
return false;
}
}
else {
validate146.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.supplierItemId !== undefined){
let data1 = data.supplierItemId;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate146.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate146.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate146.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.buyerItemId !== undefined){
let data2 = data.buyerItemId;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate146.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate146.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate146.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.description !== undefined){
let data3 = data.description;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data3 === "string"){
if(func2(data3) > 1000){
validate146.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate146.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate146.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate146.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate146.errors = vErrors;
return errors === 0;
}
validate146.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate148(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate148.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate148.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate148.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate148.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data0)){
validate148.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate148.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate148.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate148.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate148.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate148.errors = vErrors;
return errors === 0;
}
validate148.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate151(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate151.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.amount === undefined) && (missing0 = "amount")){
validate151.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "amount") || (key0 === "basisQuantity"))){
validate151.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.amount !== undefined){
let data0 = data.amount;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate151.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data0)){
validate151.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate151.errors = [{instancePath:instancePath+"/amount",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.basisQuantity !== undefined){
let data1 = data.basisQuantity;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 32){
validate151.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data1)){
validate151.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate151.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate151.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate151.errors = vErrors;
return errors === 0;
}
validate151.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate145(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate145.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
const _errs1 = errors;
let valid0 = true;
const _errs2 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.action === undefined) && (missing0 = "action")){
const err0 = {};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
else {
if(data.action !== undefined){
let data0 = data.action;
if(!(((data0 === "changed") || (data0 === "cancelled")) || (data0 === "unchanged"))){
const err1 = {};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
}
}
}
var _valid0 = _errs2 === errors;
errors = _errs1;
if(vErrors !== null){
if(_errs1){
vErrors.length = _errs1;
}
else {
vErrors = null;
}
}
if(!_valid0){
const _errs4 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
let missing1;
if((data.quantity === undefined) && (missing1 = "quantity")){
validate145.errors = [{instancePath,schemaPath:"#/else/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
}
var _valid0 = _errs4 === errors;
valid0 = _valid0;
if(valid0){
var props0 = {};
props0.quantity = true;
props0.action = true;
}
}
if(!valid0){
const err2 = {instancePath,schemaPath:"#/if",keyword:"if",params:{failingKeyword: "else"},message:"must match \"else\" schema"};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
validate145.errors = vErrors;
return false;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing2;
if(((data.lineNumber === undefined) && (missing2 = "lineNumber")) || ((data.product === undefined) && (missing2 = "product"))){
validate145.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing2},message:"must have required property '"+missing2+"'"}];
return false;
}
else {
const _errs5 = errors;
for(const key0 in data){
if(!((((((((key0 === "lineNumber") || (key0 === "action")) || (key0 === "product")) || (key0 === "quantity")) || (key0 === "previousQuantity")) || (key0 === "unitPrice")) || (key0 === "requestedDeliveryDate")) || (key0 === "notes"))){
validate145.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs5 === errors){
if(data.lineNumber !== undefined){
let data1 = data.lineNumber;
const _errs6 = errors;
const _errs7 = errors;
if(!(((typeof data1 == "number") && (!(data1 % 1) && !isNaN(data1))) && (isFinite(data1)))){
validate145.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs7){
if((typeof data1 == "number") && (isFinite(data1))){
if(data1 < 1 || isNaN(data1)){
validate145.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid2 = _errs6 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data.action !== undefined){
let data2 = data.action;
const _errs9 = errors;
if(!((((data2 === "added") || (data2 === "changed")) || (data2 === "cancelled")) || (data2 === "unchanged"))){
validate145.errors = [{instancePath:instancePath+"/action",schemaPath:"#/properties/action/enum",keyword:"enum",params:{allowedValues: schema227.properties.action.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid2 = _errs9 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data.product !== undefined){
const _errs10 = errors;
if(!(validate146(data.product, {instancePath:instancePath+"/product",parentData:data,parentDataProperty:"product",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate146.errors : vErrors.concat(validate146.errors);
errors = vErrors.length;
}
var valid2 = _errs10 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data.quantity !== undefined){
const _errs11 = errors;
if(!(validate148(data.quantity, {instancePath:instancePath+"/quantity",parentData:data,parentDataProperty:"quantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate148.errors : vErrors.concat(validate148.errors);
errors = vErrors.length;
}
var valid2 = _errs11 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data.previousQuantity !== undefined){
const _errs12 = errors;
if(!(validate148(data.previousQuantity, {instancePath:instancePath+"/previousQuantity",parentData:data,parentDataProperty:"previousQuantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate148.errors : vErrors.concat(validate148.errors);
errors = vErrors.length;
}
var valid2 = _errs12 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data.unitPrice !== undefined){
const _errs13 = errors;
if(!(validate151(data.unitPrice, {instancePath:instancePath+"/unitPrice",parentData:data,parentDataProperty:"unitPrice",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate151.errors : vErrors.concat(validate151.errors);
errors = vErrors.length;
}
var valid2 = _errs13 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data.requestedDeliveryDate !== undefined){
let data7 = data.requestedDeliveryDate;
const _errs14 = errors;
const _errs15 = errors;
if(errors === _errs15){
if(errors === _errs15){
if(typeof data7 === "string"){
if(!(formats0.validate(data7))){
validate145.errors = [{instancePath:instancePath+"/requestedDeliveryDate",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate145.errors = [{instancePath:instancePath+"/requestedDeliveryDate",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid2 = _errs14 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data.notes !== undefined){
const _errs17 = errors;
if(!(validate143(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate143.errors : vErrors.concat(validate143.errors);
errors = vErrors.length;
}
var valid2 = _errs17 === errors;
}
else {
var valid2 = true;
}
}
}
}
}
}
}
}
}
}
}
else {
validate145.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate145.errors = vErrors;
return errors === 0;
}
validate145.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate134(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/order-change.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate134.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
const _errs1 = errors;
let valid0 = true;
const _errs2 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.changeKind !== undefined){
if("cancellation" !== data.changeKind){
const err0 = {};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
}
}
var _valid0 = _errs2 === errors;
errors = _errs1;
if(vErrors !== null){
if(_errs1){
vErrors.length = _errs1;
}
else {
vErrors = null;
}
}
let ifClause0;
if(_valid0){
const _errs4 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.lines !== undefined){
validate134.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/then/properties/lines/false schema",keyword:"false schema",params:{},message:"boolean schema is false"}];
return false;
}
}
var _valid0 = _errs4 === errors;
valid0 = _valid0;
if(valid0){
var props0 = {};
props0.lines = true;
props0.changeKind = true;
}
ifClause0 = "then";
}
else {
const _errs5 = errors;
const _errs6 = errors;
let valid3 = true;
const _errs7 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.changeKind !== undefined){
if("replacement" !== data.changeKind){
const err1 = {};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
}
}
var _valid1 = _errs7 === errors;
errors = _errs6;
if(vErrors !== null){
if(_errs6){
vErrors.length = _errs6;
}
else {
vErrors = null;
}
}
let ifClause1;
if(_valid1){
const _errs9 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.lines === undefined) && (missing0 = "lines")){
validate134.errors = [{instancePath,schemaPath:"#/else/then/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
if(data.lines !== undefined){
let data3 = data.lines;
const _errs10 = errors;
if(errors === _errs10){
if(Array.isArray(data3)){
var valid6 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs12 = errors;
if(errors === _errs12){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing1;
if((data4.quantity === undefined) && (missing1 = "quantity")){
validate134.errors = [{instancePath:instancePath+"/lines/" + i0,schemaPath:"#/else/then/properties/lines/items/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
else {
if(data4.action !== undefined){
validate134.errors = [{instancePath:instancePath+"/lines/" + i0+"/action",schemaPath:"#/else/then/properties/lines/items/properties/action/false schema",keyword:"false schema",params:{},message:"boolean schema is false"}];
return false;
}
}
}
else {
validate134.errors = [{instancePath:instancePath+"/lines/" + i0,schemaPath:"#/else/then/properties/lines/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid6 = _errs12 === errors;
if(!valid6){
break;
}
}
}
else {
validate134.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/else/then/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
}
}
}
var _valid1 = _errs9 === errors;
valid3 = _valid1;
if(valid3){
var props1 = {};
props1.lines = true;
props1.changeKind = true;
}
ifClause1 = "then";
}
else {
const _errs14 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.lines !== undefined){
let data6 = data.lines;
const _errs15 = errors;
if(errors === _errs15){
if(Array.isArray(data6)){
var valid9 = true;
const len1 = data6.length;
for(let i1=0; i1<len1; i1++){
let data7 = data6[i1];
const _errs17 = errors;
if(errors === _errs17){
if(data7 && typeof data7 == "object" && !Array.isArray(data7)){
let missing2;
if((data7.action === undefined) && (missing2 = "action")){
validate134.errors = [{instancePath:instancePath+"/lines/" + i1,schemaPath:"#/else/else/properties/lines/items/required",keyword:"required",params:{missingProperty: missing2},message:"must have required property '"+missing2+"'"}];
return false;
}
}
else {
validate134.errors = [{instancePath:instancePath+"/lines/" + i1,schemaPath:"#/else/else/properties/lines/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid9 = _errs17 === errors;
if(!valid9){
break;
}
}
}
else {
validate134.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/else/else/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
}
}
var _valid1 = _errs14 === errors;
valid3 = _valid1;
if(valid3){
if(props1 !== true){
props1 = props1 || {};
props1.lines = true;
}
}
ifClause1 = "else";
}
if(!valid3){
const err2 = {instancePath,schemaPath:"#/else/if",keyword:"if",params:{failingKeyword: ifClause1},message:"must match \""+ifClause1+"\" schema"};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
validate134.errors = vErrors;
return false;
}
var _valid0 = _errs5 === errors;
valid0 = _valid0;
if(valid0){
if(props0 !== true && props1 !== undefined){
if(props1 === true){
props0 = true;
}
else {
props0 = props0 || {};
Object.assign(props0, props1);
}
}
}
ifClause0 = "else";
}
if(!valid0){
const err3 = {instancePath,schemaPath:"#/if",keyword:"if",params:{failingKeyword: ifClause0},message:"must match \""+ifClause0+"\" schema"};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
validate134.errors = vErrors;
return false;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing3;
if((((((((data.documentType === undefined) && (missing3 = "documentType")) || ((data.schemaVersion === undefined) && (missing3 = "schemaVersion"))) || ((data.changeKind === undefined) && (missing3 = "changeKind"))) || ((data.documentNumber === undefined) && (missing3 = "documentNumber"))) || ((data.issueDate === undefined) && (missing3 = "issueDate"))) || ((data.parties === undefined) && (missing3 = "parties"))) || ((data.references === undefined) && (missing3 = "references"))){
validate134.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing3},message:"must have required property '"+missing3+"'"}];
return false;
}
else {
const _errs19 = errors;
for(const key0 in data){
if(!(func1.call(schema212.properties, key0))){
validate134.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs19 === errors){
if(data.documentType !== undefined){
const _errs20 = errors;
if("orderChange" !== data.documentType){
validate134.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "orderChange"},message:"must be equal to constant"}];
return false;
}
var valid10 = _errs20 === errors;
}
else {
var valid10 = true;
}
if(valid10){
if(data.schemaVersion !== undefined){
const _errs21 = errors;
if(1 !== data.schemaVersion){
validate134.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid10 = _errs21 === errors;
}
else {
var valid10 = true;
}
if(valid10){
if(data.changeKind !== undefined){
let data10 = data.changeKind;
const _errs22 = errors;
if(!(((data10 === "change") || (data10 === "replacement")) || (data10 === "cancellation"))){
validate134.errors = [{instancePath:instancePath+"/changeKind",schemaPath:"#/properties/changeKind/enum",keyword:"enum",params:{allowedValues: schema212.properties.changeKind.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid10 = _errs22 === errors;
}
else {
var valid10 = true;
}
if(valid10){
if(data.documentNumber !== undefined){
let data11 = data.documentNumber;
const _errs23 = errors;
const _errs24 = errors;
if(errors === _errs24){
if(typeof data11 === "string"){
if(func2(data11) > 70){
validate134.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data11) < 1){
validate134.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate134.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid10 = _errs23 === errors;
}
else {
var valid10 = true;
}
if(valid10){
if(data.issueDate !== undefined){
let data12 = data.issueDate;
const _errs26 = errors;
const _errs28 = errors;
let valid13 = false;
const _errs29 = errors;
if(errors === _errs29){
if(errors === _errs29){
if(typeof data12 === "string"){
if(!(formats0.validate(data12))){
const err4 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
}
}
else {
const err5 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err5];
}
else {
vErrors.push(err5);
}
errors++;
}
}
}
var _valid2 = _errs29 === errors;
valid13 = valid13 || _valid2;
const _errs31 = errors;
if(errors === _errs31){
if(errors === _errs31){
if(typeof data12 === "string"){
if(!(formats2.validate(data12))){
const err6 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err6];
}
else {
vErrors.push(err6);
}
errors++;
}
}
else {
const err7 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err7];
}
else {
vErrors.push(err7);
}
errors++;
}
}
}
var _valid2 = _errs31 === errors;
valid13 = valid13 || _valid2;
if(!valid13){
const err8 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err8];
}
else {
vErrors.push(err8);
}
errors++;
validate134.errors = vErrors;
return false;
}
else {
errors = _errs28;
if(vErrors !== null){
if(_errs28){
vErrors.length = _errs28;
}
else {
vErrors = null;
}
}
}
var valid10 = _errs26 === errors;
}
else {
var valid10 = true;
}
if(valid10){
if(data.requestedDeliveryDate !== undefined){
let data13 = data.requestedDeliveryDate;
const _errs33 = errors;
const _errs34 = errors;
if(errors === _errs34){
if(errors === _errs34){
if(typeof data13 === "string"){
if(!(formats0.validate(data13))){
validate134.errors = [{instancePath:instancePath+"/requestedDeliveryDate",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate134.errors = [{instancePath:instancePath+"/requestedDeliveryDate",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid10 = _errs33 === errors;
}
else {
var valid10 = true;
}
if(valid10){
if(data.currency !== undefined){
let data14 = data.currency;
const _errs36 = errors;
const _errs37 = errors;
if(errors === _errs37){
if(typeof data14 === "string"){
if(!pattern4.test(data14)){
validate134.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{3}$"},message:"must match pattern \""+"^[A-Z]{3}$"+"\""}];
return false;
}
}
else {
validate134.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid10 = _errs36 === errors;
}
else {
var valid10 = true;
}
if(valid10){
if(data.parties !== undefined){
let data15 = data.parties;
const _errs39 = errors;
if(errors === _errs39){
if(data15 && typeof data15 == "object" && !Array.isArray(data15)){
let missing4;
if(((data15.buyer === undefined) && (missing4 = "buyer")) || ((data15.supplier === undefined) && (missing4 = "supplier"))){
validate134.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing4},message:"must have required property '"+missing4+"'"}];
return false;
}
else {
const _errs41 = errors;
for(const key1 in data15){
if(!((((key1 === "buyer") || (key1 === "supplier")) || (key1 === "shipTo")) || (key1 === "invoicee"))){
validate134.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs41 === errors){
if(data15.buyer !== undefined){
const _errs42 = errors;
if(!(validate135(data15.buyer, {instancePath:instancePath+"/parties/buyer",parentData:data15,parentDataProperty:"buyer",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate135.errors : vErrors.concat(validate135.errors);
errors = vErrors.length;
}
var valid16 = _errs42 === errors;
}
else {
var valid16 = true;
}
if(valid16){
if(data15.supplier !== undefined){
const _errs43 = errors;
if(!(validate135(data15.supplier, {instancePath:instancePath+"/parties/supplier",parentData:data15,parentDataProperty:"supplier",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate135.errors : vErrors.concat(validate135.errors);
errors = vErrors.length;
}
var valid16 = _errs43 === errors;
}
else {
var valid16 = true;
}
if(valid16){
if(data15.shipTo !== undefined){
const _errs44 = errors;
if(!(validate135(data15.shipTo, {instancePath:instancePath+"/parties/shipTo",parentData:data15,parentDataProperty:"shipTo",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate135.errors : vErrors.concat(validate135.errors);
errors = vErrors.length;
}
var valid16 = _errs44 === errors;
}
else {
var valid16 = true;
}
if(valid16){
if(data15.invoicee !== undefined){
const _errs45 = errors;
if(!(validate135(data15.invoicee, {instancePath:instancePath+"/parties/invoicee",parentData:data15,parentDataProperty:"invoicee",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate135.errors : vErrors.concat(validate135.errors);
errors = vErrors.length;
}
var valid16 = _errs45 === errors;
}
else {
var valid16 = true;
}
}
}
}
}
}
}
else {
validate134.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid10 = _errs39 === errors;
}
else {
var valid10 = true;
}
if(valid10){
if(data.references !== undefined){
let data20 = data.references;
const _errs46 = errors;
if(errors === _errs46){
if(Array.isArray(data20)){
var valid17 = true;
const len2 = data20.length;
for(let i2=0; i2<len2; i2++){
const _errs48 = errors;
if(!(validate141(data20[i2], {instancePath:instancePath+"/references/" + i2,parentData:data20,parentDataProperty:i2,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate141.errors : vErrors.concat(validate141.errors);
errors = vErrors.length;
}
var valid17 = _errs48 === errors;
if(!valid17){
break;
}
}
if(valid17){
const _errs49 = errors;
const len3 = data20.length;
for(let i3=0; i3<len3; i3++){
let data22 = data20[i3];
const _errs50 = errors;
if(errors === _errs50){
if(data22 && typeof data22 == "object" && !Array.isArray(data22)){
let missing5;
if((data22.type === undefined) && (missing5 = "type")){
const err9 = {instancePath:instancePath+"/references/" + i3,schemaPath:"#/properties/references/contains/required",keyword:"required",params:{missingProperty: missing5},message:"must have required property '"+missing5+"'"};
if(vErrors === null){
vErrors = [err9];
}
else {
vErrors.push(err9);
}
errors++;
}
else {
if(data22.type !== undefined){
if("order" !== data22.type){
const err10 = {instancePath:instancePath+"/references/" + i3+"/type",schemaPath:"#/properties/references/contains/properties/type/const",keyword:"const",params:{allowedValue: "order"},message:"must be equal to constant"};
if(vErrors === null){
vErrors = [err10];
}
else {
vErrors.push(err10);
}
errors++;
}
}
}
}
else {
const err11 = {instancePath:instancePath+"/references/" + i3,schemaPath:"#/properties/references/contains/type",keyword:"type",params:{type: "object"},message:"must be object"};
if(vErrors === null){
vErrors = [err11];
}
else {
vErrors.push(err11);
}
errors++;
}
}
var valid18 = _errs50 === errors;
if(valid18){
break;
}
}
if(!valid18){
validate134.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/contains",keyword:"contains",params:{minContains: 1},message:"must contain at least 1 valid item(s)"}];
return false;
}
else {
errors = _errs49;
if(vErrors !== null){
if(_errs49){
vErrors.length = _errs49;
}
else {
vErrors = null;
}
}
}
}
}
else {
validate134.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid10 = _errs46 === errors;
}
else {
var valid10 = true;
}
if(valid10){
if(data.notes !== undefined){
const _errs53 = errors;
if(!(validate143(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate143.errors : vErrors.concat(validate143.errors);
errors = vErrors.length;
}
var valid10 = _errs53 === errors;
}
else {
var valid10 = true;
}
if(valid10){
if(data.lines !== undefined){
let data25 = data.lines;
const _errs54 = errors;
if(errors === _errs54){
if(Array.isArray(data25)){
if(data25.length < 1){
validate134.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid20 = true;
const len4 = data25.length;
for(let i4=0; i4<len4; i4++){
const _errs56 = errors;
if(!(validate145(data25[i4], {instancePath:instancePath+"/lines/" + i4,parentData:data25,parentDataProperty:i4,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate145.errors : vErrors.concat(validate145.errors);
errors = vErrors.length;
}
var valid20 = _errs56 === errors;
if(!valid20){
break;
}
}
}
}
else {
validate134.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid10 = _errs54 === errors;
}
else {
var valid10 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate134.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate134.errors = vErrors;
return errors === 0;
}
validate134.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


const schema241 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/price-catalogue.schema.json","title":"PriceCatalogue","description":"The products a supplier sells to a buyer, with their prices and ordering conditions (canonical document, version 1). `catalogueKind` says whether it replaces what the buyer knew (`full`) or only says what changes (`changes`).","type":"object","properties":{"documentType":{"description":"What the document is.","const":"priceCatalogue"},"schemaVersion":{"description":"The version of this schema.","const":1},"catalogueKind":{"description":"`full` replaces every price and product the buyer knew, `changes` says what changes and nothing else.","enum":["full","changes"]},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"validFrom":{"$ref":"common.schema.json#/$defs/date"},"validTo":{"$ref":"common.schema.json#/$defs/date"},"currency":{"$ref":"common.schema.json#/$defs/currency"},"parties":{"description":"`buyer` is absent from a catalogue that is the same for every buyer.","type":"object","properties":{"supplier":{"$ref":"common.schema.json#/$defs/party"},"buyer":{"$ref":"common.schema.json#/$defs/party"}},"required":["supplier"],"additionalProperties":false},"references":{"description":"Other documents this one is about, such as the contract.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"}},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"The products, one line each.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}}},"required":["documentType","schemaVersion","catalogueKind","documentNumber","issueDate","currency","parties","lines"],"if":{"properties":{"catalogueKind":{"const":"changes"}}},"then":{"properties":{"lines":{"type":"array","items":{"type":"object","properties":{"action":{}},"required":["action"]}}}},"else":{"properties":{"lines":{"type":"array","items":{"type":"object","properties":{"action":false}}}}},"additionalProperties":false,"$defs":{"line":{"title":"CatalogueLine","description":"A product. `action` says what happens to it in a catalogue of changes (`withdrawn`: no longer sold) and is absent from a full one. `validFrom` and `validTo` are those of the product when they differ from the catalogue's.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"action":{"description":"What happens to the product, in a catalogue of changes only.","enum":["added","changed","withdrawn","unchanged"]},"product":{"$ref":"common.schema.json#/$defs/product"},"brand":{"$ref":"common.schema.json#/$defs/text"},"validFrom":{"$ref":"common.schema.json#/$defs/date"},"validTo":{"$ref":"common.schema.json#/$defs/date"},"prices":{"description":"The prices of the product: one for each kind, quantity and period.","type":"array","items":{"$ref":"#/$defs/price"}},"tax":{"$ref":"common.schema.json#/$defs/tax"},"ordering":{"title":"OrderingConditions","description":"How the product is ordered: the least quantity of an order, and how many consumer units one ordered unit holds.","type":"object","properties":{"minimumQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"unitsPerPackage":{"$ref":"common.schema.json#/$defs/unsignedQuantity"}},"minProperties":1,"additionalProperties":false},"countryOfOrigin":{"$ref":"common.schema.json#/$defs/country"},"netWeight":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"grossWeight":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product"],"additionalProperties":false},"price":{"title":"CataloguePrice","description":"A price of `basisQuantity` units (one when absent) in the currency of the catalogue: `net` is what the buyer pays before tax, `gross` the price before its discounts, `promotional` a net price for a time, `suggestedRetail` the price advised to the consumer, tax included. `minimumQuantity` is the quantity from which it applies.","type":"object","properties":{"kind":{"description":"What the price is: net, gross, promotional, or advised to the consumer.","enum":["net","gross","promotional","suggestedRetail"]},"amount":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"basisQuantity":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"unit":{"$ref":"common.schema.json#/$defs/unit"},"minimumQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"validFrom":{"$ref":"common.schema.json#/$defs/date"},"validTo":{"$ref":"common.schema.json#/$defs/date"}},"required":["kind","amount"],"additionalProperties":false}}};

function validate156(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate156.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate156.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate156.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate156.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate156.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate156.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate156.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate156.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate156.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate156.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate156.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate156.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate156.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate156.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate156.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate156.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate156.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate156.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate156.errors = vErrors;
return errors === 0;
}
validate156.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate160(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate160.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate160.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate160.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate160.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate160.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate160.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate160.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate160.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate160.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate160.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate160.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate160.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate160.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate160.errors = vErrors;
return errors === 0;
}
validate160.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate162(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate162.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate162.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate162.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate162.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate162.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate162.errors = vErrors;
return errors === 0;
}
validate162.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema257 = {"title":"CatalogueLine","description":"A product. `action` says what happens to it in a catalogue of changes (`withdrawn`: no longer sold) and is absent from a full one. `validFrom` and `validTo` are those of the product when they differ from the catalogue's.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"action":{"description":"What happens to the product, in a catalogue of changes only.","enum":["added","changed","withdrawn","unchanged"]},"product":{"$ref":"common.schema.json#/$defs/product"},"brand":{"$ref":"common.schema.json#/$defs/text"},"validFrom":{"$ref":"common.schema.json#/$defs/date"},"validTo":{"$ref":"common.schema.json#/$defs/date"},"prices":{"description":"The prices of the product: one for each kind, quantity and period.","type":"array","items":{"$ref":"#/$defs/price"}},"tax":{"$ref":"common.schema.json#/$defs/tax"},"ordering":{"title":"OrderingConditions","description":"How the product is ordered: the least quantity of an order, and how many consumer units one ordered unit holds.","type":"object","properties":{"minimumQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"unitsPerPackage":{"$ref":"common.schema.json#/$defs/unsignedQuantity"}},"minProperties":1,"additionalProperties":false},"countryOfOrigin":{"$ref":"common.schema.json#/$defs/country"},"netWeight":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"grossWeight":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product"],"additionalProperties":false};

function validate165(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate165.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate165.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gtin") || (key0 === "supplierItemId")) || (key0 === "buyerItemId")) || (key0 === "description"))){
validate165.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gtin !== undefined){
let data0 = data.gtin;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern8.test(data0)){
validate165.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/pattern",keyword:"pattern",params:{pattern: "^([0-9]{8}|[0-9]{12,14})$"},message:"must match pattern \""+"^([0-9]{8}|[0-9]{12,14})$"+"\""}];
return false;
}
}
else {
validate165.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.supplierItemId !== undefined){
let data1 = data.supplierItemId;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate165.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate165.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate165.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.buyerItemId !== undefined){
let data2 = data.buyerItemId;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate165.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate165.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate165.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.description !== undefined){
let data3 = data.description;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data3 === "string"){
if(func2(data3) > 1000){
validate165.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate165.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate165.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate165.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate165.errors = vErrors;
return errors === 0;
}
validate165.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const schema267 = {"title":"CataloguePrice","description":"A price of `basisQuantity` units (one when absent) in the currency of the catalogue: `net` is what the buyer pays before tax, `gross` the price before its discounts, `promotional` a net price for a time, `suggestedRetail` the price advised to the consumer, tax included. `minimumQuantity` is the quantity from which it applies.","type":"object","properties":{"kind":{"description":"What the price is: net, gross, promotional, or advised to the consumer.","enum":["net","gross","promotional","suggestedRetail"]},"amount":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"basisQuantity":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"unit":{"$ref":"common.schema.json#/$defs/unit"},"minimumQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"validFrom":{"$ref":"common.schema.json#/$defs/date"},"validTo":{"$ref":"common.schema.json#/$defs/date"}},"required":["kind","amount"],"additionalProperties":false};

function validate168(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate168.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate168.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate168.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate168.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data0)){
validate168.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate168.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate168.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate168.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate168.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate168.errors = vErrors;
return errors === 0;
}
validate168.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate167(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate167.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.kind === undefined) && (missing0 = "kind")) || ((data.amount === undefined) && (missing0 = "amount"))){
validate167.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(((((((key0 === "kind") || (key0 === "amount")) || (key0 === "basisQuantity")) || (key0 === "unit")) || (key0 === "minimumQuantity")) || (key0 === "validFrom")) || (key0 === "validTo"))){
validate167.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.kind !== undefined){
let data0 = data.kind;
const _errs2 = errors;
if(!((((data0 === "net") || (data0 === "gross")) || (data0 === "promotional")) || (data0 === "suggestedRetail"))){
validate167.errors = [{instancePath:instancePath+"/kind",schemaPath:"#/properties/kind/enum",keyword:"enum",params:{allowedValues: schema267.properties.kind.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.amount !== undefined){
let data1 = data.amount;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 32){
validate167.errors = [{instancePath:instancePath+"/amount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data1)){
validate167.errors = [{instancePath:instancePath+"/amount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate167.errors = [{instancePath:instancePath+"/amount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.basisQuantity !== undefined){
let data2 = data.basisQuantity;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 32){
validate167.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"common.schema.json#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data2)){
validate167.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"common.schema.json#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate167.errors = [{instancePath:instancePath+"/basisQuantity",schemaPath:"common.schema.json#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data3 = data.unit;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(typeof data3 === "string"){
if(!pattern10.test(data3)){
validate167.errors = [{instancePath:instancePath+"/unit",schemaPath:"common.schema.json#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate167.errors = [{instancePath:instancePath+"/unit",schemaPath:"common.schema.json#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.minimumQuantity !== undefined){
const _errs12 = errors;
if(!(validate168(data.minimumQuantity, {instancePath:instancePath+"/minimumQuantity",parentData:data,parentDataProperty:"minimumQuantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate168.errors : vErrors.concat(validate168.errors);
errors = vErrors.length;
}
var valid0 = _errs12 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.validFrom !== undefined){
let data5 = data.validFrom;
const _errs13 = errors;
const _errs14 = errors;
if(errors === _errs14){
if(errors === _errs14){
if(typeof data5 === "string"){
if(!(formats0.validate(data5))){
validate167.errors = [{instancePath:instancePath+"/validFrom",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate167.errors = [{instancePath:instancePath+"/validFrom",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs13 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.validTo !== undefined){
let data6 = data.validTo;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(errors === _errs17){
if(typeof data6 === "string"){
if(!(formats0.validate(data6))){
validate167.errors = [{instancePath:instancePath+"/validTo",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate167.errors = [{instancePath:instancePath+"/validTo",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs16 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
else {
validate167.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate167.errors = vErrors;
return errors === 0;
}
validate167.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate171(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate171.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.category === undefined) && (missing0 = "category")){
validate171.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "category") || (key0 === "rate"))){
validate171.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.category !== undefined){
let data0 = data.category;
const _errs2 = errors;
if(!(((((((data0 === "standard") || (data0 === "zero")) || (data0 === "exempt")) || (data0 === "reverseCharge")) || (data0 === "intraCommunity")) || (data0 === "export")) || (data0 === "notSubject"))){
validate171.errors = [{instancePath:instancePath+"/category",schemaPath:"#/$defs/taxCategory/enum",keyword:"enum",params:{allowedValues: schema166.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.rate !== undefined){
let data1 = data.rate;
const _errs4 = errors;
const _errs5 = errors;
if(errors === _errs5){
if(typeof data1 === "string"){
if(func2(data1) > 32){
validate171.errors = [{instancePath:instancePath+"/rate",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data1)){
validate171.errors = [{instancePath:instancePath+"/rate",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate171.errors = [{instancePath:instancePath+"/rate",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate171.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate171.errors = vErrors;
return errors === 0;
}
validate171.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate164(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate164.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.lineNumber === undefined) && (missing0 = "lineNumber")) || ((data.product === undefined) && (missing0 = "product"))){
validate164.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(func1.call(schema257.properties, key0))){
validate164.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.lineNumber !== undefined){
let data0 = data.lineNumber;
const _errs2 = errors;
const _errs3 = errors;
if(!(((typeof data0 == "number") && (!(data0 % 1) && !isNaN(data0))) && (isFinite(data0)))){
validate164.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs3){
if((typeof data0 == "number") && (isFinite(data0))){
if(data0 < 1 || isNaN(data0)){
validate164.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.action !== undefined){
let data1 = data.action;
const _errs5 = errors;
if(!((((data1 === "added") || (data1 === "changed")) || (data1 === "withdrawn")) || (data1 === "unchanged"))){
validate164.errors = [{instancePath:instancePath+"/action",schemaPath:"#/properties/action/enum",keyword:"enum",params:{allowedValues: schema257.properties.action.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.product !== undefined){
const _errs6 = errors;
if(!(validate165(data.product, {instancePath:instancePath+"/product",parentData:data,parentDataProperty:"product",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate165.errors : vErrors.concat(validate165.errors);
errors = vErrors.length;
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.brand !== undefined){
let data3 = data.brand;
const _errs7 = errors;
const _errs8 = errors;
if(errors === _errs8){
if(typeof data3 === "string"){
if(func2(data3) > 1000){
validate164.errors = [{instancePath:instancePath+"/brand",schemaPath:"common.schema.json#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate164.errors = [{instancePath:instancePath+"/brand",schemaPath:"common.schema.json#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate164.errors = [{instancePath:instancePath+"/brand",schemaPath:"common.schema.json#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.validFrom !== undefined){
let data4 = data.validFrom;
const _errs10 = errors;
const _errs11 = errors;
if(errors === _errs11){
if(errors === _errs11){
if(typeof data4 === "string"){
if(!(formats0.validate(data4))){
validate164.errors = [{instancePath:instancePath+"/validFrom",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate164.errors = [{instancePath:instancePath+"/validFrom",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs10 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.validTo !== undefined){
let data5 = data.validTo;
const _errs13 = errors;
const _errs14 = errors;
if(errors === _errs14){
if(errors === _errs14){
if(typeof data5 === "string"){
if(!(formats0.validate(data5))){
validate164.errors = [{instancePath:instancePath+"/validTo",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate164.errors = [{instancePath:instancePath+"/validTo",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs13 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.prices !== undefined){
let data6 = data.prices;
const _errs16 = errors;
if(errors === _errs16){
if(Array.isArray(data6)){
var valid5 = true;
const len0 = data6.length;
for(let i0=0; i0<len0; i0++){
const _errs18 = errors;
if(!(validate167(data6[i0], {instancePath:instancePath+"/prices/" + i0,parentData:data6,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate167.errors : vErrors.concat(validate167.errors);
errors = vErrors.length;
}
var valid5 = _errs18 === errors;
if(!valid5){
break;
}
}
}
else {
validate164.errors = [{instancePath:instancePath+"/prices",schemaPath:"#/properties/prices/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs16 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.tax !== undefined){
const _errs19 = errors;
if(!(validate171(data.tax, {instancePath:instancePath+"/tax",parentData:data,parentDataProperty:"tax",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate171.errors : vErrors.concat(validate171.errors);
errors = vErrors.length;
}
var valid0 = _errs19 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.ordering !== undefined){
let data9 = data.ordering;
const _errs20 = errors;
if(errors === _errs20){
if(data9 && typeof data9 == "object" && !Array.isArray(data9)){
if(Object.keys(data9).length < 1){
validate164.errors = [{instancePath:instancePath+"/ordering",schemaPath:"#/properties/ordering/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs22 = errors;
for(const key1 in data9){
if(!((key1 === "minimumQuantity") || (key1 === "unitsPerPackage"))){
validate164.errors = [{instancePath:instancePath+"/ordering",schemaPath:"#/properties/ordering/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs22 === errors){
if(data9.minimumQuantity !== undefined){
const _errs23 = errors;
if(!(validate168(data9.minimumQuantity, {instancePath:instancePath+"/ordering/minimumQuantity",parentData:data9,parentDataProperty:"minimumQuantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate168.errors : vErrors.concat(validate168.errors);
errors = vErrors.length;
}
var valid6 = _errs23 === errors;
}
else {
var valid6 = true;
}
if(valid6){
if(data9.unitsPerPackage !== undefined){
const _errs24 = errors;
if(!(validate168(data9.unitsPerPackage, {instancePath:instancePath+"/ordering/unitsPerPackage",parentData:data9,parentDataProperty:"unitsPerPackage",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate168.errors : vErrors.concat(validate168.errors);
errors = vErrors.length;
}
var valid6 = _errs24 === errors;
}
else {
var valid6 = true;
}
}
}
}
}
else {
validate164.errors = [{instancePath:instancePath+"/ordering",schemaPath:"#/properties/ordering/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs20 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.countryOfOrigin !== undefined){
let data12 = data.countryOfOrigin;
const _errs25 = errors;
const _errs26 = errors;
if(errors === _errs26){
if(typeof data12 === "string"){
if(!pattern6.test(data12)){
validate164.errors = [{instancePath:instancePath+"/countryOfOrigin",schemaPath:"common.schema.json#/$defs/country/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{2}$"},message:"must match pattern \""+"^[A-Z]{2}$"+"\""}];
return false;
}
}
else {
validate164.errors = [{instancePath:instancePath+"/countryOfOrigin",schemaPath:"common.schema.json#/$defs/country/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs25 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.netWeight !== undefined){
const _errs28 = errors;
if(!(validate168(data.netWeight, {instancePath:instancePath+"/netWeight",parentData:data,parentDataProperty:"netWeight",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate168.errors : vErrors.concat(validate168.errors);
errors = vErrors.length;
}
var valid0 = _errs28 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.grossWeight !== undefined){
const _errs29 = errors;
if(!(validate168(data.grossWeight, {instancePath:instancePath+"/grossWeight",parentData:data,parentDataProperty:"grossWeight",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate168.errors : vErrors.concat(validate168.errors);
errors = vErrors.length;
}
var valid0 = _errs29 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs30 = errors;
if(!(validate162(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate162.errors : vErrors.concat(validate162.errors);
errors = vErrors.length;
}
var valid0 = _errs30 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate164.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate164.errors = vErrors;
return errors === 0;
}
validate164.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate155(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/price-catalogue.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate155.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
const _errs1 = errors;
let valid0 = true;
const _errs2 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.catalogueKind !== undefined){
if("changes" !== data.catalogueKind){
const err0 = {};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
}
}
var _valid0 = _errs2 === errors;
errors = _errs1;
if(vErrors !== null){
if(_errs1){
vErrors.length = _errs1;
}
else {
vErrors = null;
}
}
let ifClause0;
if(_valid0){
const _errs4 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.lines !== undefined){
let data1 = data.lines;
const _errs5 = errors;
if(errors === _errs5){
if(Array.isArray(data1)){
var valid3 = true;
const len0 = data1.length;
for(let i0=0; i0<len0; i0++){
let data2 = data1[i0];
const _errs7 = errors;
if(errors === _errs7){
if(data2 && typeof data2 == "object" && !Array.isArray(data2)){
let missing0;
if((data2.action === undefined) && (missing0 = "action")){
validate155.errors = [{instancePath:instancePath+"/lines/" + i0,schemaPath:"#/then/properties/lines/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
}
else {
validate155.errors = [{instancePath:instancePath+"/lines/" + i0,schemaPath:"#/then/properties/lines/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs7 === errors;
if(!valid3){
break;
}
}
}
else {
validate155.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/then/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
}
}
var _valid0 = _errs4 === errors;
valid0 = _valid0;
if(valid0){
var props0 = {};
props0.lines = true;
props0.catalogueKind = true;
}
ifClause0 = "then";
}
else {
const _errs9 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.lines !== undefined){
let data3 = data.lines;
const _errs10 = errors;
if(errors === _errs10){
if(Array.isArray(data3)){
var valid5 = true;
const len1 = data3.length;
for(let i1=0; i1<len1; i1++){
let data4 = data3[i1];
const _errs12 = errors;
if(errors === _errs12){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
if(data4.action !== undefined){
validate155.errors = [{instancePath:instancePath+"/lines/" + i1+"/action",schemaPath:"#/else/properties/lines/items/properties/action/false schema",keyword:"false schema",params:{},message:"boolean schema is false"}];
return false;
}
}
else {
validate155.errors = [{instancePath:instancePath+"/lines/" + i1,schemaPath:"#/else/properties/lines/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid5 = _errs12 === errors;
if(!valid5){
break;
}
}
}
else {
validate155.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/else/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
}
}
var _valid0 = _errs9 === errors;
valid0 = _valid0;
if(valid0){
if(props0 !== true){
props0 = props0 || {};
props0.lines = true;
}
}
ifClause0 = "else";
}
if(!valid0){
const err1 = {instancePath,schemaPath:"#/if",keyword:"if",params:{failingKeyword: ifClause0},message:"must match \""+ifClause0+"\" schema"};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
validate155.errors = vErrors;
return false;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing1;
if(((((((((data.documentType === undefined) && (missing1 = "documentType")) || ((data.schemaVersion === undefined) && (missing1 = "schemaVersion"))) || ((data.catalogueKind === undefined) && (missing1 = "catalogueKind"))) || ((data.documentNumber === undefined) && (missing1 = "documentNumber"))) || ((data.issueDate === undefined) && (missing1 = "issueDate"))) || ((data.currency === undefined) && (missing1 = "currency"))) || ((data.parties === undefined) && (missing1 = "parties"))) || ((data.lines === undefined) && (missing1 = "lines"))){
validate155.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
else {
const _errs14 = errors;
for(const key0 in data){
if(!(func1.call(schema241.properties, key0))){
validate155.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs14 === errors){
if(data.documentType !== undefined){
const _errs15 = errors;
if("priceCatalogue" !== data.documentType){
validate155.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "priceCatalogue"},message:"must be equal to constant"}];
return false;
}
var valid7 = _errs15 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.schemaVersion !== undefined){
const _errs16 = errors;
if(1 !== data.schemaVersion){
validate155.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid7 = _errs16 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.catalogueKind !== undefined){
let data8 = data.catalogueKind;
const _errs17 = errors;
if(!((data8 === "full") || (data8 === "changes"))){
validate155.errors = [{instancePath:instancePath+"/catalogueKind",schemaPath:"#/properties/catalogueKind/enum",keyword:"enum",params:{allowedValues: schema241.properties.catalogueKind.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid7 = _errs17 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.documentNumber !== undefined){
let data9 = data.documentNumber;
const _errs18 = errors;
const _errs19 = errors;
if(errors === _errs19){
if(typeof data9 === "string"){
if(func2(data9) > 70){
validate155.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data9) < 1){
validate155.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate155.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid7 = _errs18 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.issueDate !== undefined){
let data10 = data.issueDate;
const _errs21 = errors;
const _errs23 = errors;
let valid10 = false;
const _errs24 = errors;
if(errors === _errs24){
if(errors === _errs24){
if(typeof data10 === "string"){
if(!(formats0.validate(data10))){
const err2 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
else {
const err3 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
}
var _valid1 = _errs24 === errors;
valid10 = valid10 || _valid1;
const _errs26 = errors;
if(errors === _errs26){
if(errors === _errs26){
if(typeof data10 === "string"){
if(!(formats2.validate(data10))){
const err4 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
}
}
else {
const err5 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err5];
}
else {
vErrors.push(err5);
}
errors++;
}
}
}
var _valid1 = _errs26 === errors;
valid10 = valid10 || _valid1;
if(!valid10){
const err6 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err6];
}
else {
vErrors.push(err6);
}
errors++;
validate155.errors = vErrors;
return false;
}
else {
errors = _errs23;
if(vErrors !== null){
if(_errs23){
vErrors.length = _errs23;
}
else {
vErrors = null;
}
}
}
var valid7 = _errs21 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.validFrom !== undefined){
let data11 = data.validFrom;
const _errs28 = errors;
const _errs29 = errors;
if(errors === _errs29){
if(errors === _errs29){
if(typeof data11 === "string"){
if(!(formats0.validate(data11))){
validate155.errors = [{instancePath:instancePath+"/validFrom",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate155.errors = [{instancePath:instancePath+"/validFrom",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid7 = _errs28 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.validTo !== undefined){
let data12 = data.validTo;
const _errs31 = errors;
const _errs32 = errors;
if(errors === _errs32){
if(errors === _errs32){
if(typeof data12 === "string"){
if(!(formats0.validate(data12))){
validate155.errors = [{instancePath:instancePath+"/validTo",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate155.errors = [{instancePath:instancePath+"/validTo",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid7 = _errs31 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.currency !== undefined){
let data13 = data.currency;
const _errs34 = errors;
const _errs35 = errors;
if(errors === _errs35){
if(typeof data13 === "string"){
if(!pattern4.test(data13)){
validate155.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{3}$"},message:"must match pattern \""+"^[A-Z]{3}$"+"\""}];
return false;
}
}
else {
validate155.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid7 = _errs34 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.parties !== undefined){
let data14 = data.parties;
const _errs37 = errors;
if(errors === _errs37){
if(data14 && typeof data14 == "object" && !Array.isArray(data14)){
let missing2;
if((data14.supplier === undefined) && (missing2 = "supplier")){
validate155.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing2},message:"must have required property '"+missing2+"'"}];
return false;
}
else {
const _errs39 = errors;
for(const key1 in data14){
if(!((key1 === "supplier") || (key1 === "buyer"))){
validate155.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs39 === errors){
if(data14.supplier !== undefined){
const _errs40 = errors;
if(!(validate156(data14.supplier, {instancePath:instancePath+"/parties/supplier",parentData:data14,parentDataProperty:"supplier",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate156.errors : vErrors.concat(validate156.errors);
errors = vErrors.length;
}
var valid14 = _errs40 === errors;
}
else {
var valid14 = true;
}
if(valid14){
if(data14.buyer !== undefined){
const _errs41 = errors;
if(!(validate156(data14.buyer, {instancePath:instancePath+"/parties/buyer",parentData:data14,parentDataProperty:"buyer",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate156.errors : vErrors.concat(validate156.errors);
errors = vErrors.length;
}
var valid14 = _errs41 === errors;
}
else {
var valid14 = true;
}
}
}
}
}
else {
validate155.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid7 = _errs37 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.references !== undefined){
let data17 = data.references;
const _errs42 = errors;
if(errors === _errs42){
if(Array.isArray(data17)){
var valid15 = true;
const len2 = data17.length;
for(let i2=0; i2<len2; i2++){
const _errs44 = errors;
if(!(validate160(data17[i2], {instancePath:instancePath+"/references/" + i2,parentData:data17,parentDataProperty:i2,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate160.errors : vErrors.concat(validate160.errors);
errors = vErrors.length;
}
var valid15 = _errs44 === errors;
if(!valid15){
break;
}
}
}
else {
validate155.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid7 = _errs42 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.notes !== undefined){
const _errs45 = errors;
if(!(validate162(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate162.errors : vErrors.concat(validate162.errors);
errors = vErrors.length;
}
var valid7 = _errs45 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.lines !== undefined){
let data20 = data.lines;
const _errs46 = errors;
if(errors === _errs46){
if(Array.isArray(data20)){
if(data20.length < 1){
validate155.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid16 = true;
const len3 = data20.length;
for(let i3=0; i3<len3; i3++){
const _errs48 = errors;
if(!(validate164(data20[i3], {instancePath:instancePath+"/lines/" + i3,parentData:data20,parentDataProperty:i3,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate164.errors : vErrors.concat(validate164.errors);
errors = vErrors.length;
}
var valid16 = _errs48 === errors;
if(!valid16){
break;
}
}
}
}
else {
validate155.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid7 = _errs46 === errors;
}
else {
var valid7 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate155.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate155.errors = vErrors;
return errors === 0;
}
validate155.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


const schema280 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/inventory-report.schema.json","title":"InventoryReport","description":"The stock someone holds, product by product, at a moment (canonical document, version 1): a retailer to its supplier, a supplier to its retailer, a warehouse keeper to the owner of the goods.","type":"object","properties":{"documentType":{"description":"What the document is.","const":"inventoryReport"},"schemaVersion":{"description":"The version of this schema.","const":1},"documentFunction":{"$ref":"common.schema.json#/$defs/documentFunction"},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"stockDate":{"$ref":"common.schema.json#/$defs/moment"},"parties":{"description":"`reporter` counted the stock and `recipient` is told. `supplier` and `buyer` say which of the two sells to the other, when the message does.","type":"object","properties":{"reporter":{"$ref":"common.schema.json#/$defs/party"},"recipient":{"$ref":"common.schema.json#/$defs/party"},"supplier":{"$ref":"common.schema.json#/$defs/party"},"buyer":{"$ref":"common.schema.json#/$defs/party"}},"required":["reporter","recipient"],"additionalProperties":false},"references":{"description":"Other documents this one is about, such as the contract.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"}},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"The stock, one line per product and location.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}}},"required":["documentType","schemaVersion","documentNumber","issueDate","stockDate","parties","lines"],"additionalProperties":false,"$defs":{"line":{"title":"InventoryLine","description":"The stock of one product at one location; a product at two locations is two lines. Without `location`, the stock is that of the reporter as a whole.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"location":{"$ref":"common.schema.json#/$defs/party"},"quantities":{"description":"The quantity of the product in each state.","type":"array","minItems":1,"items":{"$ref":"#/$defs/stock"}},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","quantities"],"additionalProperties":false},"stock":{"title":"StockQuantity","description":"A quantity of the product in one state; a state comes several times when it is given by batch. `onHand` is everything that is there, and includes `available` (free to be sold), `reserved`, `blocked` (on hold or in quality control) and `damaged`. `inTransit` is on its way in and `onOrder` ordered and not yet sent: neither is on hand. `minimum` and `maximum` are the levels the stock is kept between.","type":"object","properties":{"kind":{"description":"The state of the stock that the quantity is about.","enum":["onHand","available","reserved","blocked","damaged","inTransit","onOrder","minimum","maximum"]},"quantity":{"$ref":"common.schema.json#/$defs/quantity"},"batchNumber":{"$ref":"common.schema.json#/$defs/identifier"},"expiryDate":{"$ref":"common.schema.json#/$defs/date"}},"required":["kind","quantity"],"additionalProperties":false}}};

function validate180(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate180.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate180.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate180.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate180.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate180.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate180.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate180.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate180.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate180.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate180.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate180.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate180.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate180.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate180.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate180.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate180.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate180.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate180.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate180.errors = vErrors;
return errors === 0;
}
validate180.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate186(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate186.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate186.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate186.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate186.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate186.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate186.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate186.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate186.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate186.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate186.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate186.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate186.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate186.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate186.errors = vErrors;
return errors === 0;
}
validate186.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate188(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate188.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate188.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate188.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate188.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate188.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate188.errors = vErrors;
return errors === 0;
}
validate188.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema295 = {"title":"InventoryLine","description":"The stock of one product at one location; a product at two locations is two lines. Without `location`, the stock is that of the reporter as a whole.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"product":{"$ref":"common.schema.json#/$defs/product"},"location":{"$ref":"common.schema.json#/$defs/party"},"quantities":{"description":"The quantity of the product in each state.","type":"array","minItems":1,"items":{"$ref":"#/$defs/stock"}},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","quantities"],"additionalProperties":false};

function validate191(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate191.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate191.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gtin") || (key0 === "supplierItemId")) || (key0 === "buyerItemId")) || (key0 === "description"))){
validate191.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gtin !== undefined){
let data0 = data.gtin;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern8.test(data0)){
validate191.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/pattern",keyword:"pattern",params:{pattern: "^([0-9]{8}|[0-9]{12,14})$"},message:"must match pattern \""+"^([0-9]{8}|[0-9]{12,14})$"+"\""}];
return false;
}
}
else {
validate191.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.supplierItemId !== undefined){
let data1 = data.supplierItemId;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate191.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate191.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate191.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.buyerItemId !== undefined){
let data2 = data.buyerItemId;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate191.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate191.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate191.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.description !== undefined){
let data3 = data.description;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data3 === "string"){
if(func2(data3) > 1000){
validate191.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate191.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate191.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate191.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate191.errors = vErrors;
return errors === 0;
}
validate191.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

const schema302 = {"title":"StockQuantity","description":"A quantity of the product in one state; a state comes several times when it is given by batch. `onHand` is everything that is there, and includes `available` (free to be sold), `reserved`, `blocked` (on hold or in quality control) and `damaged`. `inTransit` is on its way in and `onOrder` ordered and not yet sent: neither is on hand. `minimum` and `maximum` are the levels the stock is kept between.","type":"object","properties":{"kind":{"description":"The state of the stock that the quantity is about.","enum":["onHand","available","reserved","blocked","damaged","inTransit","onOrder","minimum","maximum"]},"quantity":{"$ref":"common.schema.json#/$defs/quantity"},"batchNumber":{"$ref":"common.schema.json#/$defs/identifier"},"expiryDate":{"$ref":"common.schema.json#/$defs/date"}},"required":["kind","quantity"],"additionalProperties":false};

function validate195(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate195.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate195.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate195.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate195.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data0)){
validate195.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate195.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate195.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate195.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate195.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate195.errors = vErrors;
return errors === 0;
}
validate195.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate194(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate194.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.kind === undefined) && (missing0 = "kind")) || ((data.quantity === undefined) && (missing0 = "quantity"))){
validate194.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "kind") || (key0 === "quantity")) || (key0 === "batchNumber")) || (key0 === "expiryDate"))){
validate194.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.kind !== undefined){
let data0 = data.kind;
const _errs2 = errors;
if(!(((((((((data0 === "onHand") || (data0 === "available")) || (data0 === "reserved")) || (data0 === "blocked")) || (data0 === "damaged")) || (data0 === "inTransit")) || (data0 === "onOrder")) || (data0 === "minimum")) || (data0 === "maximum"))){
validate194.errors = [{instancePath:instancePath+"/kind",schemaPath:"#/properties/kind/enum",keyword:"enum",params:{allowedValues: schema302.properties.kind.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.quantity !== undefined){
const _errs3 = errors;
if(!(validate195(data.quantity, {instancePath:instancePath+"/quantity",parentData:data,parentDataProperty:"quantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate195.errors : vErrors.concat(validate195.errors);
errors = vErrors.length;
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.batchNumber !== undefined){
let data2 = data.batchNumber;
const _errs4 = errors;
const _errs5 = errors;
if(errors === _errs5){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate194.errors = [{instancePath:instancePath+"/batchNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate194.errors = [{instancePath:instancePath+"/batchNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate194.errors = [{instancePath:instancePath+"/batchNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.expiryDate !== undefined){
let data3 = data.expiryDate;
const _errs7 = errors;
const _errs8 = errors;
if(errors === _errs8){
if(errors === _errs8){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate194.errors = [{instancePath:instancePath+"/expiryDate",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate194.errors = [{instancePath:instancePath+"/expiryDate",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate194.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate194.errors = vErrors;
return errors === 0;
}
validate194.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate190(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate190.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((((data.lineNumber === undefined) && (missing0 = "lineNumber")) || ((data.product === undefined) && (missing0 = "product"))) || ((data.quantities === undefined) && (missing0 = "quantities"))){
validate190.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(((((key0 === "lineNumber") || (key0 === "product")) || (key0 === "location")) || (key0 === "quantities")) || (key0 === "notes"))){
validate190.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.lineNumber !== undefined){
let data0 = data.lineNumber;
const _errs2 = errors;
const _errs3 = errors;
if(!(((typeof data0 == "number") && (!(data0 % 1) && !isNaN(data0))) && (isFinite(data0)))){
validate190.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs3){
if((typeof data0 == "number") && (isFinite(data0))){
if(data0 < 1 || isNaN(data0)){
validate190.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.product !== undefined){
const _errs5 = errors;
if(!(validate191(data.product, {instancePath:instancePath+"/product",parentData:data,parentDataProperty:"product",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate191.errors : vErrors.concat(validate191.errors);
errors = vErrors.length;
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.location !== undefined){
const _errs6 = errors;
if(!(validate180(data.location, {instancePath:instancePath+"/location",parentData:data,parentDataProperty:"location",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate180.errors : vErrors.concat(validate180.errors);
errors = vErrors.length;
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.quantities !== undefined){
let data3 = data.quantities;
const _errs7 = errors;
if(errors === _errs7){
if(Array.isArray(data3)){
if(data3.length < 1){
validate190.errors = [{instancePath:instancePath+"/quantities",schemaPath:"#/properties/quantities/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid2 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
const _errs9 = errors;
if(!(validate194(data3[i0], {instancePath:instancePath+"/quantities/" + i0,parentData:data3,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate194.errors : vErrors.concat(validate194.errors);
errors = vErrors.length;
}
var valid2 = _errs9 === errors;
if(!valid2){
break;
}
}
}
}
else {
validate190.errors = [{instancePath:instancePath+"/quantities",schemaPath:"#/properties/quantities/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs10 = errors;
if(!(validate188(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate188.errors : vErrors.concat(validate188.errors);
errors = vErrors.length;
}
var valid0 = _errs10 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
else {
validate190.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate190.errors = vErrors;
return errors === 0;
}
validate190.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate179(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/inventory-report.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate179.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((((((((data.documentType === undefined) && (missing0 = "documentType")) || ((data.schemaVersion === undefined) && (missing0 = "schemaVersion"))) || ((data.documentNumber === undefined) && (missing0 = "documentNumber"))) || ((data.issueDate === undefined) && (missing0 = "issueDate"))) || ((data.stockDate === undefined) && (missing0 = "stockDate"))) || ((data.parties === undefined) && (missing0 = "parties"))) || ((data.lines === undefined) && (missing0 = "lines"))){
validate179.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(func1.call(schema280.properties, key0))){
validate179.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.documentType !== undefined){
const _errs2 = errors;
if("inventoryReport" !== data.documentType){
validate179.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "inventoryReport"},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.schemaVersion !== undefined){
const _errs3 = errors;
if(1 !== data.schemaVersion){
validate179.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentFunction !== undefined){
let data2 = data.documentFunction;
const _errs4 = errors;
if(!(((data2 === "original") || (data2 === "replacement")) || (data2 === "cancellation"))){
validate179.errors = [{instancePath:instancePath+"/documentFunction",schemaPath:"common.schema.json#/$defs/documentFunction/enum",keyword:"enum",params:{allowedValues: schema33.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentNumber !== undefined){
let data3 = data.documentNumber;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data3 === "string"){
if(func2(data3) > 70){
validate179.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate179.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate179.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.issueDate !== undefined){
let data4 = data.issueDate;
const _errs9 = errors;
const _errs11 = errors;
let valid4 = false;
const _errs12 = errors;
if(errors === _errs12){
if(errors === _errs12){
if(typeof data4 === "string"){
if(!(formats0.validate(data4))){
const err0 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
}
else {
const err1 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
}
}
var _valid0 = _errs12 === errors;
valid4 = valid4 || _valid0;
const _errs14 = errors;
if(errors === _errs14){
if(errors === _errs14){
if(typeof data4 === "string"){
if(!(formats2.validate(data4))){
const err2 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
else {
const err3 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
}
var _valid0 = _errs14 === errors;
valid4 = valid4 || _valid0;
if(!valid4){
const err4 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
validate179.errors = vErrors;
return false;
}
else {
errors = _errs11;
if(vErrors !== null){
if(_errs11){
vErrors.length = _errs11;
}
else {
vErrors = null;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.stockDate !== undefined){
let data5 = data.stockDate;
const _errs16 = errors;
const _errs18 = errors;
let valid6 = false;
const _errs19 = errors;
if(errors === _errs19){
if(errors === _errs19){
if(typeof data5 === "string"){
if(!(formats0.validate(data5))){
const err5 = {instancePath:instancePath+"/stockDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err5];
}
else {
vErrors.push(err5);
}
errors++;
}
}
else {
const err6 = {instancePath:instancePath+"/stockDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err6];
}
else {
vErrors.push(err6);
}
errors++;
}
}
}
var _valid1 = _errs19 === errors;
valid6 = valid6 || _valid1;
const _errs21 = errors;
if(errors === _errs21){
if(errors === _errs21){
if(typeof data5 === "string"){
if(!(formats2.validate(data5))){
const err7 = {instancePath:instancePath+"/stockDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err7];
}
else {
vErrors.push(err7);
}
errors++;
}
}
else {
const err8 = {instancePath:instancePath+"/stockDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err8];
}
else {
vErrors.push(err8);
}
errors++;
}
}
}
var _valid1 = _errs21 === errors;
valid6 = valid6 || _valid1;
if(!valid6){
const err9 = {instancePath:instancePath+"/stockDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err9];
}
else {
vErrors.push(err9);
}
errors++;
validate179.errors = vErrors;
return false;
}
else {
errors = _errs18;
if(vErrors !== null){
if(_errs18){
vErrors.length = _errs18;
}
else {
vErrors = null;
}
}
}
var valid0 = _errs16 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.parties !== undefined){
let data6 = data.parties;
const _errs23 = errors;
if(errors === _errs23){
if(data6 && typeof data6 == "object" && !Array.isArray(data6)){
let missing1;
if(((data6.reporter === undefined) && (missing1 = "reporter")) || ((data6.recipient === undefined) && (missing1 = "recipient"))){
validate179.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
else {
const _errs25 = errors;
for(const key1 in data6){
if(!((((key1 === "reporter") || (key1 === "recipient")) || (key1 === "supplier")) || (key1 === "buyer"))){
validate179.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs25 === errors){
if(data6.reporter !== undefined){
const _errs26 = errors;
if(!(validate180(data6.reporter, {instancePath:instancePath+"/parties/reporter",parentData:data6,parentDataProperty:"reporter",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate180.errors : vErrors.concat(validate180.errors);
errors = vErrors.length;
}
var valid7 = _errs26 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data6.recipient !== undefined){
const _errs27 = errors;
if(!(validate180(data6.recipient, {instancePath:instancePath+"/parties/recipient",parentData:data6,parentDataProperty:"recipient",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate180.errors : vErrors.concat(validate180.errors);
errors = vErrors.length;
}
var valid7 = _errs27 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data6.supplier !== undefined){
const _errs28 = errors;
if(!(validate180(data6.supplier, {instancePath:instancePath+"/parties/supplier",parentData:data6,parentDataProperty:"supplier",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate180.errors : vErrors.concat(validate180.errors);
errors = vErrors.length;
}
var valid7 = _errs28 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data6.buyer !== undefined){
const _errs29 = errors;
if(!(validate180(data6.buyer, {instancePath:instancePath+"/parties/buyer",parentData:data6,parentDataProperty:"buyer",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate180.errors : vErrors.concat(validate180.errors);
errors = vErrors.length;
}
var valid7 = _errs29 === errors;
}
else {
var valid7 = true;
}
}
}
}
}
}
}
else {
validate179.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs23 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.references !== undefined){
let data11 = data.references;
const _errs30 = errors;
if(errors === _errs30){
if(Array.isArray(data11)){
var valid8 = true;
const len0 = data11.length;
for(let i0=0; i0<len0; i0++){
const _errs32 = errors;
if(!(validate186(data11[i0], {instancePath:instancePath+"/references/" + i0,parentData:data11,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate186.errors : vErrors.concat(validate186.errors);
errors = vErrors.length;
}
var valid8 = _errs32 === errors;
if(!valid8){
break;
}
}
}
else {
validate179.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs30 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs33 = errors;
if(!(validate188(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate188.errors : vErrors.concat(validate188.errors);
errors = vErrors.length;
}
var valid0 = _errs33 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.lines !== undefined){
let data14 = data.lines;
const _errs34 = errors;
if(errors === _errs34){
if(Array.isArray(data14)){
if(data14.length < 1){
validate179.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid9 = true;
const len1 = data14.length;
for(let i1=0; i1<len1; i1++){
const _errs36 = errors;
if(!(validate190(data14[i1], {instancePath:instancePath+"/lines/" + i1,parentData:data14,parentDataProperty:i1,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate190.errors : vErrors.concat(validate190.errors);
errors = vErrors.length;
}
var valid9 = _errs36 === errors;
if(!valid9){
break;
}
}
}
}
else {
validate179.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs34 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate179.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate179.errors = vErrors;
return errors === 0;
}
validate179.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


const schema308 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/sales-report.schema.json","title":"SalesReport","description":"What was sold over a period, by point of sale and product (canonical document, version 1).","type":"object","properties":{"documentType":{"description":"What the document is.","const":"salesReport"},"schemaVersion":{"description":"The version of this schema.","const":1},"documentFunction":{"$ref":"common.schema.json#/$defs/documentFunction"},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"periodStart":{"$ref":"common.schema.json#/$defs/date"},"periodEnd":{"$ref":"common.schema.json#/$defs/date"},"currency":{"$ref":"common.schema.json#/$defs/currency"},"parties":{"description":"`reporter` sold the products and `recipient` is told. `supplier` and `buyer` say which of the two sells to the other, when the message does.","type":"object","properties":{"reporter":{"$ref":"common.schema.json#/$defs/party"},"recipient":{"$ref":"common.schema.json#/$defs/party"},"supplier":{"$ref":"common.schema.json#/$defs/party"},"buyer":{"$ref":"common.schema.json#/$defs/party"}},"required":["reporter","recipient"],"additionalProperties":false},"references":{"description":"Other documents this one is about, such as the contract.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"}},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"The sales, one line per product and point of sale, and per period when they are given by day.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}}},"required":["documentType","schemaVersion","documentNumber","issueDate","periodStart","periodEnd","parties","lines"],"if":{"properties":{"lines":{"type":"array","contains":{"type":"object","anyOf":[{"properties":{"retailPrice":{}},"required":["retailPrice"]},{"properties":{"salesAmount":{}},"required":["salesAmount"]}]}}}},"then":{"properties":{"currency":{}},"required":["currency"]},"additionalProperties":false,"$defs":{"line":{"title":"SalesLine","description":"The sales of one product at one point of sale. `periodStart` and `periodEnd` narrow the period of the report, for a report by day. `returnedQuantity` is not deducted from `soldQuantity`; a correction of sales reported before may make `soldQuantity` and `salesAmount` negative. `retailPrice` is the price of one unit to the consumer and `salesAmount` the sum of what was sold, both tax included and in the `currency` of the document.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"location":{"$ref":"common.schema.json#/$defs/party"},"product":{"$ref":"common.schema.json#/$defs/product"},"periodStart":{"$ref":"common.schema.json#/$defs/date"},"periodEnd":{"$ref":"common.schema.json#/$defs/date"},"soldQuantity":{"$ref":"common.schema.json#/$defs/quantity"},"returnedQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"retailPrice":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"salesAmount":{"$ref":"common.schema.json#/$defs/decimal"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","soldQuantity"],"additionalProperties":false}}};

function validate201(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate201.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate201.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate201.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate201.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate201.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate201.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate201.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate201.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate201.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate201.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate201.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate201.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate201.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate201.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate201.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate201.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate201.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate201.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate201.errors = vErrors;
return errors === 0;
}
validate201.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate207(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate207.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate207.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate207.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate207.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate207.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate207.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate207.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate207.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate207.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate207.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate207.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate207.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate207.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate207.errors = vErrors;
return errors === 0;
}
validate207.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate209(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate209.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate209.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate209.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate209.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate209.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate209.errors = vErrors;
return errors === 0;
}
validate209.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema325 = {"title":"SalesLine","description":"The sales of one product at one point of sale. `periodStart` and `periodEnd` narrow the period of the report, for a report by day. `returnedQuantity` is not deducted from `soldQuantity`; a correction of sales reported before may make `soldQuantity` and `salesAmount` negative. `retailPrice` is the price of one unit to the consumer and `salesAmount` the sum of what was sold, both tax included and in the `currency` of the document.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"location":{"$ref":"common.schema.json#/$defs/party"},"product":{"$ref":"common.schema.json#/$defs/product"},"periodStart":{"$ref":"common.schema.json#/$defs/date"},"periodEnd":{"$ref":"common.schema.json#/$defs/date"},"soldQuantity":{"$ref":"common.schema.json#/$defs/quantity"},"returnedQuantity":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"retailPrice":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"salesAmount":{"$ref":"common.schema.json#/$defs/decimal"},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","product","soldQuantity"],"additionalProperties":false};

function validate213(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate213.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate213.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gtin") || (key0 === "supplierItemId")) || (key0 === "buyerItemId")) || (key0 === "description"))){
validate213.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gtin !== undefined){
let data0 = data.gtin;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern8.test(data0)){
validate213.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/pattern",keyword:"pattern",params:{pattern: "^([0-9]{8}|[0-9]{12,14})$"},message:"must match pattern \""+"^([0-9]{8}|[0-9]{12,14})$"+"\""}];
return false;
}
}
else {
validate213.errors = [{instancePath:instancePath+"/gtin",schemaPath:"#/$defs/gtin/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.supplierItemId !== undefined){
let data1 = data.supplierItemId;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate213.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate213.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate213.errors = [{instancePath:instancePath+"/supplierItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.buyerItemId !== undefined){
let data2 = data.buyerItemId;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate213.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate213.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate213.errors = [{instancePath:instancePath+"/buyerItemId",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.description !== undefined){
let data3 = data.description;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data3 === "string"){
if(func2(data3) > 1000){
validate213.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate213.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate213.errors = [{instancePath:instancePath+"/description",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate213.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate213.errors = vErrors;
return errors === 0;
}
validate213.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate215(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate215.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate215.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate215.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate215.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data0)){
validate215.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate215.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate215.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate215.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate215.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate215.errors = vErrors;
return errors === 0;
}
validate215.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate217(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate217.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate217.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate217.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate217.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data0)){
validate217.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate217.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate217.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate217.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate217.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate217.errors = vErrors;
return errors === 0;
}
validate217.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate211(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate211.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((((data.lineNumber === undefined) && (missing0 = "lineNumber")) || ((data.product === undefined) && (missing0 = "product"))) || ((data.soldQuantity === undefined) && (missing0 = "soldQuantity"))){
validate211.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(func1.call(schema325.properties, key0))){
validate211.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.lineNumber !== undefined){
let data0 = data.lineNumber;
const _errs2 = errors;
const _errs3 = errors;
if(!(((typeof data0 == "number") && (!(data0 % 1) && !isNaN(data0))) && (isFinite(data0)))){
validate211.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs3){
if((typeof data0 == "number") && (isFinite(data0))){
if(data0 < 1 || isNaN(data0)){
validate211.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.location !== undefined){
const _errs5 = errors;
if(!(validate201(data.location, {instancePath:instancePath+"/location",parentData:data,parentDataProperty:"location",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate201.errors : vErrors.concat(validate201.errors);
errors = vErrors.length;
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.product !== undefined){
const _errs6 = errors;
if(!(validate213(data.product, {instancePath:instancePath+"/product",parentData:data,parentDataProperty:"product",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate213.errors : vErrors.concat(validate213.errors);
errors = vErrors.length;
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.periodStart !== undefined){
let data3 = data.periodStart;
const _errs7 = errors;
const _errs8 = errors;
if(errors === _errs8){
if(errors === _errs8){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate211.errors = [{instancePath:instancePath+"/periodStart",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate211.errors = [{instancePath:instancePath+"/periodStart",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.periodEnd !== undefined){
let data4 = data.periodEnd;
const _errs10 = errors;
const _errs11 = errors;
if(errors === _errs11){
if(errors === _errs11){
if(typeof data4 === "string"){
if(!(formats0.validate(data4))){
validate211.errors = [{instancePath:instancePath+"/periodEnd",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate211.errors = [{instancePath:instancePath+"/periodEnd",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs10 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.soldQuantity !== undefined){
const _errs13 = errors;
if(!(validate215(data.soldQuantity, {instancePath:instancePath+"/soldQuantity",parentData:data,parentDataProperty:"soldQuantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate215.errors : vErrors.concat(validate215.errors);
errors = vErrors.length;
}
var valid0 = _errs13 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.returnedQuantity !== undefined){
const _errs14 = errors;
if(!(validate217(data.returnedQuantity, {instancePath:instancePath+"/returnedQuantity",parentData:data,parentDataProperty:"returnedQuantity",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate217.errors : vErrors.concat(validate217.errors);
errors = vErrors.length;
}
var valid0 = _errs14 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.retailPrice !== undefined){
let data7 = data.retailPrice;
const _errs15 = errors;
const _errs16 = errors;
if(errors === _errs16){
if(typeof data7 === "string"){
if(func2(data7) > 32){
validate211.errors = [{instancePath:instancePath+"/retailPrice",schemaPath:"common.schema.json#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data7)){
validate211.errors = [{instancePath:instancePath+"/retailPrice",schemaPath:"common.schema.json#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate211.errors = [{instancePath:instancePath+"/retailPrice",schemaPath:"common.schema.json#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs15 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.salesAmount !== undefined){
let data8 = data.salesAmount;
const _errs18 = errors;
const _errs19 = errors;
if(errors === _errs19){
if(typeof data8 === "string"){
if(func2(data8) > 32){
validate211.errors = [{instancePath:instancePath+"/salesAmount",schemaPath:"common.schema.json#/$defs/decimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern9.test(data8)){
validate211.errors = [{instancePath:instancePath+"/salesAmount",schemaPath:"common.schema.json#/$defs/decimal/pattern",keyword:"pattern",params:{pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate211.errors = [{instancePath:instancePath+"/salesAmount",schemaPath:"common.schema.json#/$defs/decimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs18 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs21 = errors;
if(!(validate209(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate209.errors : vErrors.concat(validate209.errors);
errors = vErrors.length;
}
var valid0 = _errs21 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate211.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate211.errors = vErrors;
return errors === 0;
}
validate211.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate200(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/sales-report.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate200.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
const _errs1 = errors;
let valid0 = true;
const _errs2 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.lines !== undefined){
let data0 = data.lines;
const _errs3 = errors;
if(errors === _errs3){
if(Array.isArray(data0)){
const _errs5 = errors;
const len0 = data0.length;
for(let i0=0; i0<len0; i0++){
let data1 = data0[i0];
const _errs6 = errors;
if(!(data1 && typeof data1 == "object" && !Array.isArray(data1))){
const err0 = {};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
const _errs8 = errors;
let valid3 = false;
const _errs9 = errors;
if(data1 && typeof data1 == "object" && !Array.isArray(data1)){
let missing0;
if((data1.retailPrice === undefined) && (missing0 = "retailPrice")){
const err1 = {};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
}
var _valid1 = _errs9 === errors;
valid3 = valid3 || _valid1;
if(_valid1){
var props0 = {};
props0.retailPrice = true;
}
const _errs10 = errors;
if(data1 && typeof data1 == "object" && !Array.isArray(data1)){
let missing1;
if((data1.salesAmount === undefined) && (missing1 = "salesAmount")){
const err2 = {};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
var _valid1 = _errs10 === errors;
valid3 = valid3 || _valid1;
if(_valid1){
if(props0 !== true){
props0 = props0 || {};
props0.salesAmount = true;
}
}
if(!valid3){
const err3 = {};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
else {
errors = _errs8;
if(vErrors !== null){
if(_errs8){
vErrors.length = _errs8;
}
else {
vErrors = null;
}
}
}
var valid2 = _errs6 === errors;
if(valid2){
break;
}
}
if(!valid2){
const err4 = {};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
}
else {
errors = _errs5;
if(vErrors !== null){
if(_errs5){
vErrors.length = _errs5;
}
else {
vErrors = null;
}
}
}
}
else {
const err5 = {};
if(vErrors === null){
vErrors = [err5];
}
else {
vErrors.push(err5);
}
errors++;
}
}
}
}
var _valid0 = _errs2 === errors;
errors = _errs1;
if(vErrors !== null){
if(_errs1){
vErrors.length = _errs1;
}
else {
vErrors = null;
}
}
if(_valid0){
const _errs11 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
let missing2;
if((data.currency === undefined) && (missing2 = "currency")){
validate200.errors = [{instancePath,schemaPath:"#/then/required",keyword:"required",params:{missingProperty: missing2},message:"must have required property '"+missing2+"'"}];
return false;
}
}
var _valid0 = _errs11 === errors;
valid0 = _valid0;
if(valid0){
var props1 = {};
props1.currency = true;
props1.lines = true;
}
}
if(!valid0){
const err6 = {instancePath,schemaPath:"#/if",keyword:"if",params:{failingKeyword: "then"},message:"must match \"then\" schema"};
if(vErrors === null){
vErrors = [err6];
}
else {
vErrors.push(err6);
}
errors++;
validate200.errors = vErrors;
return false;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing3;
if(((((((((data.documentType === undefined) && (missing3 = "documentType")) || ((data.schemaVersion === undefined) && (missing3 = "schemaVersion"))) || ((data.documentNumber === undefined) && (missing3 = "documentNumber"))) || ((data.issueDate === undefined) && (missing3 = "issueDate"))) || ((data.periodStart === undefined) && (missing3 = "periodStart"))) || ((data.periodEnd === undefined) && (missing3 = "periodEnd"))) || ((data.parties === undefined) && (missing3 = "parties"))) || ((data.lines === undefined) && (missing3 = "lines"))){
validate200.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing3},message:"must have required property '"+missing3+"'"}];
return false;
}
else {
const _errs12 = errors;
for(const key0 in data){
if(!(func1.call(schema308.properties, key0))){
validate200.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs12 === errors){
if(data.documentType !== undefined){
const _errs13 = errors;
if("salesReport" !== data.documentType){
validate200.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "salesReport"},message:"must be equal to constant"}];
return false;
}
var valid4 = _errs13 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.schemaVersion !== undefined){
const _errs14 = errors;
if(1 !== data.schemaVersion){
validate200.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.documentFunction !== undefined){
let data4 = data.documentFunction;
const _errs15 = errors;
if(!(((data4 === "original") || (data4 === "replacement")) || (data4 === "cancellation"))){
validate200.errors = [{instancePath:instancePath+"/documentFunction",schemaPath:"common.schema.json#/$defs/documentFunction/enum",keyword:"enum",params:{allowedValues: schema33.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid4 = _errs15 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.documentNumber !== undefined){
let data5 = data.documentNumber;
const _errs17 = errors;
const _errs18 = errors;
if(errors === _errs18){
if(typeof data5 === "string"){
if(func2(data5) > 70){
validate200.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data5) < 1){
validate200.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate200.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs17 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.issueDate !== undefined){
let data6 = data.issueDate;
const _errs20 = errors;
const _errs22 = errors;
let valid8 = false;
const _errs23 = errors;
if(errors === _errs23){
if(errors === _errs23){
if(typeof data6 === "string"){
if(!(formats0.validate(data6))){
const err7 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err7];
}
else {
vErrors.push(err7);
}
errors++;
}
}
else {
const err8 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err8];
}
else {
vErrors.push(err8);
}
errors++;
}
}
}
var _valid2 = _errs23 === errors;
valid8 = valid8 || _valid2;
const _errs25 = errors;
if(errors === _errs25){
if(errors === _errs25){
if(typeof data6 === "string"){
if(!(formats2.validate(data6))){
const err9 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err9];
}
else {
vErrors.push(err9);
}
errors++;
}
}
else {
const err10 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err10];
}
else {
vErrors.push(err10);
}
errors++;
}
}
}
var _valid2 = _errs25 === errors;
valid8 = valid8 || _valid2;
if(!valid8){
const err11 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err11];
}
else {
vErrors.push(err11);
}
errors++;
validate200.errors = vErrors;
return false;
}
else {
errors = _errs22;
if(vErrors !== null){
if(_errs22){
vErrors.length = _errs22;
}
else {
vErrors = null;
}
}
}
var valid4 = _errs20 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.periodStart !== undefined){
let data7 = data.periodStart;
const _errs27 = errors;
const _errs28 = errors;
if(errors === _errs28){
if(errors === _errs28){
if(typeof data7 === "string"){
if(!(formats0.validate(data7))){
validate200.errors = [{instancePath:instancePath+"/periodStart",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate200.errors = [{instancePath:instancePath+"/periodStart",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid4 = _errs27 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.periodEnd !== undefined){
let data8 = data.periodEnd;
const _errs30 = errors;
const _errs31 = errors;
if(errors === _errs31){
if(errors === _errs31){
if(typeof data8 === "string"){
if(!(formats0.validate(data8))){
validate200.errors = [{instancePath:instancePath+"/periodEnd",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate200.errors = [{instancePath:instancePath+"/periodEnd",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid4 = _errs30 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.currency !== undefined){
let data9 = data.currency;
const _errs33 = errors;
const _errs34 = errors;
if(errors === _errs34){
if(typeof data9 === "string"){
if(!pattern4.test(data9)){
validate200.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{3}$"},message:"must match pattern \""+"^[A-Z]{3}$"+"\""}];
return false;
}
}
else {
validate200.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs33 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.parties !== undefined){
let data10 = data.parties;
const _errs36 = errors;
if(errors === _errs36){
if(data10 && typeof data10 == "object" && !Array.isArray(data10)){
let missing4;
if(((data10.reporter === undefined) && (missing4 = "reporter")) || ((data10.recipient === undefined) && (missing4 = "recipient"))){
validate200.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing4},message:"must have required property '"+missing4+"'"}];
return false;
}
else {
const _errs38 = errors;
for(const key1 in data10){
if(!((((key1 === "reporter") || (key1 === "recipient")) || (key1 === "supplier")) || (key1 === "buyer"))){
validate200.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs38 === errors){
if(data10.reporter !== undefined){
const _errs39 = errors;
if(!(validate201(data10.reporter, {instancePath:instancePath+"/parties/reporter",parentData:data10,parentDataProperty:"reporter",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate201.errors : vErrors.concat(validate201.errors);
errors = vErrors.length;
}
var valid12 = _errs39 === errors;
}
else {
var valid12 = true;
}
if(valid12){
if(data10.recipient !== undefined){
const _errs40 = errors;
if(!(validate201(data10.recipient, {instancePath:instancePath+"/parties/recipient",parentData:data10,parentDataProperty:"recipient",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate201.errors : vErrors.concat(validate201.errors);
errors = vErrors.length;
}
var valid12 = _errs40 === errors;
}
else {
var valid12 = true;
}
if(valid12){
if(data10.supplier !== undefined){
const _errs41 = errors;
if(!(validate201(data10.supplier, {instancePath:instancePath+"/parties/supplier",parentData:data10,parentDataProperty:"supplier",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate201.errors : vErrors.concat(validate201.errors);
errors = vErrors.length;
}
var valid12 = _errs41 === errors;
}
else {
var valid12 = true;
}
if(valid12){
if(data10.buyer !== undefined){
const _errs42 = errors;
if(!(validate201(data10.buyer, {instancePath:instancePath+"/parties/buyer",parentData:data10,parentDataProperty:"buyer",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate201.errors : vErrors.concat(validate201.errors);
errors = vErrors.length;
}
var valid12 = _errs42 === errors;
}
else {
var valid12 = true;
}
}
}
}
}
}
}
else {
validate200.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid4 = _errs36 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.references !== undefined){
let data15 = data.references;
const _errs43 = errors;
if(errors === _errs43){
if(Array.isArray(data15)){
var valid13 = true;
const len1 = data15.length;
for(let i1=0; i1<len1; i1++){
const _errs45 = errors;
if(!(validate207(data15[i1], {instancePath:instancePath+"/references/" + i1,parentData:data15,parentDataProperty:i1,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate207.errors : vErrors.concat(validate207.errors);
errors = vErrors.length;
}
var valid13 = _errs45 === errors;
if(!valid13){
break;
}
}
}
else {
validate200.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid4 = _errs43 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.notes !== undefined){
const _errs46 = errors;
if(!(validate209(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate209.errors : vErrors.concat(validate209.errors);
errors = vErrors.length;
}
var valid4 = _errs46 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.lines !== undefined){
let data18 = data.lines;
const _errs47 = errors;
if(errors === _errs47){
if(Array.isArray(data18)){
if(data18.length < 1){
validate200.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid14 = true;
const len2 = data18.length;
for(let i2=0; i2<len2; i2++){
const _errs49 = errors;
if(!(validate211(data18[i2], {instancePath:instancePath+"/lines/" + i2,parentData:data18,parentDataProperty:i2,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate211.errors : vErrors.concat(validate211.errors);
errors = vErrors.length;
}
var valid14 = _errs49 === errors;
if(!valid14){
break;
}
}
}
}
else {
validate200.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid4 = _errs47 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate200.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate200.errors = vErrors;
return errors === 0;
}
validate200.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


const schema342 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/remittance-advice.schema.json","title":"RemittanceAdvice","description":"What a payment settles: the invoices and credit notes it is for, the amount paid for each and what was deducted from it (canonical document, version 1). It announces a payment and does not make one.","type":"object","properties":{"documentType":{"description":"What the document is.","const":"remittanceAdvice"},"schemaVersion":{"description":"The version of this schema.","const":1},"documentFunction":{"$ref":"common.schema.json#/$defs/documentFunction"},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"currency":{"$ref":"common.schema.json#/$defs/currency"},"parties":{"description":"Who pays (`payer`) and who is paid (`payee`).","type":"object","properties":{"payer":{"$ref":"common.schema.json#/$defs/party"},"payee":{"$ref":"common.schema.json#/$defs/party"}},"required":["payer","payee"],"additionalProperties":false},"payment":{"title":"RemittedPayment","description":"The payment itself. `amount` is its total: what is paid for the invoices and the debit notes, less the credit notes. `reference` is what the bank statement shows.","type":"object","properties":{"date":{"$ref":"common.schema.json#/$defs/date"},"amount":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"method":{"description":"How the payment is made.","enum":["creditTransfer","directDebit","cheque","card","other"]},"reference":{"$ref":"common.schema.json#/$defs/identifier"},"payeeIban":{"description":"The IBAN of the account that is paid.","type":"string","pattern":"^[A-Z]{2}[0-9]{2}[A-Z0-9]{1,30}$"}},"required":["date","amount"],"additionalProperties":false},"references":{"description":"Other documents this one is about, such as the contract.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"}},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"The documents the payment settles, one line each.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}}},"required":["documentType","schemaVersion","documentNumber","issueDate","currency","parties","payment","lines"],"additionalProperties":false,"$defs":{"line":{"title":"RemittanceLine","description":"A document that the payment settles. Amounts are positive, also those of a credit note: `document.kind` says that they are taken off the payment. `paidAmount` is `dueAmount` less the deductions, or a part of it.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"document":{"description":"The document that is settled.","title":"SettledDocument","type":"object","properties":{"kind":{"description":"What the document is, which says which way its amounts go.","enum":["invoice","debitNote","creditNote"]},"number":{"$ref":"common.schema.json#/$defs/identifier"},"date":{"$ref":"common.schema.json#/$defs/date"}},"required":["kind","number"],"additionalProperties":false},"dueAmount":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"paidAmount":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"deductions":{"description":"What was kept back from the amount due, one entry per reason.","type":"array","items":{"$ref":"#/$defs/deduction"}},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","document","paidAmount"],"additionalProperties":false},"deduction":{"title":"Deduction","description":"An amount the payer keeps back from a document, and why. `note` says what an `other` reason is.","type":"object","properties":{"reason":{"description":"Why the amount was kept back.","enum":["discount","shortDelivery","damagedGoods","returnedGoods","priceDifference","invoiceError","lateDelivery","bankCharges","offset","other"]},"amount":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"note":{"$ref":"common.schema.json#/$defs/text"}},"required":["reason","amount"],"additionalProperties":false}}};

function validate222(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate222.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate222.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate222.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate222.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate222.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate222.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate222.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate222.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate222.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate222.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate222.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate222.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate222.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate222.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate222.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate222.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate222.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate222.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate222.errors = vErrors;
return errors === 0;
}
validate222.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate226(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate226.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate226.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate226.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate226.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate226.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate226.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate226.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate226.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate226.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate226.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate226.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate226.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate226.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate226.errors = vErrors;
return errors === 0;
}
validate226.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate228(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate228.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate228.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate228.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate228.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate228.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate228.errors = vErrors;
return errors === 0;
}
validate228.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema360 = {"title":"RemittanceLine","description":"A document that the payment settles. Amounts are positive, also those of a credit note: `document.kind` says that they are taken off the payment. `paidAmount` is `dueAmount` less the deductions, or a part of it.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"document":{"description":"The document that is settled.","title":"SettledDocument","type":"object","properties":{"kind":{"description":"What the document is, which says which way its amounts go.","enum":["invoice","debitNote","creditNote"]},"number":{"$ref":"common.schema.json#/$defs/identifier"},"date":{"$ref":"common.schema.json#/$defs/date"}},"required":["kind","number"],"additionalProperties":false},"dueAmount":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"paidAmount":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"deductions":{"description":"What was kept back from the amount due, one entry per reason.","type":"array","items":{"$ref":"#/$defs/deduction"}},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","document","paidAmount"],"additionalProperties":false};
const schema366 = {"title":"Deduction","description":"An amount the payer keeps back from a document, and why. `note` says what an `other` reason is.","type":"object","properties":{"reason":{"description":"Why the amount was kept back.","enum":["discount","shortDelivery","damagedGoods","returnedGoods","priceDifference","invoiceError","lateDelivery","bankCharges","offset","other"]},"amount":{"$ref":"common.schema.json#/$defs/unsignedDecimal"},"note":{"$ref":"common.schema.json#/$defs/text"}},"required":["reason","amount"],"additionalProperties":false};

function validate231(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate231.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.reason === undefined) && (missing0 = "reason")) || ((data.amount === undefined) && (missing0 = "amount"))){
validate231.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(((key0 === "reason") || (key0 === "amount")) || (key0 === "note"))){
validate231.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.reason !== undefined){
let data0 = data.reason;
const _errs2 = errors;
if(!((((((((((data0 === "discount") || (data0 === "shortDelivery")) || (data0 === "damagedGoods")) || (data0 === "returnedGoods")) || (data0 === "priceDifference")) || (data0 === "invoiceError")) || (data0 === "lateDelivery")) || (data0 === "bankCharges")) || (data0 === "offset")) || (data0 === "other"))){
validate231.errors = [{instancePath:instancePath+"/reason",schemaPath:"#/properties/reason/enum",keyword:"enum",params:{allowedValues: schema366.properties.reason.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.amount !== undefined){
let data1 = data.amount;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 32){
validate231.errors = [{instancePath:instancePath+"/amount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data1)){
validate231.errors = [{instancePath:instancePath+"/amount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate231.errors = [{instancePath:instancePath+"/amount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.note !== undefined){
let data2 = data.note;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate231.errors = [{instancePath:instancePath+"/note",schemaPath:"common.schema.json#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate231.errors = [{instancePath:instancePath+"/note",schemaPath:"common.schema.json#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate231.errors = [{instancePath:instancePath+"/note",schemaPath:"common.schema.json#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
else {
validate231.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate231.errors = vErrors;
return errors === 0;
}
validate231.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate230(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate230.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((((data.lineNumber === undefined) && (missing0 = "lineNumber")) || ((data.document === undefined) && (missing0 = "document"))) || ((data.paidAmount === undefined) && (missing0 = "paidAmount"))){
validate230.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((((key0 === "lineNumber") || (key0 === "document")) || (key0 === "dueAmount")) || (key0 === "paidAmount")) || (key0 === "deductions")) || (key0 === "notes"))){
validate230.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.lineNumber !== undefined){
let data0 = data.lineNumber;
const _errs2 = errors;
const _errs3 = errors;
if(!(((typeof data0 == "number") && (!(data0 % 1) && !isNaN(data0))) && (isFinite(data0)))){
validate230.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs3){
if((typeof data0 == "number") && (isFinite(data0))){
if(data0 < 1 || isNaN(data0)){
validate230.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.document !== undefined){
let data1 = data.document;
const _errs5 = errors;
if(errors === _errs5){
if(data1 && typeof data1 == "object" && !Array.isArray(data1)){
let missing1;
if(((data1.kind === undefined) && (missing1 = "kind")) || ((data1.number === undefined) && (missing1 = "number"))){
validate230.errors = [{instancePath:instancePath+"/document",schemaPath:"#/properties/document/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
else {
const _errs7 = errors;
for(const key1 in data1){
if(!(((key1 === "kind") || (key1 === "number")) || (key1 === "date"))){
validate230.errors = [{instancePath:instancePath+"/document",schemaPath:"#/properties/document/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs7 === errors){
if(data1.kind !== undefined){
let data2 = data1.kind;
const _errs8 = errors;
if(!(((data2 === "invoice") || (data2 === "debitNote")) || (data2 === "creditNote"))){
validate230.errors = [{instancePath:instancePath+"/document/kind",schemaPath:"#/properties/document/properties/kind/enum",keyword:"enum",params:{allowedValues: schema360.properties.document.properties.kind.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid2 = _errs8 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data1.number !== undefined){
let data3 = data1.number;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(typeof data3 === "string"){
if(func2(data3) > 70){
validate230.errors = [{instancePath:instancePath+"/document/number",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate230.errors = [{instancePath:instancePath+"/document/number",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate230.errors = [{instancePath:instancePath+"/document/number",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid2 = _errs9 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data1.date !== undefined){
let data4 = data1.date;
const _errs12 = errors;
const _errs13 = errors;
if(errors === _errs13){
if(errors === _errs13){
if(typeof data4 === "string"){
if(!(formats0.validate(data4))){
validate230.errors = [{instancePath:instancePath+"/document/date",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate230.errors = [{instancePath:instancePath+"/document/date",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid2 = _errs12 === errors;
}
else {
var valid2 = true;
}
}
}
}
}
}
else {
validate230.errors = [{instancePath:instancePath+"/document",schemaPath:"#/properties/document/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.dueAmount !== undefined){
let data5 = data.dueAmount;
const _errs15 = errors;
const _errs16 = errors;
if(errors === _errs16){
if(typeof data5 === "string"){
if(func2(data5) > 32){
validate230.errors = [{instancePath:instancePath+"/dueAmount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data5)){
validate230.errors = [{instancePath:instancePath+"/dueAmount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate230.errors = [{instancePath:instancePath+"/dueAmount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs15 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.paidAmount !== undefined){
let data6 = data.paidAmount;
const _errs18 = errors;
const _errs19 = errors;
if(errors === _errs19){
if(typeof data6 === "string"){
if(func2(data6) > 32){
validate230.errors = [{instancePath:instancePath+"/paidAmount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data6)){
validate230.errors = [{instancePath:instancePath+"/paidAmount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate230.errors = [{instancePath:instancePath+"/paidAmount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs18 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.deductions !== undefined){
let data7 = data.deductions;
const _errs21 = errors;
if(errors === _errs21){
if(Array.isArray(data7)){
var valid7 = true;
const len0 = data7.length;
for(let i0=0; i0<len0; i0++){
const _errs23 = errors;
if(!(validate231(data7[i0], {instancePath:instancePath+"/deductions/" + i0,parentData:data7,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate231.errors : vErrors.concat(validate231.errors);
errors = vErrors.length;
}
var valid7 = _errs23 === errors;
if(!valid7){
break;
}
}
}
else {
validate230.errors = [{instancePath:instancePath+"/deductions",schemaPath:"#/properties/deductions/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs21 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs24 = errors;
if(!(validate228(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate228.errors : vErrors.concat(validate228.errors);
errors = vErrors.length;
}
var valid0 = _errs24 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
else {
validate230.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate230.errors = vErrors;
return errors === 0;
}
validate230.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate221(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/remittance-advice.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate221.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((((((((data.documentType === undefined) && (missing0 = "documentType")) || ((data.schemaVersion === undefined) && (missing0 = "schemaVersion"))) || ((data.documentNumber === undefined) && (missing0 = "documentNumber"))) || ((data.issueDate === undefined) && (missing0 = "issueDate"))) || ((data.currency === undefined) && (missing0 = "currency"))) || ((data.parties === undefined) && (missing0 = "parties"))) || ((data.payment === undefined) && (missing0 = "payment"))) || ((data.lines === undefined) && (missing0 = "lines"))){
validate221.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(func1.call(schema342.properties, key0))){
validate221.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.documentType !== undefined){
const _errs2 = errors;
if("remittanceAdvice" !== data.documentType){
validate221.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "remittanceAdvice"},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.schemaVersion !== undefined){
const _errs3 = errors;
if(1 !== data.schemaVersion){
validate221.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentFunction !== undefined){
let data2 = data.documentFunction;
const _errs4 = errors;
if(!(((data2 === "original") || (data2 === "replacement")) || (data2 === "cancellation"))){
validate221.errors = [{instancePath:instancePath+"/documentFunction",schemaPath:"common.schema.json#/$defs/documentFunction/enum",keyword:"enum",params:{allowedValues: schema33.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs4 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.documentNumber !== undefined){
let data3 = data.documentNumber;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data3 === "string"){
if(func2(data3) > 70){
validate221.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate221.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate221.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.issueDate !== undefined){
let data4 = data.issueDate;
const _errs9 = errors;
const _errs11 = errors;
let valid4 = false;
const _errs12 = errors;
if(errors === _errs12){
if(errors === _errs12){
if(typeof data4 === "string"){
if(!(formats0.validate(data4))){
const err0 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
}
else {
const err1 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
}
}
var _valid0 = _errs12 === errors;
valid4 = valid4 || _valid0;
const _errs14 = errors;
if(errors === _errs14){
if(errors === _errs14){
if(typeof data4 === "string"){
if(!(formats2.validate(data4))){
const err2 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
else {
const err3 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
}
var _valid0 = _errs14 === errors;
valid4 = valid4 || _valid0;
if(!valid4){
const err4 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
validate221.errors = vErrors;
return false;
}
else {
errors = _errs11;
if(vErrors !== null){
if(_errs11){
vErrors.length = _errs11;
}
else {
vErrors = null;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.currency !== undefined){
let data5 = data.currency;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data5 === "string"){
if(!pattern4.test(data5)){
validate221.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{3}$"},message:"must match pattern \""+"^[A-Z]{3}$"+"\""}];
return false;
}
}
else {
validate221.errors = [{instancePath:instancePath+"/currency",schemaPath:"common.schema.json#/$defs/currency/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs16 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.parties !== undefined){
let data6 = data.parties;
const _errs19 = errors;
if(errors === _errs19){
if(data6 && typeof data6 == "object" && !Array.isArray(data6)){
let missing1;
if(((data6.payer === undefined) && (missing1 = "payer")) || ((data6.payee === undefined) && (missing1 = "payee"))){
validate221.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
else {
const _errs21 = errors;
for(const key1 in data6){
if(!((key1 === "payer") || (key1 === "payee"))){
validate221.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs21 === errors){
if(data6.payer !== undefined){
const _errs22 = errors;
if(!(validate222(data6.payer, {instancePath:instancePath+"/parties/payer",parentData:data6,parentDataProperty:"payer",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate222.errors : vErrors.concat(validate222.errors);
errors = vErrors.length;
}
var valid6 = _errs22 === errors;
}
else {
var valid6 = true;
}
if(valid6){
if(data6.payee !== undefined){
const _errs23 = errors;
if(!(validate222(data6.payee, {instancePath:instancePath+"/parties/payee",parentData:data6,parentDataProperty:"payee",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate222.errors : vErrors.concat(validate222.errors);
errors = vErrors.length;
}
var valid6 = _errs23 === errors;
}
else {
var valid6 = true;
}
}
}
}
}
else {
validate221.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs19 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.payment !== undefined){
let data9 = data.payment;
const _errs24 = errors;
if(errors === _errs24){
if(data9 && typeof data9 == "object" && !Array.isArray(data9)){
let missing2;
if(((data9.date === undefined) && (missing2 = "date")) || ((data9.amount === undefined) && (missing2 = "amount"))){
validate221.errors = [{instancePath:instancePath+"/payment",schemaPath:"#/properties/payment/required",keyword:"required",params:{missingProperty: missing2},message:"must have required property '"+missing2+"'"}];
return false;
}
else {
const _errs26 = errors;
for(const key2 in data9){
if(!(((((key2 === "date") || (key2 === "amount")) || (key2 === "method")) || (key2 === "reference")) || (key2 === "payeeIban"))){
validate221.errors = [{instancePath:instancePath+"/payment",schemaPath:"#/properties/payment/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key2},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs26 === errors){
if(data9.date !== undefined){
let data10 = data9.date;
const _errs27 = errors;
const _errs28 = errors;
if(errors === _errs28){
if(errors === _errs28){
if(typeof data10 === "string"){
if(!(formats0.validate(data10))){
validate221.errors = [{instancePath:instancePath+"/payment/date",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate221.errors = [{instancePath:instancePath+"/payment/date",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid7 = _errs27 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data9.amount !== undefined){
let data11 = data9.amount;
const _errs30 = errors;
const _errs31 = errors;
if(errors === _errs31){
if(typeof data11 === "string"){
if(func2(data11) > 32){
validate221.errors = [{instancePath:instancePath+"/payment/amount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data11)){
validate221.errors = [{instancePath:instancePath+"/payment/amount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate221.errors = [{instancePath:instancePath+"/payment/amount",schemaPath:"common.schema.json#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid7 = _errs30 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data9.method !== undefined){
let data12 = data9.method;
const _errs33 = errors;
if(!(((((data12 === "creditTransfer") || (data12 === "directDebit")) || (data12 === "cheque")) || (data12 === "card")) || (data12 === "other"))){
validate221.errors = [{instancePath:instancePath+"/payment/method",schemaPath:"#/properties/payment/properties/method/enum",keyword:"enum",params:{allowedValues: schema342.properties.payment.properties.method.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid7 = _errs33 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data9.reference !== undefined){
let data13 = data9.reference;
const _errs34 = errors;
const _errs35 = errors;
if(errors === _errs35){
if(typeof data13 === "string"){
if(func2(data13) > 70){
validate221.errors = [{instancePath:instancePath+"/payment/reference",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data13) < 1){
validate221.errors = [{instancePath:instancePath+"/payment/reference",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate221.errors = [{instancePath:instancePath+"/payment/reference",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid7 = _errs34 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data9.payeeIban !== undefined){
let data14 = data9.payeeIban;
const _errs37 = errors;
if(errors === _errs37){
if(typeof data14 === "string"){
if(!pattern34.test(data14)){
validate221.errors = [{instancePath:instancePath+"/payment/payeeIban",schemaPath:"#/properties/payment/properties/payeeIban/pattern",keyword:"pattern",params:{pattern: "^[A-Z]{2}[0-9]{2}[A-Z0-9]{1,30}$"},message:"must match pattern \""+"^[A-Z]{2}[0-9]{2}[A-Z0-9]{1,30}$"+"\""}];
return false;
}
}
else {
validate221.errors = [{instancePath:instancePath+"/payment/payeeIban",schemaPath:"#/properties/payment/properties/payeeIban/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid7 = _errs37 === errors;
}
else {
var valid7 = true;
}
}
}
}
}
}
}
}
else {
validate221.errors = [{instancePath:instancePath+"/payment",schemaPath:"#/properties/payment/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid0 = _errs24 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.references !== undefined){
let data15 = data.references;
const _errs39 = errors;
if(errors === _errs39){
if(Array.isArray(data15)){
var valid11 = true;
const len0 = data15.length;
for(let i0=0; i0<len0; i0++){
const _errs41 = errors;
if(!(validate226(data15[i0], {instancePath:instancePath+"/references/" + i0,parentData:data15,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate226.errors : vErrors.concat(validate226.errors);
errors = vErrors.length;
}
var valid11 = _errs41 === errors;
if(!valid11){
break;
}
}
}
else {
validate221.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs39 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs42 = errors;
if(!(validate228(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate228.errors : vErrors.concat(validate228.errors);
errors = vErrors.length;
}
var valid0 = _errs42 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.lines !== undefined){
let data18 = data.lines;
const _errs43 = errors;
if(errors === _errs43){
if(Array.isArray(data18)){
if(data18.length < 1){
validate221.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid12 = true;
const len1 = data18.length;
for(let i1=0; i1<len1; i1++){
const _errs45 = errors;
if(!(validate230(data18[i1], {instancePath:instancePath+"/lines/" + i1,parentData:data18,parentDataProperty:i1,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate230.errors : vErrors.concat(validate230.errors);
errors = vErrors.length;
}
var valid12 = _errs45 === errors;
if(!valid12){
break;
}
}
}
}
else {
validate221.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs43 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate221.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate221.errors = vErrors;
return errors === 0;
}
validate221.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


const schema369 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/party-information.schema.json","title":"PartyInformation","description":"The companies and locations one side of a trade tells the other about: where to deliver, whom to invoice, whom to call (canonical document, version 1). `listKind` says whether it replaces what the recipient knew of the sender (`full`) or only says what changes (`changes`).","type":"object","properties":{"documentType":{"description":"What the document is.","const":"partyInformation"},"schemaVersion":{"description":"The version of this schema.","const":1},"listKind":{"description":"`full` replaces every location the recipient knew of the sender, `changes` says what changes and nothing else.","enum":["full","changes"]},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"parties":{"description":"`sender` and `recipient` of the information, which is about the parties of the lines.","type":"object","properties":{"sender":{"$ref":"common.schema.json#/$defs/party"},"recipient":{"$ref":"common.schema.json#/$defs/party"}},"required":["sender","recipient"],"additionalProperties":false},"references":{"description":"Other documents this one is about, such as the contract.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"}},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"The companies and locations, one line per role.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}}},"required":["documentType","schemaVersion","listKind","documentNumber","issueDate","parties","lines"],"if":{"properties":{"listKind":{"const":"changes"}}},"then":{"properties":{"lines":{"type":"array","items":{"type":"object","properties":{"action":{}},"required":["action"]}}}},"else":{"properties":{"lines":{"type":"array","items":{"type":"object","properties":{"action":false}}}}},"additionalProperties":false,"$defs":{"line":{"title":"PartyLine","description":"A company or a location in one role; the same one in two roles is two lines. `action` says what happens to it in a list of changes, which always gives it. `parentGln` is the GLN of the company a location belongs to.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"action":{"description":"What happens to the company or the location, in a list of changes only.","enum":["added","changed","removed","unchanged"]},"role":{"description":"What the company or the location is to the trade. The `notes` of the line say what an `other` role is.","enum":["buyer","supplier","shipTo","shipFrom","invoicee","payer","payee","headOffice","warehouse","pointOfSale","other"]},"party":{"$ref":"common.schema.json#/$defs/party"},"parentGln":{"$ref":"common.schema.json#/$defs/gln"},"validFrom":{"$ref":"common.schema.json#/$defs/date"},"validTo":{"$ref":"common.schema.json#/$defs/date"},"contacts":{"description":"Whom to reach there, one entry per purpose.","type":"array","items":{"$ref":"#/$defs/contact"}},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","role","party"],"additionalProperties":false},"contact":{"title":"Contact","description":"Whom to reach about what: a service rather than a person wherever one exists, since the name of a person is personal data.","type":"object","properties":{"purpose":{"description":"What the contact is for.","enum":["orders","deliveries","invoices","payments","edi","other"]},"name":{"$ref":"common.schema.json#/$defs/text"},"phone":{"$ref":"common.schema.json#/$defs/identifier"},"email":{"$ref":"common.schema.json#/$defs/identifier"}},"minProperties":1,"additionalProperties":false}}};

function validate236(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate236.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate236.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate236.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate236.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate236.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate236.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate236.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate236.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate236.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate236.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate236.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate236.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate236.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate236.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate236.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate236.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate236.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate236.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate236.errors = vErrors;
return errors === 0;
}
validate236.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate240(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate240.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate240.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate240.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate240.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate240.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate240.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate240.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate240.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate240.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate240.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate240.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate240.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate240.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate240.errors = vErrors;
return errors === 0;
}
validate240.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate242(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate242.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate242.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate242.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate242.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate242.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate242.errors = vErrors;
return errors === 0;
}
validate242.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema382 = {"title":"PartyLine","description":"A company or a location in one role; the same one in two roles is two lines. `action` says what happens to it in a list of changes, which always gives it. `parentGln` is the GLN of the company a location belongs to.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"action":{"description":"What happens to the company or the location, in a list of changes only.","enum":["added","changed","removed","unchanged"]},"role":{"description":"What the company or the location is to the trade. The `notes` of the line say what an `other` role is.","enum":["buyer","supplier","shipTo","shipFrom","invoicee","payer","payee","headOffice","warehouse","pointOfSale","other"]},"party":{"$ref":"common.schema.json#/$defs/party"},"parentGln":{"$ref":"common.schema.json#/$defs/gln"},"validFrom":{"$ref":"common.schema.json#/$defs/date"},"validTo":{"$ref":"common.schema.json#/$defs/date"},"contacts":{"description":"Whom to reach there, one entry per purpose.","type":"array","items":{"$ref":"#/$defs/contact"}},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","role","party"],"additionalProperties":false};
const schema387 = {"title":"Contact","description":"Whom to reach about what: a service rather than a person wherever one exists, since the name of a person is personal data.","type":"object","properties":{"purpose":{"description":"What the contact is for.","enum":["orders","deliveries","invoices","payments","edi","other"]},"name":{"$ref":"common.schema.json#/$defs/text"},"phone":{"$ref":"common.schema.json#/$defs/identifier"},"email":{"$ref":"common.schema.json#/$defs/identifier"}},"minProperties":1,"additionalProperties":false};

function validate246(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate246.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate246.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "purpose") || (key0 === "name")) || (key0 === "phone")) || (key0 === "email"))){
validate246.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.purpose !== undefined){
let data0 = data.purpose;
const _errs2 = errors;
if(!((((((data0 === "orders") || (data0 === "deliveries")) || (data0 === "invoices")) || (data0 === "payments")) || (data0 === "edi")) || (data0 === "other"))){
validate246.errors = [{instancePath:instancePath+"/purpose",schemaPath:"#/properties/purpose/enum",keyword:"enum",params:{allowedValues: schema387.properties.purpose.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate246.errors = [{instancePath:instancePath+"/name",schemaPath:"common.schema.json#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate246.errors = [{instancePath:instancePath+"/name",schemaPath:"common.schema.json#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate246.errors = [{instancePath:instancePath+"/name",schemaPath:"common.schema.json#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.phone !== undefined){
let data2 = data.phone;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 70){
validate246.errors = [{instancePath:instancePath+"/phone",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate246.errors = [{instancePath:instancePath+"/phone",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate246.errors = [{instancePath:instancePath+"/phone",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.email !== undefined){
let data3 = data.email;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(typeof data3 === "string"){
if(func2(data3) > 70){
validate246.errors = [{instancePath:instancePath+"/email",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate246.errors = [{instancePath:instancePath+"/email",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate246.errors = [{instancePath:instancePath+"/email",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate246.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate246.errors = vErrors;
return errors === 0;
}
validate246.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate244(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate244.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((((data.lineNumber === undefined) && (missing0 = "lineNumber")) || ((data.role === undefined) && (missing0 = "role"))) || ((data.party === undefined) && (missing0 = "party"))){
validate244.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!(func1.call(schema382.properties, key0))){
validate244.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.lineNumber !== undefined){
let data0 = data.lineNumber;
const _errs2 = errors;
const _errs3 = errors;
if(!(((typeof data0 == "number") && (!(data0 % 1) && !isNaN(data0))) && (isFinite(data0)))){
validate244.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs3){
if((typeof data0 == "number") && (isFinite(data0))){
if(data0 < 1 || isNaN(data0)){
validate244.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.action !== undefined){
let data1 = data.action;
const _errs5 = errors;
if(!((((data1 === "added") || (data1 === "changed")) || (data1 === "removed")) || (data1 === "unchanged"))){
validate244.errors = [{instancePath:instancePath+"/action",schemaPath:"#/properties/action/enum",keyword:"enum",params:{allowedValues: schema382.properties.action.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.role !== undefined){
let data2 = data.role;
const _errs6 = errors;
if(!(((((((((((data2 === "buyer") || (data2 === "supplier")) || (data2 === "shipTo")) || (data2 === "shipFrom")) || (data2 === "invoicee")) || (data2 === "payer")) || (data2 === "payee")) || (data2 === "headOffice")) || (data2 === "warehouse")) || (data2 === "pointOfSale")) || (data2 === "other"))){
validate244.errors = [{instancePath:instancePath+"/role",schemaPath:"#/properties/role/enum",keyword:"enum",params:{allowedValues: schema382.properties.role.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.party !== undefined){
const _errs7 = errors;
if(!(validate236(data.party, {instancePath:instancePath+"/party",parentData:data,parentDataProperty:"party",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate236.errors : vErrors.concat(validate236.errors);
errors = vErrors.length;
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.parentGln !== undefined){
let data4 = data.parentGln;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data4 === "string"){
if(!pattern5.test(data4)){
validate244.errors = [{instancePath:instancePath+"/parentGln",schemaPath:"common.schema.json#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate244.errors = [{instancePath:instancePath+"/parentGln",schemaPath:"common.schema.json#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.validFrom !== undefined){
let data5 = data.validFrom;
const _errs11 = errors;
const _errs12 = errors;
if(errors === _errs12){
if(errors === _errs12){
if(typeof data5 === "string"){
if(!(formats0.validate(data5))){
validate244.errors = [{instancePath:instancePath+"/validFrom",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate244.errors = [{instancePath:instancePath+"/validFrom",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.validTo !== undefined){
let data6 = data.validTo;
const _errs14 = errors;
const _errs15 = errors;
if(errors === _errs15){
if(errors === _errs15){
if(typeof data6 === "string"){
if(!(formats0.validate(data6))){
validate244.errors = [{instancePath:instancePath+"/validTo",schemaPath:"common.schema.json#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate244.errors = [{instancePath:instancePath+"/validTo",schemaPath:"common.schema.json#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs14 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.contacts !== undefined){
let data7 = data.contacts;
const _errs17 = errors;
if(errors === _errs17){
if(Array.isArray(data7)){
var valid5 = true;
const len0 = data7.length;
for(let i0=0; i0<len0; i0++){
const _errs19 = errors;
if(!(validate246(data7[i0], {instancePath:instancePath+"/contacts/" + i0,parentData:data7,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate246.errors : vErrors.concat(validate246.errors);
errors = vErrors.length;
}
var valid5 = _errs19 === errors;
if(!valid5){
break;
}
}
}
else {
validate244.errors = [{instancePath:instancePath+"/contacts",schemaPath:"#/properties/contacts/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs17 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs20 = errors;
if(!(validate242(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate242.errors : vErrors.concat(validate242.errors);
errors = vErrors.length;
}
var valid0 = _errs20 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate244.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate244.errors = vErrors;
return errors === 0;
}
validate244.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate235(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/party-information.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate235.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
const _errs1 = errors;
let valid0 = true;
const _errs2 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.listKind !== undefined){
if("changes" !== data.listKind){
const err0 = {};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
}
}
var _valid0 = _errs2 === errors;
errors = _errs1;
if(vErrors !== null){
if(_errs1){
vErrors.length = _errs1;
}
else {
vErrors = null;
}
}
let ifClause0;
if(_valid0){
const _errs4 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.lines !== undefined){
let data1 = data.lines;
const _errs5 = errors;
if(errors === _errs5){
if(Array.isArray(data1)){
var valid3 = true;
const len0 = data1.length;
for(let i0=0; i0<len0; i0++){
let data2 = data1[i0];
const _errs7 = errors;
if(errors === _errs7){
if(data2 && typeof data2 == "object" && !Array.isArray(data2)){
let missing0;
if((data2.action === undefined) && (missing0 = "action")){
validate235.errors = [{instancePath:instancePath+"/lines/" + i0,schemaPath:"#/then/properties/lines/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
}
else {
validate235.errors = [{instancePath:instancePath+"/lines/" + i0,schemaPath:"#/then/properties/lines/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs7 === errors;
if(!valid3){
break;
}
}
}
else {
validate235.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/then/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
}
}
var _valid0 = _errs4 === errors;
valid0 = _valid0;
if(valid0){
var props0 = {};
props0.lines = true;
props0.listKind = true;
}
ifClause0 = "then";
}
else {
const _errs9 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.lines !== undefined){
let data3 = data.lines;
const _errs10 = errors;
if(errors === _errs10){
if(Array.isArray(data3)){
var valid5 = true;
const len1 = data3.length;
for(let i1=0; i1<len1; i1++){
let data4 = data3[i1];
const _errs12 = errors;
if(errors === _errs12){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
if(data4.action !== undefined){
validate235.errors = [{instancePath:instancePath+"/lines/" + i1+"/action",schemaPath:"#/else/properties/lines/items/properties/action/false schema",keyword:"false schema",params:{},message:"boolean schema is false"}];
return false;
}
}
else {
validate235.errors = [{instancePath:instancePath+"/lines/" + i1,schemaPath:"#/else/properties/lines/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid5 = _errs12 === errors;
if(!valid5){
break;
}
}
}
else {
validate235.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/else/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
}
}
var _valid0 = _errs9 === errors;
valid0 = _valid0;
if(valid0){
if(props0 !== true){
props0 = props0 || {};
props0.lines = true;
}
}
ifClause0 = "else";
}
if(!valid0){
const err1 = {instancePath,schemaPath:"#/if",keyword:"if",params:{failingKeyword: ifClause0},message:"must match \""+ifClause0+"\" schema"};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
validate235.errors = vErrors;
return false;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing1;
if((((((((data.documentType === undefined) && (missing1 = "documentType")) || ((data.schemaVersion === undefined) && (missing1 = "schemaVersion"))) || ((data.listKind === undefined) && (missing1 = "listKind"))) || ((data.documentNumber === undefined) && (missing1 = "documentNumber"))) || ((data.issueDate === undefined) && (missing1 = "issueDate"))) || ((data.parties === undefined) && (missing1 = "parties"))) || ((data.lines === undefined) && (missing1 = "lines"))){
validate235.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
else {
const _errs14 = errors;
for(const key0 in data){
if(!(func1.call(schema369.properties, key0))){
validate235.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs14 === errors){
if(data.documentType !== undefined){
const _errs15 = errors;
if("partyInformation" !== data.documentType){
validate235.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "partyInformation"},message:"must be equal to constant"}];
return false;
}
var valid7 = _errs15 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.schemaVersion !== undefined){
const _errs16 = errors;
if(1 !== data.schemaVersion){
validate235.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid7 = _errs16 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.listKind !== undefined){
let data8 = data.listKind;
const _errs17 = errors;
if(!((data8 === "full") || (data8 === "changes"))){
validate235.errors = [{instancePath:instancePath+"/listKind",schemaPath:"#/properties/listKind/enum",keyword:"enum",params:{allowedValues: schema369.properties.listKind.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid7 = _errs17 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.documentNumber !== undefined){
let data9 = data.documentNumber;
const _errs18 = errors;
const _errs19 = errors;
if(errors === _errs19){
if(typeof data9 === "string"){
if(func2(data9) > 70){
validate235.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data9) < 1){
validate235.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate235.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid7 = _errs18 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.issueDate !== undefined){
let data10 = data.issueDate;
const _errs21 = errors;
const _errs23 = errors;
let valid10 = false;
const _errs24 = errors;
if(errors === _errs24){
if(errors === _errs24){
if(typeof data10 === "string"){
if(!(formats0.validate(data10))){
const err2 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
else {
const err3 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
}
var _valid1 = _errs24 === errors;
valid10 = valid10 || _valid1;
const _errs26 = errors;
if(errors === _errs26){
if(errors === _errs26){
if(typeof data10 === "string"){
if(!(formats2.validate(data10))){
const err4 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
}
}
else {
const err5 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err5];
}
else {
vErrors.push(err5);
}
errors++;
}
}
}
var _valid1 = _errs26 === errors;
valid10 = valid10 || _valid1;
if(!valid10){
const err6 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err6];
}
else {
vErrors.push(err6);
}
errors++;
validate235.errors = vErrors;
return false;
}
else {
errors = _errs23;
if(vErrors !== null){
if(_errs23){
vErrors.length = _errs23;
}
else {
vErrors = null;
}
}
}
var valid7 = _errs21 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.parties !== undefined){
let data11 = data.parties;
const _errs28 = errors;
if(errors === _errs28){
if(data11 && typeof data11 == "object" && !Array.isArray(data11)){
let missing2;
if(((data11.sender === undefined) && (missing2 = "sender")) || ((data11.recipient === undefined) && (missing2 = "recipient"))){
validate235.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing2},message:"must have required property '"+missing2+"'"}];
return false;
}
else {
const _errs30 = errors;
for(const key1 in data11){
if(!((key1 === "sender") || (key1 === "recipient"))){
validate235.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs30 === errors){
if(data11.sender !== undefined){
const _errs31 = errors;
if(!(validate236(data11.sender, {instancePath:instancePath+"/parties/sender",parentData:data11,parentDataProperty:"sender",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate236.errors : vErrors.concat(validate236.errors);
errors = vErrors.length;
}
var valid11 = _errs31 === errors;
}
else {
var valid11 = true;
}
if(valid11){
if(data11.recipient !== undefined){
const _errs32 = errors;
if(!(validate236(data11.recipient, {instancePath:instancePath+"/parties/recipient",parentData:data11,parentDataProperty:"recipient",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate236.errors : vErrors.concat(validate236.errors);
errors = vErrors.length;
}
var valid11 = _errs32 === errors;
}
else {
var valid11 = true;
}
}
}
}
}
else {
validate235.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid7 = _errs28 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.references !== undefined){
let data14 = data.references;
const _errs33 = errors;
if(errors === _errs33){
if(Array.isArray(data14)){
var valid12 = true;
const len2 = data14.length;
for(let i2=0; i2<len2; i2++){
const _errs35 = errors;
if(!(validate240(data14[i2], {instancePath:instancePath+"/references/" + i2,parentData:data14,parentDataProperty:i2,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate240.errors : vErrors.concat(validate240.errors);
errors = vErrors.length;
}
var valid12 = _errs35 === errors;
if(!valid12){
break;
}
}
}
else {
validate235.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid7 = _errs33 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.notes !== undefined){
const _errs36 = errors;
if(!(validate242(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate242.errors : vErrors.concat(validate242.errors);
errors = vErrors.length;
}
var valid7 = _errs36 === errors;
}
else {
var valid7 = true;
}
if(valid7){
if(data.lines !== undefined){
let data17 = data.lines;
const _errs37 = errors;
if(errors === _errs37){
if(Array.isArray(data17)){
if(data17.length < 1){
validate235.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid13 = true;
const len3 = data17.length;
for(let i3=0; i3<len3; i3++){
const _errs39 = errors;
if(!(validate244(data17[i3], {instancePath:instancePath+"/lines/" + i3,parentData:data17,parentDataProperty:i3,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate244.errors : vErrors.concat(validate244.errors);
errors = vErrors.length;
}
var valid13 = _errs39 === errors;
if(!valid13){
break;
}
}
}
}
else {
validate235.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid7 = _errs37 === errors;
}
else {
var valid7 = true;
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate235.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate235.errors = vErrors;
return errors === 0;
}
validate235.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


const schema391 = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/transport-instruction.schema.json","title":"TransportInstruction","description":"What the sender of goods asks a carrier to do: where to collect them, where and when to deliver them, and what the consignment is made of (canonical document, version 1). One instruction is one consignment, by road. Dangerous goods and goods under a controlled temperature need more than this document says: a mapping refuses them rather than leave it out.","type":"object","properties":{"documentType":{"description":"What the document is.","const":"transportInstruction"},"schemaVersion":{"description":"The version of this schema.","const":1},"documentFunction":{"$ref":"common.schema.json#/$defs/documentFunction"},"documentNumber":{"$ref":"common.schema.json#/$defs/identifier"},"issueDate":{"$ref":"common.schema.json#/$defs/moment"},"pickupDate":{"$ref":"common.schema.json#/$defs/moment"},"deliveryDate":{"$ref":"common.schema.json#/$defs/moment"},"serviceLevel":{"description":"How fast the goods travel, as agreed with the carrier.","enum":["economy","standard","express","sameDay"]},"chargesPaidBy":{"description":"Who pays the carrier. `thirdParty` is the `freightPayer` of the parties, who is named then and only then.","enum":["consignor","consignee","thirdParty"]},"parties":{"description":"`consignor` sends the goods, `carrier` moves them and `consignee` receives them. `shipFrom` and `shipTo` are where they are collected and delivered, when these are other places.","type":"object","properties":{"consignor":{"$ref":"common.schema.json#/$defs/party"},"carrier":{"$ref":"common.schema.json#/$defs/party"},"consignee":{"$ref":"common.schema.json#/$defs/party"},"shipFrom":{"$ref":"common.schema.json#/$defs/party"},"shipTo":{"$ref":"common.schema.json#/$defs/party"},"freightPayer":{"$ref":"common.schema.json#/$defs/party"}},"required":["consignor","carrier","consignee"],"additionalProperties":false},"deliveryContact":{"title":"DeliveryContact","description":"Whom the carrier calls before it delivers: a service rather than a person wherever one exists, since the name of a person is personal data.","type":"object","properties":{"name":{"$ref":"common.schema.json#/$defs/text"},"phone":{"$ref":"common.schema.json#/$defs/identifier"},"email":{"$ref":"common.schema.json#/$defs/identifier"}},"minProperties":1,"additionalProperties":false},"references":{"description":"Includes the orders and the despatch advices of the goods.","type":"array","items":{"$ref":"common.schema.json#/$defs/reference"}},"notes":{"$ref":"common.schema.json#/$defs/notes"},"lines":{"description":"The goods, one line per kind of package.","type":"array","minItems":1,"items":{"$ref":"#/$defs/line"}},"totals":{"title":"TransportTotals","description":"The whole consignment, as its sender counted and weighed it.","type":"object","properties":{"packageCount":{"description":"How many packages the carrier collects.","type":"integer","minimum":1},"grossWeight":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"volume":{"$ref":"common.schema.json#/$defs/unsignedQuantity"}},"minProperties":1,"additionalProperties":false}},"required":["documentType","schemaVersion","documentNumber","issueDate","parties","lines"],"if":{"properties":{"chargesPaidBy":{"const":"thirdParty"}},"required":["chargesPaidBy"]},"then":{"properties":{"parties":{"type":"object","properties":{"freightPayer":{}},"required":["freightPayer"]}}},"else":{"properties":{"parties":{"type":"object","properties":{"freightPayer":false}}}},"additionalProperties":false,"$defs":{"line":{"title":"TransportLine","description":"Packages of one kind that hold the same goods. `grossWeight` and `volume` are those of all of them together.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"packageCount":{"description":"How many packages the line is about.","type":"integer","minimum":1},"packageType":{"description":"What the packages are.","enum":["pallet","carton","container","other"]},"description":{"$ref":"common.schema.json#/$defs/text"},"grossWeight":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"volume":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"sscc":{"description":"The number on the label of each package.","type":"array","items":{"$ref":"common.schema.json#/$defs/sscc"}},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","packageCount","packageType"],"additionalProperties":false}}};

function validate251(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate251.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
if(Object.keys(data).length < 1){
validate251.errors = [{instancePath,schemaPath:"#/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "gln") || (key0 === "name")) || (key0 === "address")) || (key0 === "identifiers"))){
validate251.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.gln !== undefined){
let data0 = data.gln;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(!pattern5.test(data0)){
validate251.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/pattern",keyword:"pattern",params:{pattern: "^[0-9]{13}$"},message:"must match pattern \""+"^[0-9]{13}$"+"\""}];
return false;
}
}
else {
validate251.errors = [{instancePath:instancePath+"/gln",schemaPath:"#/$defs/gln/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.name !== undefined){
let data1 = data.name;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(func2(data1) > 1000){
validate251.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate251.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate251.errors = [{instancePath:instancePath+"/name",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.address !== undefined){
const _errs8 = errors;
if(!(validate23(data.address, {instancePath:instancePath+"/address",parentData:data,parentDataProperty:"address",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate23.errors : vErrors.concat(validate23.errors);
errors = vErrors.length;
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.identifiers !== undefined){
let data3 = data.identifiers;
const _errs9 = errors;
if(errors === _errs9){
if(Array.isArray(data3)){
var valid3 = true;
const len0 = data3.length;
for(let i0=0; i0<len0; i0++){
let data4 = data3[i0];
const _errs11 = errors;
if(errors === _errs11){
if(data4 && typeof data4 == "object" && !Array.isArray(data4)){
let missing0;
if(((data4.scheme === undefined) && (missing0 = "scheme")) || ((data4.value === undefined) && (missing0 = "value"))){
validate251.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs13 = errors;
for(const key1 in data4){
if(!((key1 === "scheme") || (key1 === "value"))){
validate251.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs13 === errors){
if(data4.scheme !== undefined){
let data5 = data4.scheme;
const _errs14 = errors;
if(errors === _errs14){
if(typeof data5 === "string"){
if(!pattern7.test(data5)){
validate251.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/pattern",keyword:"pattern",params:{pattern: "^[a-z][a-z0-9-]*$"},message:"must match pattern \""+"^[a-z][a-z0-9-]*$"+"\""}];
return false;
}
}
else {
validate251.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/scheme",schemaPath:"#/properties/identifiers/items/properties/scheme/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs14 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data4.value !== undefined){
let data6 = data4.value;
const _errs16 = errors;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func2(data6) > 70){
validate251.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data6) < 1){
validate251.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate251.errors = [{instancePath:instancePath+"/identifiers/" + i0+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid4 = _errs16 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
else {
validate251.errors = [{instancePath:instancePath+"/identifiers/" + i0,schemaPath:"#/properties/identifiers/items/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid3 = _errs11 === errors;
if(!valid3){
break;
}
}
}
else {
validate251.errors = [{instancePath:instancePath+"/identifiers",schemaPath:"#/properties/identifiers/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate251.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate251.errors = vErrors;
return errors === 0;
}
validate251.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate259(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate259.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if(((data.type === undefined) && (missing0 = "type")) || ((data.value === undefined) && (missing0 = "value"))){
validate259.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((key0 === "type") || (key0 === "value")) || (key0 === "label")) || (key0 === "date"))){
validate259.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.type !== undefined){
let data0 = data.type;
const _errs2 = errors;
if(!((((((data0 === "order") || (data0 === "orderResponse")) || (data0 === "despatchAdvice")) || (data0 === "invoice")) || (data0 === "contract")) || (data0 === "other"))){
validate259.errors = [{instancePath:instancePath+"/type",schemaPath:"#/properties/type/enum",keyword:"enum",params:{allowedValues: schema47.properties.type.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.value !== undefined){
let data1 = data.value;
const _errs3 = errors;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data1 === "string"){
if(func2(data1) > 70){
validate259.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data1) < 1){
validate259.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate259.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs3 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.label !== undefined){
let data2 = data.label;
const _errs6 = errors;
const _errs7 = errors;
if(errors === _errs7){
if(typeof data2 === "string"){
if(func2(data2) > 1000){
validate259.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data2) < 1){
validate259.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate259.errors = [{instancePath:instancePath+"/label",schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs6 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.date !== undefined){
let data3 = data.date;
const _errs9 = errors;
const _errs10 = errors;
if(errors === _errs10){
if(errors === _errs10){
if(typeof data3 === "string"){
if(!(formats0.validate(data3))){
validate259.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""}];
return false;
}
}
else {
validate259.errors = [{instancePath:instancePath+"/date",schemaPath:"#/$defs/date/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
}
var valid0 = _errs9 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
else {
validate259.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate259.errors = vErrors;
return errors === 0;
}
validate259.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate261(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate261.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(Array.isArray(data)){
var valid0 = true;
const len0 = data.length;
for(let i0=0; i0<len0; i0++){
let data0 = data[i0];
const _errs1 = errors;
const _errs2 = errors;
if(errors === _errs2){
if(typeof data0 === "string"){
if(func2(data0) > 1000){
validate261.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data0) < 1){
validate261.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate261.errors = [{instancePath:instancePath+"/" + i0,schemaPath:"#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs1 === errors;
if(!valid0){
break;
}
}
}
else {
validate261.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
validate261.errors = vErrors;
return errors === 0;
}
validate261.evaluated = {"items":true,"dynamicProps":false,"dynamicItems":false};

const schema410 = {"title":"TransportLine","description":"Packages of one kind that hold the same goods. `grossWeight` and `volume` are those of all of them together.","type":"object","properties":{"lineNumber":{"$ref":"common.schema.json#/$defs/lineNumber"},"packageCount":{"description":"How many packages the line is about.","type":"integer","minimum":1},"packageType":{"description":"What the packages are.","enum":["pallet","carton","container","other"]},"description":{"$ref":"common.schema.json#/$defs/text"},"grossWeight":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"volume":{"$ref":"common.schema.json#/$defs/unsignedQuantity"},"sscc":{"description":"The number on the label of each package.","type":"array","items":{"$ref":"common.schema.json#/$defs/sscc"}},"notes":{"$ref":"common.schema.json#/$defs/notes"}},"required":["lineNumber","packageCount","packageType"],"additionalProperties":false};

function validate264(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate264.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.value === undefined) && (missing0 = "value")){
validate264.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((key0 === "value") || (key0 === "unit"))){
validate264.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.value !== undefined){
let data0 = data.value;
const _errs2 = errors;
const _errs3 = errors;
if(errors === _errs3){
if(typeof data0 === "string"){
if(func2(data0) > 32){
validate264.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/maxLength",keyword:"maxLength",params:{limit: 32},message:"must NOT have more than 32 characters"}];
return false;
}
else {
if(!pattern11.test(data0)){
validate264.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/pattern",keyword:"pattern",params:{pattern: "^(0|[1-9][0-9]*)(\\.[0-9]+)?$"},message:"must match pattern \""+"^(0|[1-9][0-9]*)(\\.[0-9]+)?$"+"\""}];
return false;
}
}
}
else {
validate264.errors = [{instancePath:instancePath+"/value",schemaPath:"#/$defs/unsignedDecimal/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.unit !== undefined){
let data1 = data.unit;
const _errs5 = errors;
const _errs6 = errors;
if(errors === _errs6){
if(typeof data1 === "string"){
if(!pattern10.test(data1)){
validate264.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/pattern",keyword:"pattern",params:{pattern: "^[A-Z0-9]{2,3}$"},message:"must match pattern \""+"^[A-Z0-9]{2,3}$"+"\""}];
return false;
}
}
else {
validate264.errors = [{instancePath:instancePath+"/unit",schemaPath:"#/$defs/unit/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
else {
validate264.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate264.errors = vErrors;
return errors === 0;
}
validate264.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate263(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate263.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((((data.lineNumber === undefined) && (missing0 = "lineNumber")) || ((data.packageCount === undefined) && (missing0 = "packageCount"))) || ((data.packageType === undefined) && (missing0 = "packageType"))){
validate263.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing0},message:"must have required property '"+missing0+"'"}];
return false;
}
else {
const _errs1 = errors;
for(const key0 in data){
if(!((((((((key0 === "lineNumber") || (key0 === "packageCount")) || (key0 === "packageType")) || (key0 === "description")) || (key0 === "grossWeight")) || (key0 === "volume")) || (key0 === "sscc")) || (key0 === "notes"))){
validate263.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs1 === errors){
if(data.lineNumber !== undefined){
let data0 = data.lineNumber;
const _errs2 = errors;
const _errs3 = errors;
if(!(((typeof data0 == "number") && (!(data0 % 1) && !isNaN(data0))) && (isFinite(data0)))){
validate263.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs3){
if((typeof data0 == "number") && (isFinite(data0))){
if(data0 < 1 || isNaN(data0)){
validate263.errors = [{instancePath:instancePath+"/lineNumber",schemaPath:"common.schema.json#/$defs/lineNumber/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid0 = _errs2 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.packageCount !== undefined){
let data1 = data.packageCount;
const _errs5 = errors;
if(!(((typeof data1 == "number") && (!(data1 % 1) && !isNaN(data1))) && (isFinite(data1)))){
validate263.errors = [{instancePath:instancePath+"/packageCount",schemaPath:"#/properties/packageCount/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs5){
if((typeof data1 == "number") && (isFinite(data1))){
if(data1 < 1 || isNaN(data1)){
validate263.errors = [{instancePath:instancePath+"/packageCount",schemaPath:"#/properties/packageCount/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid0 = _errs5 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.packageType !== undefined){
let data2 = data.packageType;
const _errs7 = errors;
if(!((((data2 === "pallet") || (data2 === "carton")) || (data2 === "container")) || (data2 === "other"))){
validate263.errors = [{instancePath:instancePath+"/packageType",schemaPath:"#/properties/packageType/enum",keyword:"enum",params:{allowedValues: schema410.properties.packageType.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid0 = _errs7 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.description !== undefined){
let data3 = data.description;
const _errs8 = errors;
const _errs9 = errors;
if(errors === _errs9){
if(typeof data3 === "string"){
if(func2(data3) > 1000){
validate263.errors = [{instancePath:instancePath+"/description",schemaPath:"common.schema.json#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data3) < 1){
validate263.errors = [{instancePath:instancePath+"/description",schemaPath:"common.schema.json#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate263.errors = [{instancePath:instancePath+"/description",schemaPath:"common.schema.json#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid0 = _errs8 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.grossWeight !== undefined){
const _errs11 = errors;
if(!(validate264(data.grossWeight, {instancePath:instancePath+"/grossWeight",parentData:data,parentDataProperty:"grossWeight",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate264.errors : vErrors.concat(validate264.errors);
errors = vErrors.length;
}
var valid0 = _errs11 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.volume !== undefined){
const _errs12 = errors;
if(!(validate264(data.volume, {instancePath:instancePath+"/volume",parentData:data,parentDataProperty:"volume",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate264.errors : vErrors.concat(validate264.errors);
errors = vErrors.length;
}
var valid0 = _errs12 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.sscc !== undefined){
let data6 = data.sscc;
const _errs13 = errors;
if(errors === _errs13){
if(Array.isArray(data6)){
var valid3 = true;
const len0 = data6.length;
for(let i0=0; i0<len0; i0++){
let data7 = data6[i0];
const _errs15 = errors;
const _errs16 = errors;
if(errors === _errs16){
if(typeof data7 === "string"){
if(!pattern26.test(data7)){
validate263.errors = [{instancePath:instancePath+"/sscc/" + i0,schemaPath:"common.schema.json#/$defs/sscc/pattern",keyword:"pattern",params:{pattern: "^[0-9]{18}$"},message:"must match pattern \""+"^[0-9]{18}$"+"\""}];
return false;
}
}
else {
validate263.errors = [{instancePath:instancePath+"/sscc/" + i0,schemaPath:"common.schema.json#/$defs/sscc/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid3 = _errs15 === errors;
if(!valid3){
break;
}
}
}
else {
validate263.errors = [{instancePath:instancePath+"/sscc",schemaPath:"#/properties/sscc/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid0 = _errs13 === errors;
}
else {
var valid0 = true;
}
if(valid0){
if(data.notes !== undefined){
const _errs18 = errors;
if(!(validate261(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate261.errors : vErrors.concat(validate261.errors);
errors = vErrors.length;
}
var valid0 = _errs18 === errors;
}
else {
var valid0 = true;
}
}
}
}
}
}
}
}
}
}
}
else {
validate263.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate263.errors = vErrors;
return errors === 0;
}
validate263.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};


function validate250(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
/*# sourceURL="https://raw.githubusercontent.com/imapanda/libredi/main/contracts/canonical/v1/transport-instruction.schema.json" */;
let vErrors = null;
let errors = 0;
const evaluated0 = validate250.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
const _errs1 = errors;
let valid0 = true;
const _errs2 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((data.chargesPaidBy === undefined) && (missing0 = "chargesPaidBy")){
const err0 = {};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
else {
if(data.chargesPaidBy !== undefined){
if("thirdParty" !== data.chargesPaidBy){
const err1 = {};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
}
}
}
}
var _valid0 = _errs2 === errors;
errors = _errs1;
if(vErrors !== null){
if(_errs1){
vErrors.length = _errs1;
}
else {
vErrors = null;
}
}
let ifClause0;
if(_valid0){
const _errs4 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.parties !== undefined){
let data1 = data.parties;
const _errs5 = errors;
if(errors === _errs5){
if(data1 && typeof data1 == "object" && !Array.isArray(data1)){
let missing1;
if((data1.freightPayer === undefined) && (missing1 = "freightPayer")){
validate250.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/then/properties/parties/required",keyword:"required",params:{missingProperty: missing1},message:"must have required property '"+missing1+"'"}];
return false;
}
}
else {
validate250.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/then/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
}
}
var _valid0 = _errs4 === errors;
valid0 = _valid0;
if(valid0){
var props0 = {};
props0.parties = true;
props0.chargesPaidBy = true;
}
ifClause0 = "then";
}
else {
const _errs7 = errors;
if(data && typeof data == "object" && !Array.isArray(data)){
if(data.parties !== undefined){
let data2 = data.parties;
const _errs8 = errors;
if(errors === _errs8){
if(data2 && typeof data2 == "object" && !Array.isArray(data2)){
if(data2.freightPayer !== undefined){
validate250.errors = [{instancePath:instancePath+"/parties/freightPayer",schemaPath:"#/else/properties/parties/properties/freightPayer/false schema",keyword:"false schema",params:{},message:"boolean schema is false"}];
return false;
}
}
else {
validate250.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/else/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
}
}
var _valid0 = _errs7 === errors;
valid0 = _valid0;
if(valid0){
if(props0 !== true){
props0 = props0 || {};
props0.parties = true;
}
}
ifClause0 = "else";
}
if(!valid0){
const err2 = {instancePath,schemaPath:"#/if",keyword:"if",params:{failingKeyword: ifClause0},message:"must match \""+ifClause0+"\" schema"};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
validate250.errors = vErrors;
return false;
}
if(errors === 0){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing2;
if(((((((data.documentType === undefined) && (missing2 = "documentType")) || ((data.schemaVersion === undefined) && (missing2 = "schemaVersion"))) || ((data.documentNumber === undefined) && (missing2 = "documentNumber"))) || ((data.issueDate === undefined) && (missing2 = "issueDate"))) || ((data.parties === undefined) && (missing2 = "parties"))) || ((data.lines === undefined) && (missing2 = "lines"))){
validate250.errors = [{instancePath,schemaPath:"#/required",keyword:"required",params:{missingProperty: missing2},message:"must have required property '"+missing2+"'"}];
return false;
}
else {
const _errs10 = errors;
for(const key0 in data){
if(!(func1.call(schema391.properties, key0))){
validate250.errors = [{instancePath,schemaPath:"#/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs10 === errors){
if(data.documentType !== undefined){
const _errs11 = errors;
if("transportInstruction" !== data.documentType){
validate250.errors = [{instancePath:instancePath+"/documentType",schemaPath:"#/properties/documentType/const",keyword:"const",params:{allowedValue: "transportInstruction"},message:"must be equal to constant"}];
return false;
}
var valid5 = _errs11 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.schemaVersion !== undefined){
const _errs12 = errors;
if(1 !== data.schemaVersion){
validate250.errors = [{instancePath:instancePath+"/schemaVersion",schemaPath:"#/properties/schemaVersion/const",keyword:"const",params:{allowedValue: 1},message:"must be equal to constant"}];
return false;
}
var valid5 = _errs12 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.documentFunction !== undefined){
let data6 = data.documentFunction;
const _errs13 = errors;
if(!(((data6 === "original") || (data6 === "replacement")) || (data6 === "cancellation"))){
validate250.errors = [{instancePath:instancePath+"/documentFunction",schemaPath:"common.schema.json#/$defs/documentFunction/enum",keyword:"enum",params:{allowedValues: schema33.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid5 = _errs13 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.documentNumber !== undefined){
let data7 = data.documentNumber;
const _errs15 = errors;
const _errs16 = errors;
if(errors === _errs16){
if(typeof data7 === "string"){
if(func2(data7) > 70){
validate250.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data7) < 1){
validate250.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate250.errors = [{instancePath:instancePath+"/documentNumber",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid5 = _errs15 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.issueDate !== undefined){
let data8 = data.issueDate;
const _errs18 = errors;
const _errs20 = errors;
let valid9 = false;
const _errs21 = errors;
if(errors === _errs21){
if(errors === _errs21){
if(typeof data8 === "string"){
if(!(formats0.validate(data8))){
const err3 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
else {
const err4 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
}
}
}
var _valid1 = _errs21 === errors;
valid9 = valid9 || _valid1;
const _errs23 = errors;
if(errors === _errs23){
if(errors === _errs23){
if(typeof data8 === "string"){
if(!(formats2.validate(data8))){
const err5 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err5];
}
else {
vErrors.push(err5);
}
errors++;
}
}
else {
const err6 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err6];
}
else {
vErrors.push(err6);
}
errors++;
}
}
}
var _valid1 = _errs23 === errors;
valid9 = valid9 || _valid1;
if(!valid9){
const err7 = {instancePath:instancePath+"/issueDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err7];
}
else {
vErrors.push(err7);
}
errors++;
validate250.errors = vErrors;
return false;
}
else {
errors = _errs20;
if(vErrors !== null){
if(_errs20){
vErrors.length = _errs20;
}
else {
vErrors = null;
}
}
}
var valid5 = _errs18 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.pickupDate !== undefined){
let data9 = data.pickupDate;
const _errs25 = errors;
const _errs27 = errors;
let valid11 = false;
const _errs28 = errors;
if(errors === _errs28){
if(errors === _errs28){
if(typeof data9 === "string"){
if(!(formats0.validate(data9))){
const err8 = {instancePath:instancePath+"/pickupDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err8];
}
else {
vErrors.push(err8);
}
errors++;
}
}
else {
const err9 = {instancePath:instancePath+"/pickupDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err9];
}
else {
vErrors.push(err9);
}
errors++;
}
}
}
var _valid2 = _errs28 === errors;
valid11 = valid11 || _valid2;
const _errs30 = errors;
if(errors === _errs30){
if(errors === _errs30){
if(typeof data9 === "string"){
if(!(formats2.validate(data9))){
const err10 = {instancePath:instancePath+"/pickupDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err10];
}
else {
vErrors.push(err10);
}
errors++;
}
}
else {
const err11 = {instancePath:instancePath+"/pickupDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err11];
}
else {
vErrors.push(err11);
}
errors++;
}
}
}
var _valid2 = _errs30 === errors;
valid11 = valid11 || _valid2;
if(!valid11){
const err12 = {instancePath:instancePath+"/pickupDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err12];
}
else {
vErrors.push(err12);
}
errors++;
validate250.errors = vErrors;
return false;
}
else {
errors = _errs27;
if(vErrors !== null){
if(_errs27){
vErrors.length = _errs27;
}
else {
vErrors = null;
}
}
}
var valid5 = _errs25 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.deliveryDate !== undefined){
let data10 = data.deliveryDate;
const _errs32 = errors;
const _errs34 = errors;
let valid13 = false;
const _errs35 = errors;
if(errors === _errs35){
if(errors === _errs35){
if(typeof data10 === "string"){
if(!(formats0.validate(data10))){
const err13 = {instancePath:instancePath+"/deliveryDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/format",keyword:"format",params:{format: "date"},message:"must match format \""+"date"+"\""};
if(vErrors === null){
vErrors = [err13];
}
else {
vErrors.push(err13);
}
errors++;
}
}
else {
const err14 = {instancePath:instancePath+"/deliveryDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/0/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err14];
}
else {
vErrors.push(err14);
}
errors++;
}
}
}
var _valid3 = _errs35 === errors;
valid13 = valid13 || _valid3;
const _errs37 = errors;
if(errors === _errs37){
if(errors === _errs37){
if(typeof data10 === "string"){
if(!(formats2.validate(data10))){
const err15 = {instancePath:instancePath+"/deliveryDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/format",keyword:"format",params:{format: "date-time"},message:"must match format \""+"date-time"+"\""};
if(vErrors === null){
vErrors = [err15];
}
else {
vErrors.push(err15);
}
errors++;
}
}
else {
const err16 = {instancePath:instancePath+"/deliveryDate",schemaPath:"common.schema.json#/$defs/moment/anyOf/1/type",keyword:"type",params:{type: "string"},message:"must be string"};
if(vErrors === null){
vErrors = [err16];
}
else {
vErrors.push(err16);
}
errors++;
}
}
}
var _valid3 = _errs37 === errors;
valid13 = valid13 || _valid3;
if(!valid13){
const err17 = {instancePath:instancePath+"/deliveryDate",schemaPath:"common.schema.json#/$defs/moment/anyOf",keyword:"anyOf",params:{},message:"must match a schema in anyOf"};
if(vErrors === null){
vErrors = [err17];
}
else {
vErrors.push(err17);
}
errors++;
validate250.errors = vErrors;
return false;
}
else {
errors = _errs34;
if(vErrors !== null){
if(_errs34){
vErrors.length = _errs34;
}
else {
vErrors = null;
}
}
}
var valid5 = _errs32 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.serviceLevel !== undefined){
let data11 = data.serviceLevel;
const _errs39 = errors;
if(!((((data11 === "economy") || (data11 === "standard")) || (data11 === "express")) || (data11 === "sameDay"))){
validate250.errors = [{instancePath:instancePath+"/serviceLevel",schemaPath:"#/properties/serviceLevel/enum",keyword:"enum",params:{allowedValues: schema391.properties.serviceLevel.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid5 = _errs39 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.chargesPaidBy !== undefined){
let data12 = data.chargesPaidBy;
const _errs40 = errors;
if(!(((data12 === "consignor") || (data12 === "consignee")) || (data12 === "thirdParty"))){
validate250.errors = [{instancePath:instancePath+"/chargesPaidBy",schemaPath:"#/properties/chargesPaidBy/enum",keyword:"enum",params:{allowedValues: schema391.properties.chargesPaidBy.enum},message:"must be equal to one of the allowed values"}];
return false;
}
var valid5 = _errs40 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.parties !== undefined){
let data13 = data.parties;
const _errs41 = errors;
if(errors === _errs41){
if(data13 && typeof data13 == "object" && !Array.isArray(data13)){
let missing3;
if((((data13.consignor === undefined) && (missing3 = "consignor")) || ((data13.carrier === undefined) && (missing3 = "carrier"))) || ((data13.consignee === undefined) && (missing3 = "consignee"))){
validate250.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/required",keyword:"required",params:{missingProperty: missing3},message:"must have required property '"+missing3+"'"}];
return false;
}
else {
const _errs43 = errors;
for(const key1 in data13){
if(!((((((key1 === "consignor") || (key1 === "carrier")) || (key1 === "consignee")) || (key1 === "shipFrom")) || (key1 === "shipTo")) || (key1 === "freightPayer"))){
validate250.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs43 === errors){
if(data13.consignor !== undefined){
const _errs44 = errors;
if(!(validate251(data13.consignor, {instancePath:instancePath+"/parties/consignor",parentData:data13,parentDataProperty:"consignor",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate251.errors : vErrors.concat(validate251.errors);
errors = vErrors.length;
}
var valid14 = _errs44 === errors;
}
else {
var valid14 = true;
}
if(valid14){
if(data13.carrier !== undefined){
const _errs45 = errors;
if(!(validate251(data13.carrier, {instancePath:instancePath+"/parties/carrier",parentData:data13,parentDataProperty:"carrier",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate251.errors : vErrors.concat(validate251.errors);
errors = vErrors.length;
}
var valid14 = _errs45 === errors;
}
else {
var valid14 = true;
}
if(valid14){
if(data13.consignee !== undefined){
const _errs46 = errors;
if(!(validate251(data13.consignee, {instancePath:instancePath+"/parties/consignee",parentData:data13,parentDataProperty:"consignee",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate251.errors : vErrors.concat(validate251.errors);
errors = vErrors.length;
}
var valid14 = _errs46 === errors;
}
else {
var valid14 = true;
}
if(valid14){
if(data13.shipFrom !== undefined){
const _errs47 = errors;
if(!(validate251(data13.shipFrom, {instancePath:instancePath+"/parties/shipFrom",parentData:data13,parentDataProperty:"shipFrom",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate251.errors : vErrors.concat(validate251.errors);
errors = vErrors.length;
}
var valid14 = _errs47 === errors;
}
else {
var valid14 = true;
}
if(valid14){
if(data13.shipTo !== undefined){
const _errs48 = errors;
if(!(validate251(data13.shipTo, {instancePath:instancePath+"/parties/shipTo",parentData:data13,parentDataProperty:"shipTo",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate251.errors : vErrors.concat(validate251.errors);
errors = vErrors.length;
}
var valid14 = _errs48 === errors;
}
else {
var valid14 = true;
}
if(valid14){
if(data13.freightPayer !== undefined){
const _errs49 = errors;
if(!(validate251(data13.freightPayer, {instancePath:instancePath+"/parties/freightPayer",parentData:data13,parentDataProperty:"freightPayer",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate251.errors : vErrors.concat(validate251.errors);
errors = vErrors.length;
}
var valid14 = _errs49 === errors;
}
else {
var valid14 = true;
}
}
}
}
}
}
}
}
}
else {
validate250.errors = [{instancePath:instancePath+"/parties",schemaPath:"#/properties/parties/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid5 = _errs41 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.deliveryContact !== undefined){
let data20 = data.deliveryContact;
const _errs50 = errors;
if(errors === _errs50){
if(data20 && typeof data20 == "object" && !Array.isArray(data20)){
if(Object.keys(data20).length < 1){
validate250.errors = [{instancePath:instancePath+"/deliveryContact",schemaPath:"#/properties/deliveryContact/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs52 = errors;
for(const key2 in data20){
if(!(((key2 === "name") || (key2 === "phone")) || (key2 === "email"))){
validate250.errors = [{instancePath:instancePath+"/deliveryContact",schemaPath:"#/properties/deliveryContact/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key2},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs52 === errors){
if(data20.name !== undefined){
let data21 = data20.name;
const _errs53 = errors;
const _errs54 = errors;
if(errors === _errs54){
if(typeof data21 === "string"){
if(func2(data21) > 1000){
validate250.errors = [{instancePath:instancePath+"/deliveryContact/name",schemaPath:"common.schema.json#/$defs/text/maxLength",keyword:"maxLength",params:{limit: 1000},message:"must NOT have more than 1000 characters"}];
return false;
}
else {
if(func2(data21) < 1){
validate250.errors = [{instancePath:instancePath+"/deliveryContact/name",schemaPath:"common.schema.json#/$defs/text/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate250.errors = [{instancePath:instancePath+"/deliveryContact/name",schemaPath:"common.schema.json#/$defs/text/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid15 = _errs53 === errors;
}
else {
var valid15 = true;
}
if(valid15){
if(data20.phone !== undefined){
let data22 = data20.phone;
const _errs56 = errors;
const _errs57 = errors;
if(errors === _errs57){
if(typeof data22 === "string"){
if(func2(data22) > 70){
validate250.errors = [{instancePath:instancePath+"/deliveryContact/phone",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data22) < 1){
validate250.errors = [{instancePath:instancePath+"/deliveryContact/phone",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate250.errors = [{instancePath:instancePath+"/deliveryContact/phone",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid15 = _errs56 === errors;
}
else {
var valid15 = true;
}
if(valid15){
if(data20.email !== undefined){
let data23 = data20.email;
const _errs59 = errors;
const _errs60 = errors;
if(errors === _errs60){
if(typeof data23 === "string"){
if(func2(data23) > 70){
validate250.errors = [{instancePath:instancePath+"/deliveryContact/email",schemaPath:"common.schema.json#/$defs/identifier/maxLength",keyword:"maxLength",params:{limit: 70},message:"must NOT have more than 70 characters"}];
return false;
}
else {
if(func2(data23) < 1){
validate250.errors = [{instancePath:instancePath+"/deliveryContact/email",schemaPath:"common.schema.json#/$defs/identifier/minLength",keyword:"minLength",params:{limit: 1},message:"must NOT have fewer than 1 characters"}];
return false;
}
}
}
else {
validate250.errors = [{instancePath:instancePath+"/deliveryContact/email",schemaPath:"common.schema.json#/$defs/identifier/type",keyword:"type",params:{type: "string"},message:"must be string"}];
return false;
}
}
var valid15 = _errs59 === errors;
}
else {
var valid15 = true;
}
}
}
}
}
}
else {
validate250.errors = [{instancePath:instancePath+"/deliveryContact",schemaPath:"#/properties/deliveryContact/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid5 = _errs50 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.references !== undefined){
let data24 = data.references;
const _errs62 = errors;
if(errors === _errs62){
if(Array.isArray(data24)){
var valid19 = true;
const len0 = data24.length;
for(let i0=0; i0<len0; i0++){
const _errs64 = errors;
if(!(validate259(data24[i0], {instancePath:instancePath+"/references/" + i0,parentData:data24,parentDataProperty:i0,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate259.errors : vErrors.concat(validate259.errors);
errors = vErrors.length;
}
var valid19 = _errs64 === errors;
if(!valid19){
break;
}
}
}
else {
validate250.errors = [{instancePath:instancePath+"/references",schemaPath:"#/properties/references/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid5 = _errs62 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.notes !== undefined){
const _errs65 = errors;
if(!(validate261(data.notes, {instancePath:instancePath+"/notes",parentData:data,parentDataProperty:"notes",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate261.errors : vErrors.concat(validate261.errors);
errors = vErrors.length;
}
var valid5 = _errs65 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.lines !== undefined){
let data27 = data.lines;
const _errs66 = errors;
if(errors === _errs66){
if(Array.isArray(data27)){
if(data27.length < 1){
validate250.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/minItems",keyword:"minItems",params:{limit: 1},message:"must NOT have fewer than 1 items"}];
return false;
}
else {
var valid20 = true;
const len1 = data27.length;
for(let i1=0; i1<len1; i1++){
const _errs68 = errors;
if(!(validate263(data27[i1], {instancePath:instancePath+"/lines/" + i1,parentData:data27,parentDataProperty:i1,rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate263.errors : vErrors.concat(validate263.errors);
errors = vErrors.length;
}
var valid20 = _errs68 === errors;
if(!valid20){
break;
}
}
}
}
else {
validate250.errors = [{instancePath:instancePath+"/lines",schemaPath:"#/properties/lines/type",keyword:"type",params:{type: "array"},message:"must be array"}];
return false;
}
}
var valid5 = _errs66 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.totals !== undefined){
let data29 = data.totals;
const _errs69 = errors;
if(errors === _errs69){
if(data29 && typeof data29 == "object" && !Array.isArray(data29)){
if(Object.keys(data29).length < 1){
validate250.errors = [{instancePath:instancePath+"/totals",schemaPath:"#/properties/totals/minProperties",keyword:"minProperties",params:{limit: 1},message:"must NOT have fewer than 1 properties"}];
return false;
}
else {
const _errs71 = errors;
for(const key3 in data29){
if(!(((key3 === "packageCount") || (key3 === "grossWeight")) || (key3 === "volume"))){
validate250.errors = [{instancePath:instancePath+"/totals",schemaPath:"#/properties/totals/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key3},message:"must NOT have additional properties"}];
return false;
break;
}
}
if(_errs71 === errors){
if(data29.packageCount !== undefined){
let data30 = data29.packageCount;
const _errs72 = errors;
if(!(((typeof data30 == "number") && (!(data30 % 1) && !isNaN(data30))) && (isFinite(data30)))){
validate250.errors = [{instancePath:instancePath+"/totals/packageCount",schemaPath:"#/properties/totals/properties/packageCount/type",keyword:"type",params:{type: "integer"},message:"must be integer"}];
return false;
}
if(errors === _errs72){
if((typeof data30 == "number") && (isFinite(data30))){
if(data30 < 1 || isNaN(data30)){
validate250.errors = [{instancePath:instancePath+"/totals/packageCount",schemaPath:"#/properties/totals/properties/packageCount/minimum",keyword:"minimum",params:{comparison: ">=", limit: 1},message:"must be >= 1"}];
return false;
}
}
}
var valid21 = _errs72 === errors;
}
else {
var valid21 = true;
}
if(valid21){
if(data29.grossWeight !== undefined){
const _errs74 = errors;
if(!(validate264(data29.grossWeight, {instancePath:instancePath+"/totals/grossWeight",parentData:data29,parentDataProperty:"grossWeight",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate264.errors : vErrors.concat(validate264.errors);
errors = vErrors.length;
}
var valid21 = _errs74 === errors;
}
else {
var valid21 = true;
}
if(valid21){
if(data29.volume !== undefined){
const _errs75 = errors;
if(!(validate264(data29.volume, {instancePath:instancePath+"/totals/volume",parentData:data29,parentDataProperty:"volume",rootData,dynamicAnchors}))){
vErrors = vErrors === null ? validate264.errors : vErrors.concat(validate264.errors);
errors = vErrors.length;
}
var valid21 = _errs75 === errors;
}
else {
var valid21 = true;
}
}
}
}
}
}
else {
validate250.errors = [{instancePath:instancePath+"/totals",schemaPath:"#/properties/totals/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
var valid5 = _errs69 === errors;
}
else {
var valid5 = true;
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
}
else {
validate250.errors = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "object"},message:"must be object"}];
return false;
}
}
validate250.errors = vErrors;
return errors === 0;
}
validate250.evaluated = {"props":true,"dynamicProps":false,"dynamicItems":false};

/** The validator of each document type. */
export const validators = { order: validate20, orderResponse: validate42, despatchAdvice: validate62, invoice: validate84, receivingAdvice: validate111, orderChange: validate134, priceCatalogue: validate155, inventoryReport: validate179, salesReport: validate200, remittanceAdvice: validate221, partyInformation: validate235, transportInstruction: validate250 };

/** Every function of this file that validates a part of a document, and keeps its last errors. */
export const parts = [validate23, validate22, validate29, validate31, validate34, validate36, validate38, validate33, validate20, validate43, validate48, validate50, validate53, validate55, validate58, validate52, validate42, validate63, validate69, validate71, validate74, validate76, validate73, validate81, validate80, validate62, validate85, validate91, validate93, validate96, validate98, validate100, validate103, validate102, validate106, validate95, validate84, validate112, validate118, validate120, validate123, validate125, validate129, validate122, validate111, validate135, validate141, validate143, validate146, validate148, validate151, validate145, validate134, validate156, validate160, validate162, validate165, validate168, validate167, validate171, validate164, validate155, validate180, validate186, validate188, validate191, validate195, validate194, validate190, validate179, validate201, validate207, validate209, validate213, validate215, validate217, validate211, validate200, validate222, validate226, validate228, validate231, validate230, validate221, validate236, validate240, validate242, validate246, validate244, validate235, validate251, validate259, validate261, validate264, validate263, validate250];
