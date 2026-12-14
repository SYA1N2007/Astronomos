'use strict';

/**
 * 极小的工具输出 schema 校验器。
 *
 * 只覆盖实际会用到的 JSON Schema 子集，不引入依赖：
 * type / properties / required / additionalProperties / items / enum / oneOf。
 * 不支持的写法当成 unconstrained，不让校验器自己变成新故障源。
 */

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function matchesType(schema, value) {
  const t = schema?.type;
  if (!t) return true;
  const known = ['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'];
  if (Array.isArray(t)) return t.some((x) => matchesType({ type: x }, value));
  if (!known.includes(t)) return true;
  const actual = typeOf(value);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  if (t === 'integer') return actual === 'integer';
  return actual === t;
}

function validate(schema, value, path = 'value', errors = []) {
  if (!schema || typeof schema !== 'object') return errors;
  if (schema.enum && !schema.enum.some((x) => Object.is(x, value))) {
    errors.push(`${path}: 不在 enum 允许的值中`);
  }
  if (!matchesType(schema, value)) {
    errors.push(`${path}: 期望 ${schema.type}，实际 ${typeOf(value)}`);
    return errors;
  }
  if (schema.oneOf) {
    const ok = schema.oneOf.some((branch) => validate(branch, value, path, []).length === 0);
    if (!ok) errors.push(`${path}: 不匹配 oneOf 的任何分支`);
  }
  if (schema.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties || {};
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push(`${path}.${key}: 缺少必填字段`);
    }
    for (const [key, sub] of Object.entries(props)) {
      if (key in value) validate(sub, value[key], `${path}.${key}`, errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) errors.push(`${path}.${key}: 不允许的额外字段`);
      }
    }
  }
  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    value.forEach((item, i) => validate(schema.items, item, `${path}[${i}]`, errors));
  }
  return errors;
}

module.exports = { validateOutput: validate };
