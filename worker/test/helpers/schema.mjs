// A deliberately small JSON-Schema checker, just enough for the OpenAPI document served at
// /api/openapi.json: $ref, type (incl. type arrays), enum, const, properties/required,
// additionalProperties, items, min/max, pattern, format date-time, oneOf/anyOf/allOf.
//
// STRICT BY DESIGN: an object schema that lists `properties` is CLOSED unless it says
// `additionalProperties: true` (or a schema). A response field the document does not
// mention is therefore a test failure - that is how the OpenAPI drift test works.

export function resolveRef(spec, node) {
  let n = node;
  let guard = 0;
  while (n && typeof n === 'object' && n.$ref) {
    if (++guard > 20) throw new Error(`$ref loop at ${node.$ref}`);
    const target = n.$ref.replace(/^#\//, '').split('/').reduce(
      (o, k) => (o == null ? undefined : o[k.replace(/~1/g, '/').replace(/~0/g, '~')]), spec);
    if (target === undefined) throw new Error(`Unresolvable $ref ${n.$ref}`);
    n = target;
  }
  return n;
}

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const matchesType = (t, v) => (t === 'number' ? typeof v === 'number' : t === 'integer' ? Number.isInteger(v) : typeOf(v) === t);
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** @returns {string[]} human readable problems; empty when `value` conforms to `schema`. */
export function validate(spec, schema, value, at = '$') {
  const s = resolveRef(spec, schema);
  if (s === true || s === undefined || (typeof s === 'object' && Object.keys(s).length === 0)) return [];
  if (s === false) return [`${at}: no value is allowed here`];
  const errs = [];

  if (s.allOf) for (const sub of s.allOf) errs.push(...validate(spec, sub, value, at));
  if (s.oneOf || s.anyOf) {
    const subs = s.oneOf || s.anyOf;
    const ok = subs.filter((sub) => validate(spec, sub, value, at).length === 0).length;
    if (s.oneOf ? ok !== 1 : ok < 1) errs.push(`${at}: matches ${ok} of the ${subs.length} alternatives`);
  }

  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => matchesType(t, value))) return [...errs, `${at}: expected ${types.join('|')}, got ${typeOf(value)}`];
  }
  if (s.const !== undefined && value !== s.const) errs.push(`${at}: expected ${JSON.stringify(s.const)}`);
  if (s.enum && !s.enum.includes(value)) errs.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(s.enum)}`);

  if (typeof value === 'string') {
    if (s.minLength !== undefined && value.length < s.minLength) errs.push(`${at}: shorter than ${s.minLength}`);
    if (s.maxLength !== undefined && value.length > s.maxLength) errs.push(`${at}: longer than ${s.maxLength}`);
    if (s.pattern && !new RegExp(s.pattern, 'u').test(value)) errs.push(`${at}: does not match /${s.pattern}/`);
    if (s.format === 'date-time' && !ISO_DATE_TIME.test(value)) errs.push(`${at}: not an ISO-8601 date-time (${value})`);
  }
  if (typeof value === 'number') {
    if (s.minimum !== undefined && value < s.minimum) errs.push(`${at}: below ${s.minimum}`);
    if (s.maximum !== undefined && value > s.maximum) errs.push(`${at}: above ${s.maximum}`);
  }
  if (Array.isArray(value)) {
    if (s.minItems !== undefined && value.length < s.minItems) errs.push(`${at}: fewer than ${s.minItems} items`);
    if (s.maxItems !== undefined && value.length > s.maxItems) errs.push(`${at}: more than ${s.maxItems} items`);
    if (s.items) value.forEach((item, i) => errs.push(...validate(spec, s.items, item, `${at}[${i}]`)));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = s.properties || {};
    for (const req of s.required || []) if (!(req in value)) errs.push(`${at}: missing required property "${req}"`);
    for (const [k, v] of Object.entries(value)) {
      if (k in props) errs.push(...validate(spec, props[k], v, `${at}.${k}`));
      else if (s.additionalProperties && typeof s.additionalProperties === 'object') errs.push(...validate(spec, s.additionalProperties, v, `${at}.${k}`));
      else if (s.additionalProperties !== true && s.properties) errs.push(`${at}: undocumented property "${k}"`);
    }
  }
  return errs;
}
