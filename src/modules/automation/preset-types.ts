/**
 * Preset system: manifests, strongly-typed parameter schemas, sandbox
 * contracts and hand-written validators (no Node built-ins, no runtime deps).
 *
 * JSON schema dialect
 * -------------------
 * `PresetParamsSchema` is a small, strict object schema dialect:
 *   { type: "object", properties: { name: { type, description?, default?,
 *     enum?, minimum?, maximum?, minLength?, maxLength?, pattern?, items?,
 *     properties?, additionalProperties?, required? } }, required?: string[],
 *     additionalProperties?: boolean }
 * Unknown top-level keys are rejected unless `additionalProperties: true`.
 * Defaults are applied during execution, then the merged values are validated.
 */
import { AgentError, toAgentError } from '../../shared/errors.ts';
import type { SessionIdentity } from '../../ports/session.ts';

/* -------------------------------------------------------------------------- */
/* Error codes and payloads                                                   */
/* -------------------------------------------------------------------------- */

export const PRESET_ERROR_CODES = Object.freeze({
  NOT_FOUND: 'PRESET_NOT_FOUND',
  CONFLICT: 'PRESET_CONFLICT',
  INVALID: 'PRESET_INVALID',
  DISABLED: 'PRESET_DISABLED',
  READ_ONLY: 'PRESET_READ_ONLY',
  BUDGET_EXCEEDED: 'PRESET_BUDGET_EXCEEDED',
  TIMEOUT: 'PRESET_TIMEOUT',
  CANCELLED: 'PRESET_CANCELLED',
  EXECUTION_FAILED: 'PRESET_EXECUTION_FAILED',
  SANDBOX_VIOLATION: 'PRESET_SANDBOX_VIOLATION',
  UNSUPPORTED: 'PRESET_UNSUPPORTED',
  REQUIREMENTS_UNMET: 'PRESET_REQUIREMENTS_UNMET',
} as const);

export type PresetErrorCode = (typeof PRESET_ERROR_CODES)[keyof typeof PRESET_ERROR_CODES];

export interface PresetErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

/** Normalizes any thrown value into the serializable preset error shape. */
export function presetErrorPayload(
  error: unknown,
  fallbackCode: string = PRESET_ERROR_CODES.EXECUTION_FAILED,
): PresetErrorPayload {
  const normalized = toAgentError(error, fallbackCode);
  return {
    code: normalized.code,
    message: normalized.message,
    ...(normalized.details !== undefined ? { details: normalized.details } : {}),
  };
}

export function presetErrorFromPayload(payload: PresetErrorPayload): AgentError {
  return new AgentError(payload.code, payload.message, payload.details);
}

/* -------------------------------------------------------------------------- */
/* JSON values                                                                */
/* -------------------------------------------------------------------------- */

export type PresetJsonPrimitive = string | number | boolean | null;

export interface PresetJsonObject {
  readonly [key: string]: PresetJsonValue | undefined;
}

export type PresetJsonValue = PresetJsonPrimitive | readonly PresetJsonValue[] | PresetJsonObject;

export function isPresetRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/** Runtime predicate for already-parsed JSON objects. */
export function isJsonObjectValue(value: unknown): value is PresetJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isPresetJsonValue(value: unknown): value is PresetJsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (isUnknownArray(value)) return value.every((item) => isPresetJsonValue(item));
  if (isPresetRecord(value)) {
    return Object.entries(value).every(([, item]) => item !== undefined && isPresetJsonValue(item));
  }
  return false;
}

export function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (isUnknownArray(a) && isUnknownArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, index) => deepEqualJson(item, b[index]));
  }
  if (isPresetRecord(a) && isPresetRecord(b)) {
    const aKeys = Object.keys(a).filter((key) => a[key] !== undefined);
    const bKeys = Object.keys(b).filter((key) => b[key] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => b[key] !== undefined && deepEqualJson(a[key], b[key]));
  }
  return false;
}

export function clonePresetJsonValue(value: PresetJsonValue): PresetJsonValue {
  if (isUnknownArray(value)) return value.map((item) => clonePresetJsonValue(item));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, PresetJsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = clonePresetJsonValue(item);
    }
    return out;
  }
  return value;
}

export function clonePresetJsonObject(value: PresetJsonObject): PresetJsonObject {
  const out: Record<string, PresetJsonValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) out[key] = clonePresetJsonValue(item);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Parameter schema types                                                     */
/* -------------------------------------------------------------------------- */

export type PresetParamType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'json';

export type PresetParamProperties = Readonly<Record<string, PresetParamSpec>>;

export interface PresetParamSpec {
  readonly type: PresetParamType;
  readonly description?: string;
  readonly required?: boolean;
  readonly default?: PresetJsonValue;
  readonly enum?: readonly PresetJsonValue[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly items?: PresetParamSpec;
  readonly properties?: PresetParamProperties;
  readonly additionalProperties?: boolean;
}

export interface PresetParamsSchema {
  readonly type: 'object';
  readonly description?: string;
  readonly properties: PresetParamProperties;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
}

export function emptyParamsSchema(description?: string): PresetParamsSchema {
  return description === undefined
    ? { type: 'object', properties: {} }
    : { type: 'object', description, properties: {} };
}

export const PRESET_LIMITS = Object.freeze({
  maxDescriptionLength: 4000,
  maxSteps: 128,
  maxStepRepeat: 100,
  maxStepDelayMs: 600_000,
  maxSandboxSourceLength: 200_000,
  maxSandboxTimeoutMs: 600_000,
  maxSandboxSteps: 10_000,
  maxTags: 32,
  maxSchemaDepth: 32,
  maxDeclarativeExecutions: 1000,
});

/* -------------------------------------------------------------------------- */
/* Declarative pipeline types                                                 */
/* -------------------------------------------------------------------------- */

export type DeclarativeOnError = 'stop' | 'continue';

/** `true`/`false`, a template reference (`$params.x`, `!$prev.ok`) or text. */
export type PresetCondition = string | boolean;

export interface DeclarativeStepBase {
  readonly id: string;
  /** Boolean/template condition evaluated before every attempt. */
  readonly when?: PresetCondition;
  /** Number of attempts (1..100). Conditions are re-evaluated per attempt. */
  readonly repeat?: number;
  /** Abort-aware pause before every attempt (milliseconds). */
  readonly delayMs?: number;
  /** What to do when an attempt fails or returns `{ ok: false }`. */
  readonly onError?: DeclarativeOnError;
}

export interface DeclarativeToolStep extends DeclarativeStepBase {
  readonly kind?: 'tool';
  /** Public tool name, e.g. `mc_use`. Must be whitelisted by the runtime. */
  readonly tool: string;
  /** JSON arguments; strings may embed `$params`, `$config`, `$prev`, `$steps` templates. */
  readonly args?: PresetJsonObject;
}

export interface DeclarativeGroupStep extends DeclarativeStepBase {
  readonly kind: 'group';
  /** Nested steps executed in order once per group attempt. */
  readonly steps: readonly DeclarativeStep[];
}

export type DeclarativeStep = DeclarativeToolStep | DeclarativeGroupStep;

export interface DeclarativeImplementation {
  readonly kind: 'declarative';
  readonly steps: readonly DeclarativeStep[];
}

export interface SandboxImplementation {
  readonly kind: 'sandbox';
  readonly language: 'javascript';
  readonly apiVersion: 1;
  /** JavaScript function expression, arrow function, expression or IIFE. */
  readonly source: string;
  readonly timeoutMs?: number;
  readonly maxSteps?: number;
}

export type PresetImplementation = DeclarativeImplementation | SandboxImplementation;

export type PresetImplementationKind = PresetImplementation['kind'];

/* -------------------------------------------------------------------------- */
/* Manifest types                                                             */
/* -------------------------------------------------------------------------- */

export type PresetSource = 'builtin' | 'owner' | 'ai';
export type CustomPresetSource = 'owner' | 'ai';

export interface PresetItemRequirement {
  readonly name: string;
  readonly count?: number;
  readonly equipped?: boolean;
}

export interface PresetRequirements {
  readonly backends?: readonly string[];
  readonly adapters?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly items?: readonly PresetItemRequirement[];
  readonly environment?: readonly string[];
}

export interface PresetManifest {
  /** Resource id, always equal to `name` (e.g. `mc_fishing_default`). */
  readonly id: string;
  readonly name: string;
  readonly category: string;
  /** Positive revision counter, incremented by the registry on every save. */
  readonly version: number;
  readonly description: string;
  readonly paramsSchema: PresetParamsSchema;
  readonly configSchema?: PresetParamsSchema;
  readonly configDefaults?: PresetJsonObject;
  readonly implementation: PresetImplementation;
  readonly requirements?: PresetRequirements;
  readonly source: PresetSource;
  readonly owner?: string;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly tags?: readonly string[];
  readonly metadata?: PresetJsonObject;
}

/** Alias for callers that describe a preset manifest as a preset definition. */
export type PresetDefinition = PresetManifest;

/** Draft accepted by `saveCustomPreset`; registry-managed fields are optional. */
export interface PresetManifestInput {
  readonly id?: string;
  readonly name?: string;
  readonly category: string;
  readonly description: string;
  readonly version?: number;
  readonly paramsSchema?: PresetParamsSchema;
  readonly configSchema?: PresetParamsSchema;
  readonly configDefaults?: PresetJsonObject;
  readonly implementation: PresetImplementation;
  readonly requirements?: PresetRequirements;
  readonly source?: PresetSource;
  readonly owner?: string;
  readonly enabled?: boolean;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly tags?: readonly string[];
  readonly metadata?: PresetJsonObject;
}

/* -------------------------------------------------------------------------- */
/* Category (domain entry) manifest types                                     */
/* -------------------------------------------------------------------------- */

export type PresetApiDomain = 'base' | 'advanced' | 'domain' | 'helper';

export interface PresetApiDoc {
  /** Public tool name, e.g. `mc_use` (also the sandbox whitelist entry). */
  readonly name: string;
  readonly summary: string;
  readonly domain?: PresetApiDomain;
  readonly argsSchema?: PresetParamsSchema;
  readonly returns?: string;
}

export interface PresetFlowStepDoc {
  readonly title: string;
  readonly detail: string;
  readonly tools?: readonly string[];
}

export interface PresetExampleDoc {
  readonly title: string;
  readonly description: string;
  readonly code: string;
}

export interface PresetCategoryManifest {
  readonly category: string;
  /** Domain entry tool name, always `mc_<category>`. */
  readonly toolName: string;
  readonly title: string;
  readonly summary: string;
  readonly defaultFlow: readonly PresetFlowStepDoc[];
  readonly usage: readonly string[];
  readonly customGuide: readonly string[];
  readonly configSchema: PresetParamsSchema;
  readonly configDefaults: PresetJsonObject;
  readonly api: readonly PresetApiDoc[];
  readonly allowInlineScript?: boolean;
  readonly supportsBackground?: boolean;
  readonly examples?: readonly PresetExampleDoc[];
  readonly metadata?: PresetJsonObject;
}

/* -------------------------------------------------------------------------- */
/* Validation result types                                                    */
/* -------------------------------------------------------------------------- */

export type PresetValidationSeverity = 'error' | 'warning';

export interface PresetValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
  readonly severity: PresetValidationSeverity;
}

export interface PresetValidationResult {
  readonly ok: boolean;
  readonly issues: readonly PresetValidationIssue[];
}

export function formatPresetIssues(issues: readonly PresetValidationIssue[]): string {
  const errors = issues.filter((issue) => issue.severity === 'error');
  const shown = errors.length > 0 ? errors : issues;
  return shown.map((issue) => `${issue.path}: ${issue.message}`).join('; ');
}

interface IssueBag {
  readonly issues: PresetValidationIssue[];
  add(path: string, code: string, message: string): void;
}

function createIssueBag(): IssueBag {
  const issues: PresetValidationIssue[] = [];
  return {
    issues,
    add(path, code, message) {
      issues.push({ path, code, message, severity: 'error' });
    },
  };
}

function finishValidation(issues: readonly PresetValidationIssue[]): PresetValidationResult {
  return { ok: !issues.some((issue) => issue.severity === 'error'), issues: [...issues] };
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const CATEGORY_PATTERN = /^[a-z][a-z0-9_]*$/;
const TOOL_NAME_PATTERN = /^mc_[a-z][a-z0-9_]*$/;
const PARAM_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const STEP_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const SUFFIX_PATTERN = /^[a-z0-9][a-z0-9_]*$/;
const PARAM_TYPES: ReadonlySet<string> = new Set<string>(['string', 'number', 'integer', 'boolean', 'object', 'array', 'json']);

export function isPresetCategoryName(value: string): boolean {
  return CATEGORY_PATTERN.test(value);
}

export function isPublicToolName(value: string): boolean {
  return TOOL_NAME_PATTERN.test(value);
}

/** Preset ids are `mc_<category>_<suffix>` (e.g. `mc_fishing_1`). */
export function isValidPresetIdForCategory(id: string, category: string): boolean {
  const prefix = `mc_${category}_`;
  return id.startsWith(prefix) && SUFFIX_PATTERN.test(id.slice(prefix.length));
}

/* -------------------------------------------------------------------------- */
/* JSON parsing helpers                                                       */
/* -------------------------------------------------------------------------- */

function parseJsonValue(
  value: unknown,
  path: string,
  bag: IssueBag,
  depth = 0,
  ancestors: Set<object> = new Set<object>(),
): PresetJsonValue | undefined {
  if (depth > PRESET_LIMITS.maxSchemaDepth) {
    bag.add(path, 'SCHEMA_TOO_DEEP', `Nesting exceeds ${PRESET_LIMITS.maxSchemaDepth} levels.`);
    return undefined;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;
    bag.add(path, 'INVALID_JSON', 'Numbers must be finite.');
    return undefined;
  }
  if (isUnknownArray(value)) {
    if (ancestors.has(value)) {
      bag.add(path, 'INVALID_JSON', 'Cyclic values are not JSON-serializable.');
      return undefined;
    }
    ancestors.add(value);
    const out: PresetJsonValue[] = [];
    let ok = true;
    for (let index = 0; index < value.length; index += 1) {
      const parsed = parseJsonValue(value[index], `${path}[${index}]`, bag, depth + 1, ancestors);
      if (parsed === undefined) ok = false;
      else out.push(parsed);
    }
    ancestors.delete(value);
    return ok ? out : undefined;
  }
  if (isPresetRecord(value)) {
    if (ancestors.has(value)) {
      bag.add(path, 'INVALID_JSON', 'Cyclic values are not JSON-serializable.');
      return undefined;
    }
    ancestors.add(value);
    const out: Record<string, PresetJsonValue> = {};
    let ok = true;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) {
        bag.add(`${path}.${key}`, 'INVALID_JSON', 'undefined is not a JSON value.');
        ok = false;
        continue;
      }
      const parsed = parseJsonValue(item, `${path}.${key}`, bag, depth + 1, ancestors);
      if (parsed === undefined) ok = false;
      else out[key] = parsed;
    }
    ancestors.delete(value);
    return ok ? out : undefined;
  }
  bag.add(path, 'INVALID_JSON', 'Value must be JSON-serializable (null, boolean, finite number, string, array or plain object).');
  return undefined;
}

function parseJsonObject(value: unknown, path: string, bag: IssueBag): PresetJsonObject | undefined {
  const parsed = parseJsonValue(value, path, bag);
  if (parsed === undefined) return undefined;
  if (!isJsonObjectValue(parsed)) {
    bag.add(path, 'INVALID_TYPE', 'Expected a JSON object.');
    return undefined;
  }
  return parsed;
}

function readOptionalString(record: Record<string, unknown>, key: string, path: string, bag: IssueBag): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  bag.add(path, 'INVALID_TYPE', 'Expected a string.');
  return undefined;
}

function readOptionalBoolean(record: Record<string, unknown>, key: string, path: string, bag: IssueBag): boolean | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  bag.add(path, 'INVALID_TYPE', 'Expected a boolean.');
  return undefined;
}

function readOptionalFiniteNumber(record: Record<string, unknown>, key: string, path: string, bag: IssueBag): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (isFiniteNumber(value)) return value;
  bag.add(path, 'INVALID_TYPE', 'Expected a finite number.');
  return undefined;
}

function readOptionalNonNegativeInteger(
  record: Record<string, unknown>,
  key: string,
  path: string,
  bag: IssueBag,
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  bag.add(path, 'INVALID_TYPE', 'Expected a non-negative integer.');
  return undefined;
}

function isValidRegExp(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Schema parsing / value validation                                          */
/* -------------------------------------------------------------------------- */

function isPresetParamType(value: unknown): value is PresetParamType {
  return typeof value === 'string' && PARAM_TYPES.has(value);
}

function parseParamSpec(value: unknown, path: string, bag: IssueBag, depth: number): PresetParamSpec | null {
  if (depth > PRESET_LIMITS.maxSchemaDepth) {
    bag.add(path, 'SCHEMA_TOO_DEEP', `Schema nesting exceeds ${PRESET_LIMITS.maxSchemaDepth} levels.`);
    return null;
  }
  if (!isPresetRecord(value)) {
    bag.add(path, 'INVALID_SCHEMA', 'Parameter spec must be a plain object.');
    return null;
  }
  const type = value['type'];
  if (!isPresetParamType(type)) {
    bag.add(`${path}.type`, 'INVALID_PARAM_TYPE', 'Expected one of: string, number, integer, boolean, object, array, json.');
    return null;
  }

  const description = readOptionalString(value, 'description', `${path}.description`, bag);
  const required = readOptionalBoolean(value, 'required', `${path}.required`, bag);
  const minimum = readOptionalFiniteNumber(value, 'minimum', `${path}.minimum`, bag);
  const maximum = readOptionalFiniteNumber(value, 'maximum', `${path}.maximum`, bag);
  const minLength = readOptionalNonNegativeInteger(value, 'minLength', `${path}.minLength`, bag);
  const maxLength = readOptionalNonNegativeInteger(value, 'maxLength', `${path}.maxLength`, bag);
  const additionalProperties = readOptionalBoolean(value, 'additionalProperties', `${path}.additionalProperties`, bag);
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    bag.add(path, 'INVALID_RANGE', 'minimum must not exceed maximum.');
  }
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
    bag.add(path, 'INVALID_RANGE', 'minLength must not exceed maxLength.');
  }

  let pattern: string | undefined;
  if (value['pattern'] !== undefined) {
    const rawPattern = value['pattern'];
    if (typeof rawPattern !== 'string') bag.add(`${path}.pattern`, 'INVALID_TYPE', 'Expected a string regular expression.');
    else if (!isValidRegExp(rawPattern)) bag.add(`${path}.pattern`, 'INVALID_PATTERN', 'pattern is not a valid regular expression.');
    else pattern = rawPattern;
  }

  let enumValues: PresetJsonValue[] | undefined;
  if (value['enum'] !== undefined) {
    const rawEnum = value['enum'];
    if (!isUnknownArray(rawEnum) || rawEnum.length === 0) {
      bag.add(`${path}.enum`, 'INVALID_ENUM', 'enum must be a non-empty array.');
    } else {
      const parsedValues: PresetJsonValue[] = [];
      let allParsed = true;
      for (let index = 0; index < rawEnum.length; index += 1) {
        const parsed = parseJsonValue(rawEnum[index], `${path}.enum[${index}]`, bag, depth + 1);
        if (parsed === undefined) allParsed = false;
        else parsedValues.push(parsed);
      }
      if (allParsed) enumValues = parsedValues;
    }
  }

  let items: PresetParamSpec | undefined;
  if (value['items'] !== undefined) {
    const parsed = parseParamSpec(value['items'], `${path}.items`, bag, depth + 1);
    if (parsed !== null) items = parsed;
  }

  let properties: PresetParamProperties | undefined;
  if (value['properties'] !== undefined) {
    const rawProperties = value['properties'];
    if (!isPresetRecord(rawProperties)) {
      bag.add(`${path}.properties`, 'INVALID_SCHEMA', 'properties must be a plain object.');
    } else {
      const parsedProperties: Record<string, PresetParamSpec> = {};
      for (const [key, spec] of Object.entries(rawProperties)) {
        const parsed = parseParamSpec(spec, `${path}.properties.${key}`, bag, depth + 1);
        if (parsed !== null) parsedProperties[key] = parsed;
      }
      properties = parsedProperties;
    }
  }

  const spec: PresetParamSpec = {
    type,
    ...(description !== undefined ? { description } : {}),
    ...(required !== undefined ? { required } : {}),
    ...(enumValues !== undefined ? { enum: enumValues } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(pattern !== undefined ? { pattern } : {}),
    ...(items !== undefined ? { items } : {}),
    ...(properties !== undefined ? { properties } : {}),
    ...(additionalProperties !== undefined ? { additionalProperties } : {}),
  };

  if (value['default'] !== undefined) {
    const defaultPath = `${path}.default`;
    const parsedDefault = parseJsonValue(value['default'], defaultPath, bag, depth + 1);
    if (parsedDefault !== undefined) {
      const before = bag.issues.length;
      validateSpecValue(spec, parsedDefault, defaultPath, bag, depth + 1);
      if (bag.issues.length === before) return { ...spec, default: parsedDefault };
    }
  }
  return spec;
}

function parseParamsSchema(value: unknown, path: string, bag: IssueBag): PresetParamsSchema | null {
  if (!isPresetRecord(value)) {
    bag.add(path, 'INVALID_SCHEMA', 'Schema must be a plain object.');
    return null;
  }
  const rawType = value['type'];
  if (rawType !== 'object') {
    bag.add(`${path}.type`, 'INVALID_SCHEMA_TYPE', 'Top-level schema type must be "object".');
  }
  const description = readOptionalString(value, 'description', `${path}.description`, bag);
  const rawProperties = value['properties'];
  const properties: Record<string, PresetParamSpec> = {};
  let propertiesUsable = false;
  if (rawProperties === undefined) {
    bag.add(`${path}.properties`, 'MISSING_PROPERTIES', 'Schema requires a properties object.');
  } else if (!isPresetRecord(rawProperties)) {
    bag.add(`${path}.properties`, 'INVALID_SCHEMA', 'properties must be a plain object.');
  } else {
    propertiesUsable = true;
    for (const [key, spec] of Object.entries(rawProperties)) {
      if (!PARAM_NAME_PATTERN.test(key)) {
        bag.add(`${path}.properties.${key}`, 'INVALID_PARAM_NAME', 'Parameter names must start with a letter or underscore and contain only letters, digits, "_" or "-".');
      }
      const parsed = parseParamSpec(spec, `${path}.properties.${key}`, bag, 1);
      if (parsed !== null) properties[key] = parsed;
    }
  }

  let required: string[] | undefined;
  if (value['required'] !== undefined) {
    const rawRequired = value['required'];
    if (!isUnknownArray(rawRequired)) {
      bag.add(`${path}.required`, 'INVALID_TYPE', 'required must be an array of property names.');
    } else {
      const names: string[] = [];
      const seen = new Set<string>();
      for (let index = 0; index < rawRequired.length; index += 1) {
        const name = rawRequired[index];
        if (!isNonEmptyString(name)) {
          bag.add(`${path}.required[${index}]`, 'INVALID_TYPE', 'Required property names must be non-empty strings.');
          continue;
        }
        if (seen.has(name)) {
          bag.add(`${path}.required[${index}]`, 'DUPLICATE_REQUIRED', `Property "${name}" is listed more than once.`);
          continue;
        }
        seen.add(name);
        names.push(name);
        if (!isPresetRecord(rawProperties) || !hasOwn(rawProperties, name)) {
          bag.add(`${path}.required[${index}]`, 'UNKNOWN_REQUIRED', `Required property "${name}" is not declared in properties.`);
        }
      }
      required = names;
    }
  }

  const additionalProperties = readOptionalBoolean(value, 'additionalProperties', `${path}.additionalProperties`, bag);
  if (rawType !== 'object' || !propertiesUsable) return null;
  return {
    type: 'object',
    ...(description !== undefined ? { description } : {}),
    properties,
    ...(required !== undefined ? { required } : {}),
    ...(additionalProperties !== undefined ? { additionalProperties } : {}),
  };
}

function validateSpecValue(spec: PresetParamSpec, value: unknown, path: string, bag: IssueBag, depth: number): void {
  if (depth > PRESET_LIMITS.maxSchemaDepth) {
    bag.add(path, 'VALUE_TOO_DEEP', `Value nesting exceeds ${PRESET_LIMITS.maxSchemaDepth} levels.`);
    return;
  }
  switch (spec.type) {
    case 'string': {
      if (typeof value !== 'string') {
        bag.add(path, 'INVALID_TYPE', 'Expected a string.');
        break;
      }
      if (spec.minLength !== undefined && value.length < spec.minLength) {
        bag.add(path, 'TOO_SHORT', `String must be at least ${spec.minLength} character(s) long.`);
      }
      if (spec.maxLength !== undefined && value.length > spec.maxLength) {
        bag.add(path, 'TOO_LONG', `String must be at most ${spec.maxLength} character(s) long.`);
      }
      if (spec.pattern !== undefined) {
        try {
          if (!new RegExp(spec.pattern).test(value)) {
            bag.add(path, 'PATTERN_MISMATCH', `String does not match pattern ${spec.pattern}.`);
          }
        } catch {
          bag.add(path, 'INVALID_PATTERN', 'Schema pattern is not a valid regular expression.');
        }
      }
      break;
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value) || (spec.type === 'integer' && !Number.isInteger(value))) {
        bag.add(path, 'INVALID_TYPE', spec.type === 'integer' ? 'Expected an integer.' : 'Expected a finite number.');
        break;
      }
      if (spec.minimum !== undefined && value < spec.minimum) {
        bag.add(path, 'TOO_SMALL', `Value must be >= ${spec.minimum}.`);
      }
      if (spec.maximum !== undefined && value > spec.maximum) {
        bag.add(path, 'TOO_LARGE', `Value must be <= ${spec.maximum}.`);
      }
      break;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') bag.add(path, 'INVALID_TYPE', 'Expected a boolean.');
      break;
    }
    case 'array': {
      if (!isUnknownArray(value)) {
        bag.add(path, 'INVALID_TYPE', 'Expected an array.');
        break;
      }
      if (spec.minLength !== undefined && value.length < spec.minLength) {
        bag.add(path, 'TOO_SHORT', `Array must contain at least ${spec.minLength} item(s).`);
      }
      if (spec.maxLength !== undefined && value.length > spec.maxLength) {
        bag.add(path, 'TOO_LONG', `Array must contain at most ${spec.maxLength} item(s).`);
      }
      if (spec.items !== undefined) {
        for (let index = 0; index < value.length; index += 1) {
          validateSpecValue(spec.items, value[index], `${path}[${index}]`, bag, depth + 1);
        }
      }
      break;
    }
    case 'object': {
      if (!isPresetRecord(value)) {
        bag.add(path, 'INVALID_TYPE', 'Expected an object.');
        break;
      }
      if (spec.properties === undefined) {
        const before = bag.issues.length;
        parseJsonValue(value, path, bag, depth);
        // parseJsonValue already reports precise JSON issues; nothing else to check.
        if (bag.issues.length > before) break;
      } else {
        for (const [key, propSpec] of Object.entries(spec.properties)) {
          const propValue = value[key];
          if (propValue === undefined) {
            if (propSpec.required === true) bag.add(`${path}.${key}`, 'MISSING_REQUIRED', `Missing required property "${key}".`);
            continue;
          }
          validateSpecValue(propSpec, propValue, `${path}.${key}`, bag, depth + 1);
        }
        if (spec.additionalProperties !== true) {
          for (const key of Object.keys(value)) {
            if (value[key] === undefined) continue;
            if (!hasOwn(spec.properties, key)) {
              bag.add(`${path}.${key}`, 'UNKNOWN_PROPERTY', `Unknown property "${key}".`);
            }
          }
        }
      }
      break;
    }
    case 'json': {
      parseJsonValue(value, path, bag, depth);
      break;
    }
  }
  if (spec.enum !== undefined && !spec.enum.some((allowed) => deepEqualJson(allowed, value))) {
    bag.add(path, 'ENUM_MISMATCH', `Value must be one of: ${spec.enum.map((allowed) => JSON.stringify(allowed)).join(', ')}.`);
  }
}

export interface PresetSchemaValidationOptions {
  readonly path?: string;
  /** Skip required checks at the top level (used for partial config defaults). */
  readonly partial?: boolean;
}

/** Validates a value (normally an object) against a sanitized schema. */
export function validateSchemaValues(
  schema: PresetParamsSchema,
  value: unknown,
  options: PresetSchemaValidationOptions = {},
): PresetValidationResult {
  const bag = createIssueBag();
  const path = options.path ?? 'value';
  if (options.partial === true && (value === undefined || value === null)) {
    return finishValidation(bag.issues);
  }
  if (!isPresetRecord(value)) {
    bag.add(path, 'INVALID_TYPE', 'Expected an object.');
    return finishValidation(bag.issues);
  }
  for (const [key, spec] of Object.entries(schema.properties)) {
    const specValue = value[key];
    const required = schema.required?.includes(key) === true || spec.required === true;
    if (specValue === undefined) {
      if (required && options.partial !== true) {
        bag.add(`${path}.${key}`, 'MISSING_REQUIRED', `Missing required parameter "${key}".`);
      }
      continue;
    }
    validateSpecValue(spec, specValue, `${path}.${key}`, bag, 0);
  }
  if (schema.additionalProperties !== true) {
    for (const key of Object.keys(value)) {
      if (value[key] === undefined) continue;
      if (!hasOwn(schema.properties, key)) {
        bag.add(`${path}.${key}`, 'UNKNOWN_PROPERTY', `Unknown parameter "${key}".`);
      }
    }
  }
  return finishValidation(bag.issues);
}

function applySpecDefaults(spec: PresetParamSpec, value: unknown): unknown {
  if (spec.type === 'object' && spec.properties !== undefined && isPresetRecord(value)) {
    const out: Record<string, unknown> = { ...value };
    for (const [key, propSpec] of Object.entries(spec.properties)) {
      const propValue = out[key];
      if (propValue === undefined) {
        if (propSpec.default !== undefined) out[key] = clonePresetJsonValue(propSpec.default);
      } else {
        out[key] = applySpecDefaults(propSpec, propValue);
      }
    }
    return out;
  }
  if (spec.type === 'array' && spec.items !== undefined && isUnknownArray(value)) {
    const itemSpec = spec.items;
    return value.map((item) => applySpecDefaults(itemSpec, item));
  }
  return value;
}

/** Returns a new object with schema defaults filled in (input is not mutated). */
export function applySchemaDefaults(schema: PresetParamsSchema, input?: unknown): Record<string, unknown> {
  const base: Record<string, unknown> = isPresetRecord(input) ? { ...input } : {};
  for (const [key, spec] of Object.entries(schema.properties)) {
    const value = base[key];
    if (value === undefined) {
      if (spec.default !== undefined) base[key] = clonePresetJsonValue(spec.default);
    } else {
      base[key] = applySpecDefaults(spec, value);
    }
  }
  return base;
}

export interface ResolvedSchemaValues {
  readonly values: Record<string, unknown>;
  readonly validation: PresetValidationResult;
}

/** Applies defaults, then validates; non-object inputs are rejected. */
export function resolveSchemaValues(
  schema: PresetParamsSchema,
  input: unknown,
  options: PresetSchemaValidationOptions = {},
): ResolvedSchemaValues {
  const path = options.path ?? 'value';
  if (input !== undefined && input !== null && !isPresetRecord(input)) {
    return {
      values: {},
      validation: {
        ok: false,
        issues: [{ path, code: 'INVALID_TYPE', message: 'Expected an object.', severity: 'error' }],
      },
    };
  }
  const merged = applySchemaDefaults(schema, input ?? {});
  const validation = validateSchemaValues(schema, merged, { ...options, path });
  return { values: merged, validation };
}

/* -------------------------------------------------------------------------- */
/* Implementation parsing                                                     */
/* -------------------------------------------------------------------------- */

function parseStep(
  value: unknown,
  path: string,
  bag: IssueBag,
  ids: Set<string>,
  depth: number,
): DeclarativeStep | null {
  if (!isPresetRecord(value)) {
    bag.add(path, 'INVALID_STEP', 'Step must be a plain object.');
    return null;
  }
  let valid = true;

  let id: string | undefined;
  const rawId = value['id'];
  if (!isNonEmptyString(rawId) || !STEP_ID_PATTERN.test(rawId)) {
    bag.add(`${path}.id`, 'INVALID_STEP_ID', 'Step id must be a non-empty identifier (letters, digits, "_" or "-").');
    valid = false;
  } else {
    id = rawId;
    if (ids.has(id)) {
      bag.add(`${path}.id`, 'DUPLICATE_STEP_ID', `Step id "${id}" is already used in this preset.`);
      valid = false;
    }
    ids.add(id);
  }

  let when: PresetCondition | undefined;
  if (value['when'] !== undefined) {
    const rawWhen = value['when'];
    if (typeof rawWhen === 'boolean') when = rawWhen;
    else if (isNonEmptyString(rawWhen)) when = rawWhen;
    else {
      bag.add(`${path}.when`, 'INVALID_CONDITION', 'when must be a boolean or a non-empty template string.');
      valid = false;
    }
  }

  let repeat: number | undefined;
  if (value['repeat'] !== undefined) {
    const rawRepeat = value['repeat'];
    if (typeof rawRepeat === 'number' && Number.isInteger(rawRepeat) && rawRepeat >= 1 && rawRepeat <= PRESET_LIMITS.maxStepRepeat) {
      repeat = rawRepeat;
    } else {
      bag.add(`${path}.repeat`, 'INVALID_REPEAT', `repeat must be an integer between 1 and ${PRESET_LIMITS.maxStepRepeat}.`);
      valid = false;
    }
  }

  let delayMs: number | undefined;
  if (value['delayMs'] !== undefined) {
    const rawDelay = value['delayMs'];
    if (typeof rawDelay === 'number' && Number.isInteger(rawDelay) && rawDelay >= 0 && rawDelay <= PRESET_LIMITS.maxStepDelayMs) {
      delayMs = rawDelay;
    } else {
      bag.add(`${path}.delayMs`, 'INVALID_DELAY', `delayMs must be an integer between 0 and ${PRESET_LIMITS.maxStepDelayMs}.`);
      valid = false;
    }
  }

  let onError: DeclarativeOnError | undefined;
  if (value['onError'] !== undefined) {
    const rawOnError = value['onError'];
    if (rawOnError === 'stop' || rawOnError === 'continue') onError = rawOnError;
    else {
      bag.add(`${path}.onError`, 'INVALID_ON_ERROR', 'onError must be "stop" or "continue".');
      valid = false;
    }
  }

  const rawKind = value['kind'];
  let kind: 'tool' | 'group' | undefined;
  if (rawKind !== undefined) {
    if (rawKind === 'tool' || rawKind === 'group') kind = rawKind;
    else {
      bag.add(`${path}.kind`, 'INVALID_STEP_KIND', 'Step kind must be "tool" or "group".');
      valid = false;
    }
  }

  const isGroup = kind === 'group' || (kind === undefined && value['steps'] !== undefined && value['tool'] === undefined);
  if (isGroup) {
    if (value['tool'] !== undefined || value['args'] !== undefined) {
      bag.add(path, 'INVALID_GROUP_STEP', 'Group steps must not declare "tool" or "args".');
      valid = false;
    }
    const nested = parseStepList(value['steps'], `${path}.steps`, bag, ids, depth + 1);
    if (id === undefined || !valid || nested === null) return null;
    return {
      kind: 'group',
      id,
      steps: nested,
      ...(when !== undefined ? { when } : {}),
      ...(repeat !== undefined ? { repeat } : {}),
      ...(delayMs !== undefined ? { delayMs } : {}),
      ...(onError !== undefined ? { onError } : {}),
    };
  }

  const rawTool = value['tool'];
  let tool: string | undefined;
  if (!isNonEmptyString(rawTool) || !TOOL_NAME_PATTERN.test(rawTool)) {
    bag.add(`${path}.tool`, 'INVALID_TOOL_NAME', 'Tool steps require a public tool name such as "mc_use".');
    valid = false;
  } else {
    tool = rawTool;
  }

  let args: PresetJsonObject | undefined;
  if (value['args'] !== undefined) {
    const rawArgs = value['args'];
    if (!isPresetRecord(rawArgs)) {
      bag.add(`${path}.args`, 'INVALID_ARGS', 'Step args must be a plain JSON object.');
      valid = false;
    } else {
      const parsedArgs = parseJsonObject(rawArgs, `${path}.args`, bag);
      if (parsedArgs === undefined) valid = false;
      else args = parsedArgs;
    }
  }

  if (id === undefined || tool === undefined || !valid) return null;
  return {
    id,
    tool,
    ...(args !== undefined ? { args } : {}),
    ...(when !== undefined ? { when } : {}),
    ...(repeat !== undefined ? { repeat } : {}),
    ...(delayMs !== undefined ? { delayMs } : {}),
    ...(onError !== undefined ? { onError } : {}),
  };
}

function parseStepList(
  value: unknown,
  path: string,
  bag: IssueBag,
  ids: Set<string>,
  depth: number,
): readonly DeclarativeStep[] | null {
  if (depth > PRESET_LIMITS.maxSchemaDepth) {
    bag.add(path, 'SCHEMA_TOO_DEEP', 'Group step nesting is too deep.');
    return null;
  }
  if (!isUnknownArray(value) || value.length === 0) {
    bag.add(path, 'INVALID_STEPS', 'steps must be a non-empty array.');
    return null;
  }
  if (value.length > PRESET_LIMITS.maxSteps) {
    bag.add(path, 'TOO_MANY_STEPS', `A step list may contain at most ${PRESET_LIMITS.maxSteps} steps.`);
    return null;
  }
  const steps: DeclarativeStep[] = [];
  let ok = true;
  for (let index = 0; index < value.length; index += 1) {
    const parsed = parseStep(value[index], `${path}[${index}]`, bag, ids, depth);
    if (parsed === null) ok = false;
    else steps.push(parsed);
  }
  return ok ? steps : null;
}

function parseImplementation(value: unknown, path: string, bag: IssueBag): PresetImplementation | null {
  if (!isPresetRecord(value)) {
    bag.add(path, 'INVALID_IMPLEMENTATION', 'implementation must be a plain object.');
    return null;
  }
  const kind = value['kind'];
  if (kind === 'declarative') {
    const steps = parseStepList(value['steps'], `${path}.steps`, bag, new Set<string>(), 0);
    if (steps === null) return null;
    return { kind: 'declarative', steps };
  }
  if (kind === 'sandbox') {
    let valid = true;
    if (value['language'] !== 'javascript') {
      bag.add(`${path}.language`, 'UNSUPPORTED_LANGUAGE', 'Sandbox presets must use language "javascript".');
      valid = false;
    }
    if (value['apiVersion'] !== 1) {
      bag.add(`${path}.apiVersion`, 'UNSUPPORTED_API_VERSION', 'Sandbox presets must use apiVersion 1.');
      valid = false;
    }
    const source = value['source'];
    if (!isNonEmptyString(source)) {
      bag.add(`${path}.source`, 'MISSING_SOURCE', 'Sandbox source must be a non-empty string.');
      valid = false;
    } else if (source.length > PRESET_LIMITS.maxSandboxSourceLength) {
      bag.add(`${path}.source`, 'SOURCE_TOO_LONG', `Sandbox source exceeds ${PRESET_LIMITS.maxSandboxSourceLength} characters.`);
      valid = false;
    }
    let timeoutMs: number | undefined;
    if (value['timeoutMs'] !== undefined) {
      const rawTimeout = value['timeoutMs'];
      if (typeof rawTimeout === 'number' && Number.isInteger(rawTimeout) && rawTimeout >= 1 && rawTimeout <= PRESET_LIMITS.maxSandboxTimeoutMs) {
        timeoutMs = rawTimeout;
      } else {
        bag.add(`${path}.timeoutMs`, 'INVALID_TIMEOUT', `timeoutMs must be an integer between 1 and ${PRESET_LIMITS.maxSandboxTimeoutMs}.`);
        valid = false;
      }
    }
    let maxSteps: number | undefined;
    if (value['maxSteps'] !== undefined) {
      const rawMaxSteps = value['maxSteps'];
      if (typeof rawMaxSteps === 'number' && Number.isInteger(rawMaxSteps) && rawMaxSteps >= 1 && rawMaxSteps <= PRESET_LIMITS.maxSandboxSteps) {
        maxSteps = rawMaxSteps;
      } else {
        bag.add(`${path}.maxSteps`, 'INVALID_MAX_STEPS', `maxSteps must be an integer between 1 and ${PRESET_LIMITS.maxSandboxSteps}.`);
        valid = false;
      }
    }
    if (!valid || typeof source !== 'string') return null;
    return {
      kind: 'sandbox',
      language: 'javascript',
      apiVersion: 1,
      source,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
    };
  }
  bag.add(`${path}.kind`, 'INVALID_IMPLEMENTATION_KIND', 'implementation.kind must be "declarative" or "sandbox".');
  return null;
}

/* -------------------------------------------------------------------------- */
/* Requirements parsing                                                       */
/* -------------------------------------------------------------------------- */

function parseStringList(value: unknown, path: string, bag: IssueBag): string[] | undefined {
  if (!isUnknownArray(value)) {
    bag.add(path, 'INVALID_TYPE', 'Expected an array of non-empty strings.');
    return undefined;
  }
  const out: string[] = [];
  let ok = true;
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (isNonEmptyString(item)) out.push(item.trim());
    else {
      bag.add(`${path}[${index}]`, 'INVALID_TYPE', 'Expected a non-empty string.');
      ok = false;
    }
  }
  return ok ? out : undefined;
}

function parseRequirements(value: unknown, path: string, bag: IssueBag): PresetRequirements | undefined {
  if (!isPresetRecord(value)) {
    bag.add(path, 'INVALID_REQUIREMENTS', 'requirements must be a plain object.');
    return undefined;
  }
  let valid = true;
  const backends = value['backends'] !== undefined ? parseStringList(value['backends'], `${path}.backends`, bag) : undefined;
  if (value['backends'] !== undefined && backends === undefined) valid = false;
  const adapters = value['adapters'] !== undefined ? parseStringList(value['adapters'], `${path}.adapters`, bag) : undefined;
  if (value['adapters'] !== undefined && adapters === undefined) valid = false;
  const capabilities = value['capabilities'] !== undefined ? parseStringList(value['capabilities'], `${path}.capabilities`, bag) : undefined;
  if (value['capabilities'] !== undefined && capabilities === undefined) valid = false;
  const environment = value['environment'] !== undefined ? parseStringList(value['environment'], `${path}.environment`, bag) : undefined;
  if (value['environment'] !== undefined && environment === undefined) valid = false;

  let items: PresetItemRequirement[] | undefined;
  if (value['items'] !== undefined) {
    const rawItems = value['items'];
    if (!isUnknownArray(rawItems)) {
      bag.add(`${path}.items`, 'INVALID_TYPE', 'items must be an array.');
      valid = false;
    } else {
      const parsedItems: PresetItemRequirement[] = [];
      let itemsOk = true;
      for (let index = 0; index < rawItems.length; index += 1) {
        const rawItem = rawItems[index];
        const itemPath = `${path}.items[${index}]`;
        if (!isPresetRecord(rawItem) || !isNonEmptyString(rawItem['name'])) {
          bag.add(itemPath, 'INVALID_ITEM_REQUIREMENT', 'Item requirements need a non-empty name.');
          itemsOk = false;
          continue;
        }
        let count: number | undefined;
        if (rawItem['count'] !== undefined) {
          const rawCount = rawItem['count'];
          if (typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount >= 1) count = rawCount;
          else {
            bag.add(`${itemPath}.count`, 'INVALID_TYPE', 'count must be a positive integer.');
            itemsOk = false;
          }
        }
        let equipped: boolean | undefined;
        if (rawItem['equipped'] !== undefined) {
          const rawEquipped = rawItem['equipped'];
          if (typeof rawEquipped === 'boolean') equipped = rawEquipped;
          else {
            bag.add(`${itemPath}.equipped`, 'INVALID_TYPE', 'equipped must be a boolean.');
            itemsOk = false;
          }
        }
        parsedItems.push({
          name: rawItem['name'].trim(),
          ...(count !== undefined ? { count } : {}),
          ...(equipped !== undefined ? { equipped } : {}),
        });
      }
      if (itemsOk) items = parsedItems;
      else valid = false;
    }
  }

  if (!valid) return undefined;
  return {
    ...(backends !== undefined ? { backends } : {}),
    ...(adapters !== undefined ? { adapters } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(items !== undefined ? { items } : {}),
    ...(environment !== undefined ? { environment } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Manifest validation                                                        */
/* -------------------------------------------------------------------------- */

export interface PresetManifestValidationOptions {
  /** Built-ins may use `source: "builtin"`; custom saves pass `false`. */
  readonly allowBuiltinSource?: boolean;
  /** Rejects presets whose category differs (domain-entry writes). */
  readonly expectedCategory?: string;
}

export interface ParsedPresetManifest {
  readonly manifest: PresetManifest | null;
  readonly issues: readonly PresetValidationIssue[];
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Date.parse(value));
}

/**
 * Validates and sanitizes a complete manifest (unknown fields are dropped).
 * Optional manifest fields with invalid values produce errors, never partial
 * acceptance. Cross-field invariants include `id === name`, the category
 * prefix of the id, and unique step ids.
 */
export function parsePresetManifest(
  input: unknown,
  options: PresetManifestValidationOptions = {},
): ParsedPresetManifest {
  const bag = createIssueBag();
  if (!isPresetRecord(input)) {
    bag.add('$', 'INVALID_MANIFEST', 'Preset manifest must be a plain object.');
    return { manifest: null, issues: bag.issues };
  }
  const allowBuiltinSource = options.allowBuiltinSource !== false;

  const rawId = input['id'];
  const rawName = input['name'];
  let id: string | undefined;
  let name: string | undefined;
  if (!isNonEmptyString(rawId)) bag.add('id', 'INVALID_ID', 'id must be a non-empty string.');
  else id = rawId.trim();
  if (!isNonEmptyString(rawName)) bag.add('name', 'INVALID_NAME', 'name must be a non-empty string.');
  else name = rawName.trim();
  if (id !== undefined && name !== undefined && id !== name) {
    bag.add('id', 'ID_NAME_MISMATCH', 'id and name must be identical.');
  }

  let category: string | undefined;
  const rawCategory = input['category'];
  if (!isNonEmptyString(rawCategory) || !CATEGORY_PATTERN.test(rawCategory)) {
    bag.add('category', 'INVALID_CATEGORY', 'category must match ^[a-z][a-z0-9_]*$ (for example "fishing").');
  } else {
    category = rawCategory;
    if (options.expectedCategory !== undefined && category !== options.expectedCategory) {
      bag.add('category', 'CATEGORY_MISMATCH', `Preset category "${category}" does not match the domain category "${options.expectedCategory}".`);
    }
  }
  if (name !== undefined && category !== undefined && !isValidPresetIdForCategory(name, category)) {
    bag.add('name', 'INVALID_PRESET_ID', `Preset name must look like "mc_${category}_<suffix>" (letters/digits/underscores, e.g. mc_${category}_1).`);
  }

  let version: number | undefined;
  const rawVersion = input['version'];
  if (typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion >= 1) version = rawVersion;
  else bag.add('version', 'INVALID_VERSION', 'version must be a positive integer.');

  let description: string | undefined;
  const rawDescription = input['description'];
  if (!isNonEmptyString(rawDescription)) {
    bag.add('description', 'INVALID_DESCRIPTION', 'description must be a non-empty string.');
  } else if (rawDescription.length > PRESET_LIMITS.maxDescriptionLength) {
    bag.add('description', 'DESCRIPTION_TOO_LONG', `description must be at most ${PRESET_LIMITS.maxDescriptionLength} characters long.`);
  } else {
    description = rawDescription;
  }

  let paramsSchema: PresetParamsSchema | undefined;
  if (input['paramsSchema'] === undefined) bag.add('paramsSchema', 'MISSING_PARAMS_SCHEMA', 'paramsSchema is required (use { type: "object", properties: {} } for no parameters).');
  else {
    const parsed = parseParamsSchema(input['paramsSchema'], 'paramsSchema', bag);
    if (parsed !== null) paramsSchema = parsed;
  }

  let configSchema: PresetParamsSchema | undefined;
  if (input['configSchema'] !== undefined) {
    const parsed = parseParamsSchema(input['configSchema'], 'configSchema', bag);
    if (parsed !== null) configSchema = parsed;
  }

  let configDefaults: PresetJsonObject | undefined;
  if (input['configDefaults'] !== undefined) {
    configDefaults = parseJsonObject(input['configDefaults'], 'configDefaults', bag);
    if (configDefaults !== undefined && configSchema !== undefined) {
      const check = validateSchemaValues(configSchema, configDefaults, { path: 'configDefaults', partial: true });
      pushIssues(bag, check.issues);
    }
  }

  let implementation: PresetImplementation | undefined;
  if (input['implementation'] === undefined) bag.add('implementation', 'MISSING_IMPLEMENTATION', 'implementation is required.');
  else {
    const parsed = parseImplementation(input['implementation'], 'implementation', bag);
    if (parsed !== null) implementation = parsed;
  }

  let requirements: PresetRequirements | undefined;
  if (input['requirements'] !== undefined) {
    requirements = parseRequirements(input['requirements'], 'requirements', bag);
  }

  let source: PresetSource | undefined;
  const rawSource = input['source'];
  if (rawSource === 'builtin' || rawSource === 'owner' || rawSource === 'ai') {
    if (rawSource === 'builtin' && !allowBuiltinSource) {
      bag.add('source', 'SOURCE_NOT_ALLOWED', 'Custom presets must use source "ai" or "owner"; "builtin" is reserved for repository presets.');
    } else {
      source = rawSource;
    }
  } else {
    bag.add('source', 'INVALID_SOURCE', 'source must be "builtin", "owner" or "ai".');
  }

  let owner: string | undefined;
  if (input['owner'] !== undefined) {
    if (isNonEmptyString(input['owner'])) owner = input['owner'].trim();
    else bag.add('owner', 'INVALID_OWNER', 'owner must be a non-empty string when provided.');
  }

  let enabled: boolean | undefined;
  if (typeof input['enabled'] === 'boolean') enabled = input['enabled'];
  else bag.add('enabled', 'INVALID_ENABLED', 'enabled must be a boolean.');

  let createdAt: string | undefined;
  let updatedAt: string | undefined;
  if (!isIsoTimestamp(input['createdAt'])) bag.add('createdAt', 'INVALID_TIMESTAMP', 'createdAt must be an ISO-8601 timestamp.');
  else createdAt = new Date(Date.parse(input['createdAt'])).toISOString();
  if (!isIsoTimestamp(input['updatedAt'])) bag.add('updatedAt', 'INVALID_TIMESTAMP', 'updatedAt must be an ISO-8601 timestamp.');
  else updatedAt = new Date(Date.parse(input['updatedAt'])).toISOString();

  let tags: string[] | undefined;
  if (input['tags'] !== undefined) {
    const rawTags = input['tags'];
    if (!isUnknownArray(rawTags)) {
      bag.add('tags', 'INVALID_TAGS', 'tags must be an array of non-empty strings.');
    } else if (rawTags.length > PRESET_LIMITS.maxTags) {
      bag.add('tags', 'TOO_MANY_TAGS', `At most ${PRESET_LIMITS.maxTags} tags are allowed.`);
    } else {
      const parsedTags: string[] = [];
      const seen = new Set<string>();
      let tagsOk = true;
      for (let index = 0; index < rawTags.length; index += 1) {
        const tag = rawTags[index];
        if (!isNonEmptyString(tag)) {
          bag.add(`tags[${index}]`, 'INVALID_TAGS', 'Tags must be non-empty strings.');
          tagsOk = false;
          continue;
        }
        const trimmed = tag.trim();
        if (seen.has(trimmed)) {
          bag.add(`tags[${index}]`, 'DUPLICATE_TAG', `Tag "${trimmed}" is listed more than once.`);
          tagsOk = false;
          continue;
        }
        seen.add(trimmed);
        parsedTags.push(trimmed);
      }
      if (tagsOk) tags = parsedTags;
    }
  }

  let metadata: PresetJsonObject | undefined;
  if (input['metadata'] !== undefined) {
    metadata = parseJsonObject(input['metadata'], 'metadata', bag);
  }

  if (
    bag.issues.length > 0
    || id === undefined
    || name === undefined
    || category === undefined
    || version === undefined
    || description === undefined
    || paramsSchema === undefined
    || implementation === undefined
    || source === undefined
    || enabled === undefined
    || createdAt === undefined
    || updatedAt === undefined
  ) {
    return { manifest: null, issues: bag.issues };
  }

  const manifest: PresetManifest = {
    id,
    name,
    category,
    version,
    description,
    paramsSchema,
    ...(configSchema !== undefined ? { configSchema } : {}),
    ...(configDefaults !== undefined ? { configDefaults } : {}),
    implementation,
    ...(requirements !== undefined ? { requirements } : {}),
    source,
    ...(owner !== undefined ? { owner } : {}),
    enabled,
    createdAt,
    updatedAt,
    ...(tags !== undefined ? { tags } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
  return { manifest, issues: bag.issues };
}

function pushIssues(bag: IssueBag, issues: readonly PresetValidationIssue[]): void {
  for (const issue of issues) bag.issues.push(issue);
}

/** Non-throwing validation of a complete preset manifest. */
export function validatePresetManifest(
  input: unknown,
  options: PresetManifestValidationOptions = {},
): PresetValidationResult {
  const { issues } = parsePresetManifest(input, options);
  return finishValidation(issues);
}

/* -------------------------------------------------------------------------- */
/* Category manifest validation                                               */
/* -------------------------------------------------------------------------- */

export interface ParsedCategoryManifest {
  readonly category: PresetCategoryManifest | null;
  readonly issues: readonly PresetValidationIssue[];
}

export function parseCategoryManifest(input: unknown): ParsedCategoryManifest {
  const bag = createIssueBag();
  if (!isPresetRecord(input)) {
    bag.add('$', 'INVALID_CATEGORY_MANIFEST', 'Category manifest must be a plain object.');
    return { category: null, issues: bag.issues };
  }
  let categoryName: string | undefined;
  const rawCategory = input['category'];
  if (!isNonEmptyString(rawCategory) || !CATEGORY_PATTERN.test(rawCategory)) {
    bag.add('category', 'INVALID_CATEGORY', 'category must match ^[a-z][a-z0-9_]*$.');
  } else categoryName = rawCategory;

  let toolName: string | undefined;
  const rawToolName = input['toolName'];
  if (typeof rawToolName !== 'string' || !TOOL_NAME_PATTERN.test(rawToolName)) {
    bag.add('toolName', 'INVALID_TOOL_NAME', 'toolName must look like "mc_<category>".');
  } else if (categoryName !== undefined && rawToolName !== `mc_${categoryName}`) {
    bag.add('toolName', 'TOOL_NAME_MISMATCH', `toolName must equal "mc_${categoryName}".`);
  } else toolName = rawToolName;

  const title = isNonEmptyString(input['title']) ? input['title'] : undefined;
  if (title === undefined) bag.add('title', 'INVALID_TITLE', 'title must be a non-empty string.');
  const summary = isNonEmptyString(input['summary']) ? input['summary'] : undefined;
  if (summary === undefined) bag.add('summary', 'INVALID_SUMMARY', 'summary must be a non-empty string.');

  let defaultFlow: PresetFlowStepDoc[] | undefined;
  if (!isUnknownArray(input['defaultFlow']) || input['defaultFlow'].length === 0) {
    bag.add('defaultFlow', 'INVALID_DEFAULT_FLOW', 'defaultFlow must be a non-empty array.');
  } else {
    const flow: PresetFlowStepDoc[] = [];
    let ok = true;
    for (let index = 0; index < input['defaultFlow'].length; index += 1) {
      const item = input['defaultFlow'][index];
      if (!isPresetRecord(item) || !isNonEmptyString(item['title']) || !isNonEmptyString(item['detail'])) {
        bag.add(`defaultFlow[${index}]`, 'INVALID_DEFAULT_FLOW', 'Flow steps need non-empty title and detail strings.');
        ok = false;
        continue;
      }
      let tools: string[] | undefined;
      if (item['tools'] !== undefined) {
        tools = parseStringList(item['tools'], `defaultFlow[${index}].tools`, bag);
        if (tools === undefined) ok = false;
      }
      flow.push({ title: item['title'], detail: item['detail'], ...(tools !== undefined ? { tools } : {}) });
    }
    if (ok) defaultFlow = flow;
  }

  let usage: string[] | undefined;
  if (input['usage'] !== undefined) usage = parseStringList(input['usage'], 'usage', bag);
  if (usage === undefined && input['usage'] === undefined) bag.add('usage', 'MISSING_USAGE', 'usage examples are required.');
  let customGuide: string[] | undefined;
  if (input['customGuide'] !== undefined) customGuide = parseStringList(input['customGuide'], 'customGuide', bag);
  if (customGuide === undefined && input['customGuide'] === undefined) bag.add('customGuide', 'MISSING_CUSTOM_GUIDE', 'customGuide entries are required.');

  let configSchema: PresetParamsSchema | undefined;
  const parsedConfigSchema = parseParamsSchema(input['configSchema'], 'configSchema', bag);
  if (parsedConfigSchema !== null) configSchema = parsedConfigSchema;
  let configDefaults: PresetJsonObject | undefined;
  const parsedConfigDefaults = parseJsonObject(input['configDefaults'], 'configDefaults', bag);
  if (parsedConfigDefaults !== undefined) configDefaults = parsedConfigDefaults;
  if (configSchema !== undefined && configDefaults !== undefined) {
    pushIssues(bag, validateSchemaValues(configSchema, configDefaults, { path: 'configDefaults' }).issues);
  }

  let api: PresetApiDoc[] | undefined;
  if (!isUnknownArray(input['api']) || input['api'].length === 0) {
    bag.add('api', 'INVALID_API', 'api must be a non-empty array of tool docs.');
  } else {
    const docs: PresetApiDoc[] = [];
    const names = new Set<string>();
    let ok = true;
    for (let index = 0; index < input['api'].length; index += 1) {
      const item = input['api'][index];
      if (!isPresetRecord(item) || !isNonEmptyString(item['name']) || !TOOL_NAME_PATTERN.test(item['name']) || !isNonEmptyString(item['summary'])) {
        bag.add(`api[${index}]`, 'INVALID_API_DOC', 'API entries need a tool name (mc_...) and a non-empty summary.');
        ok = false;
        continue;
      }
      if (names.has(item['name'])) {
        bag.add(`api[${index}].name`, 'DUPLICATE_API', `API "${item['name']}" is listed more than once.`);
        ok = false;
        continue;
      }
      names.add(item['name']);
      let domain: PresetApiDomain | undefined;
      if (item['domain'] !== undefined) {
        const rawDomain = item['domain'];
        if (rawDomain === 'base' || rawDomain === 'advanced' || rawDomain === 'domain' || rawDomain === 'helper') domain = rawDomain;
        else {
          bag.add(`api[${index}].domain`, 'INVALID_API_DOMAIN', 'domain must be "base", "advanced", "domain" or "helper".');
          ok = false;
        }
      }
      let argsSchema: PresetParamsSchema | undefined;
      if (item['argsSchema'] !== undefined) {
        const parsed = parseParamsSchema(item['argsSchema'], `api[${index}].argsSchema`, bag);
        if (parsed !== null) argsSchema = parsed;
      }
      let returns: string | undefined;
      if (item['returns'] !== undefined) {
        if (isNonEmptyString(item['returns'])) returns = item['returns'];
        else {
          bag.add(`api[${index}].returns`, 'INVALID_TYPE', 'returns must be a non-empty string when provided.');
          ok = false;
        }
      }
      docs.push({
        name: item['name'],
        summary: item['summary'],
        ...(domain !== undefined ? { domain } : {}),
        ...(argsSchema !== undefined ? { argsSchema } : {}),
        ...(returns !== undefined ? { returns } : {}),
      });
    }
    if (ok) api = docs;
  }

  let examples: PresetExampleDoc[] | undefined;
  if (input['examples'] !== undefined) {
    if (!isUnknownArray(input['examples'])) {
      bag.add('examples', 'INVALID_EXAMPLES', 'examples must be an array.');
    } else {
      const parsedExamples: PresetExampleDoc[] = [];
      let ok = true;
      for (let index = 0; index < input['examples'].length; index += 1) {
        const item = input['examples'][index];
        if (!isPresetRecord(item) || !isNonEmptyString(item['title']) || !isNonEmptyString(item['description']) || !isNonEmptyString(item['code'])) {
          bag.add(`examples[${index}]`, 'INVALID_EXAMPLES', 'Example entries need non-empty title, description and code strings.');
          ok = false;
          continue;
        }
        parsedExamples.push({ title: item['title'], description: item['description'], code: item['code'] });
      }
      if (ok) examples = parsedExamples;
    }
  }

  let allowInlineScript: boolean | undefined;
  if (input['allowInlineScript'] !== undefined) {
    if (typeof input['allowInlineScript'] === 'boolean') allowInlineScript = input['allowInlineScript'];
    else bag.add('allowInlineScript', 'INVALID_TYPE', 'allowInlineScript must be a boolean when provided.');
  }

  let supportsBackground: boolean | undefined;
  if (input['supportsBackground'] !== undefined) {
    if (typeof input['supportsBackground'] === 'boolean') supportsBackground = input['supportsBackground'];
    else bag.add('supportsBackground', 'INVALID_TYPE', 'supportsBackground must be a boolean when provided.');
  }

  let metadata: PresetJsonObject | undefined;
  if (input['metadata'] !== undefined) metadata = parseJsonObject(input['metadata'], 'metadata', bag);

  if (
    bag.issues.length > 0
    || categoryName === undefined
    || toolName === undefined
    || title === undefined
    || summary === undefined
    || defaultFlow === undefined
    || usage === undefined
    || customGuide === undefined
    || configSchema === undefined
    || configDefaults === undefined
    || api === undefined
  ) {
    return { category: null, issues: bag.issues };
  }

  const manifest: PresetCategoryManifest = {
    category: categoryName,
    toolName,
    title,
    summary,
    defaultFlow,
    usage,
    customGuide,
    configSchema,
    configDefaults,
    api,
    ...(allowInlineScript !== undefined ? { allowInlineScript } : {}),
    ...(supportsBackground !== undefined ? { supportsBackground } : {}),
    ...(examples !== undefined ? { examples } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
  return { category: manifest, issues: bag.issues };
}

export function validateCategoryManifest(input: unknown): PresetValidationResult {
  const { issues } = parseCategoryManifest(input);
  return finishValidation(issues);
}

/* -------------------------------------------------------------------------- */
/* Cloning / freezing helpers for registry boundaries                         */
/* -------------------------------------------------------------------------- */

function cloneParamSpec(spec: PresetParamSpec): PresetParamSpec {
  return {
    type: spec.type,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.required !== undefined ? { required: spec.required } : {}),
    ...(spec.default !== undefined ? { default: clonePresetJsonValue(spec.default) } : {}),
    ...(spec.enum !== undefined ? { enum: spec.enum.map((item) => clonePresetJsonValue(item)) } : {}),
    ...(spec.minimum !== undefined ? { minimum: spec.minimum } : {}),
    ...(spec.maximum !== undefined ? { maximum: spec.maximum } : {}),
    ...(spec.minLength !== undefined ? { minLength: spec.minLength } : {}),
    ...(spec.maxLength !== undefined ? { maxLength: spec.maxLength } : {}),
    ...(spec.pattern !== undefined ? { pattern: spec.pattern } : {}),
    ...(spec.items !== undefined ? { items: cloneParamSpec(spec.items) } : {}),
    ...(spec.properties !== undefined ? { properties: cloneParamProperties(spec.properties) } : {}),
    ...(spec.additionalProperties !== undefined ? { additionalProperties: spec.additionalProperties } : {}),
  };
}

function cloneParamProperties(properties: PresetParamProperties): PresetParamProperties {
  const out: Record<string, PresetParamSpec> = {};
  for (const [key, spec] of Object.entries(properties)) out[key] = cloneParamSpec(spec);
  return out;
}

export function cloneParamsSchema(schema: PresetParamsSchema): PresetParamsSchema {
  return {
    type: 'object',
    ...(schema.description !== undefined ? { description: schema.description } : {}),
    properties: cloneParamProperties(schema.properties),
    ...(schema.required !== undefined ? { required: [...schema.required] } : {}),
    ...(schema.additionalProperties !== undefined ? { additionalProperties: schema.additionalProperties } : {}),
  };
}

function cloneStep(step: DeclarativeStep): DeclarativeStep {
  if (step.kind === 'group') {
    return {
      kind: 'group',
      id: step.id,
      steps: step.steps.map((child) => cloneStep(child)),
      ...(step.when !== undefined ? { when: step.when } : {}),
      ...(step.repeat !== undefined ? { repeat: step.repeat } : {}),
      ...(step.delayMs !== undefined ? { delayMs: step.delayMs } : {}),
      ...(step.onError !== undefined ? { onError: step.onError } : {}),
    };
  }
  return {
    id: step.id,
    tool: step.tool,
    ...(step.args !== undefined ? { args: clonePresetJsonObject(step.args) } : {}),
    ...(step.when !== undefined ? { when: step.when } : {}),
    ...(step.repeat !== undefined ? { repeat: step.repeat } : {}),
    ...(step.delayMs !== undefined ? { delayMs: step.delayMs } : {}),
    ...(step.onError !== undefined ? { onError: step.onError } : {}),
  };
}

export function cloneImplementation(implementation: PresetImplementation): PresetImplementation {
  if (implementation.kind === 'declarative') {
    return { kind: 'declarative', steps: implementation.steps.map((step) => cloneStep(step)) };
  }
  return {
    kind: 'sandbox',
    language: 'javascript',
    apiVersion: 1,
    source: implementation.source,
    ...(implementation.timeoutMs !== undefined ? { timeoutMs: implementation.timeoutMs } : {}),
    ...(implementation.maxSteps !== undefined ? { maxSteps: implementation.maxSteps } : {}),
  };
}

export function cloneRequirements(requirements: PresetRequirements): PresetRequirements {
  return {
    ...(requirements.backends !== undefined ? { backends: [...requirements.backends] } : {}),
    ...(requirements.adapters !== undefined ? { adapters: [...requirements.adapters] } : {}),
    ...(requirements.capabilities !== undefined ? { capabilities: [...requirements.capabilities] } : {}),
    ...(requirements.items !== undefined
      ? { items: requirements.items.map((item) => ({ ...item })) }
      : {}),
    ...(requirements.environment !== undefined ? { environment: [...requirements.environment] } : {}),
  };
}

/** Deep-clones a manifest so callers cannot mutate registry or repository state. */
export function clonePresetManifest(manifest: PresetManifest): PresetManifest {
  return {
    ...manifest,
    paramsSchema: cloneParamsSchema(manifest.paramsSchema),
    ...(manifest.configSchema !== undefined ? { configSchema: cloneParamsSchema(manifest.configSchema) } : {}),
    ...(manifest.configDefaults !== undefined ? { configDefaults: clonePresetJsonObject(manifest.configDefaults) } : {}),
    implementation: cloneImplementation(manifest.implementation),
    ...(manifest.requirements !== undefined ? { requirements: cloneRequirements(manifest.requirements) } : {}),
    ...(manifest.tags !== undefined ? { tags: [...manifest.tags] } : {}),
    ...(manifest.metadata !== undefined ? { metadata: clonePresetJsonObject(manifest.metadata) } : {}),
  };
}

export function cloneCategoryManifest(category: PresetCategoryManifest): PresetCategoryManifest {
  return {
    ...category,
    defaultFlow: category.defaultFlow.map((step) => ({ ...step, ...(step.tools !== undefined ? { tools: [...step.tools] } : {}) })),
    usage: [...category.usage],
    customGuide: [...category.customGuide],
    configSchema: cloneParamsSchema(category.configSchema),
    configDefaults: clonePresetJsonObject(category.configDefaults),
    api: category.api.map((doc) => ({
      ...doc,
      ...(doc.argsSchema !== undefined ? { argsSchema: cloneParamsSchema(doc.argsSchema) } : {}),
    })),
    ...(category.examples !== undefined ? { examples: category.examples.map((example) => ({ ...example })) } : {}),
    ...(category.metadata !== undefined ? { metadata: clonePresetJsonObject(category.metadata) } : {}),
  };
}

/** Recursively freezes a built-in value; returns the same reference. */
export function deepFreezePresetValue<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    if (isUnknownArray(value)) {
      for (const item of value) deepFreezePresetValue(item);
    } else if (isPresetRecord(value)) {
      for (const item of Object.values(value)) deepFreezePresetValue(item);
    }
    Object.freeze(value);
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Scope helpers                                                              */
/* -------------------------------------------------------------------------- */

function normalizeScopePart(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Session scope key mirroring the memory module's layout:
 * `serverKey|dimension[|encodeURIComponent(worldId)]`.
 */
export function presetScopeKey(identity: SessionIdentity): string {
  const serverKeyRaw = identity.serverKey.trim() !== '' ? identity.serverKey : `${identity.host}:${String(identity.port)}`;
  const serverKey = normalizeScopePart(serverKeyRaw);
  const dimensionRaw = identity.dimension.trim() !== '' ? identity.dimension : 'overworld';
  const dimension = normalizeScopePart(dimensionRaw).replace(/^minecraft:/, '');
  const worldId = identity.worldId?.trim() ?? '';
  return [
    serverKey === '' ? 'local' : serverKey,
    dimension === '' ? 'overworld' : dimension,
    ...(worldId !== '' ? [encodeURIComponent(worldId)] : []),
  ].join('|');
}

/**
 * User-qualified scope key for per-user presets. `scopeKey` is an opaque string
 * from the repository's point of view (`<user>|<sessionScope>`).
 */
export function presetScopeKeyForUser(user: string, identity: SessionIdentity): string {
  const normalized = normalizeScopePart(user);
  if (normalized === '') {
    throw new AgentError(PRESET_ERROR_CODES.INVALID, 'Preset user scope must not be empty.');
  }
  return `${encodeURIComponent(normalized)}|${presetScopeKey(identity)}`;
}
