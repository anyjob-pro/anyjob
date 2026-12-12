// Automated pass/fail verification sandbox (Stage 3).
// Supported rules:
//  - json_schema : JSON Schema validation (AJV when installed, else built-in subset validator)
//  - sha256      : SHA-256 of the deliverable must equal expectedSha256
//  - unit_test   : write deliverable files (+ hidden test files from the spec)
//                  to a temp dir and run an allowlisted command with no shell,
//                  scrubbed env and a hard timeout. Exit 0 = PASS.
//  - none        : explicit manual/no-op rule (PASS, flagged as unchecked)
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve, sep } from "node:path";
import { createHash } from "node:crypto";

export function canonicalJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}
export const specHashOf = (spec) => createHash("sha256").update(canonicalJson(spec)).digest("hex");
export const sha256Of = (data) => createHash("sha256").update(data).digest("hex");

const VALID_TYPES = new Set(["json_schema", "sha256", "unit_test", "none"]);

/** Static validation of a verification spec (used at job creation + dry-run). */
export function validateVerificationSpec(spec) {
  const errors = [];
  if (!spec || typeof spec !== "object") return ["verification is required"];
  if (!VALID_TYPES.has(spec.type)) errors.push(`verification.type must be one of ${[...VALID_TYPES].join(", ")}`);
  if (spec.type === "json_schema" && (typeof spec.schema !== "object" || spec.schema === null)) {
    errors.push("verification.schema (JSON Schema object) is required for json_schema");
  }
  if (spec.type === "sha256" && !/^[0-9a-f]{64}$/i.test(spec.expectedSha256 ?? "")) {
    errors.push("verification.expectedSha256 (64 hex chars) is required for sha256");
  }
  if (spec.type === "unit_test") {
    if (!spec.testCommand) errors.push("verification.testCommand is required for unit_test");
    else { const e = parseTestCommand(spec.testCommand); if (e) errors.push(e); }
  }
  return errors;
}

// Allowlisted test commands (tokenized once, executed with execFile — no shell).
const SAFE_ARG = /^[\w.\/-]+$/;
export function parseTestCommand(command) {
  if (typeof command !== "string" || !command.trim()) return "testCommand is empty";
  if (/[;&|$`\\"'<>\n\r]/.test(command)) return "testCommand contains shell metacharacters";
  const [cmd, ...rest] = command.trim().split(/\s+/);
  const ok =
    (cmd === "node" && rest[0] === "--test") ||
    (cmd === "python3" && rest[0] === "-m" && (rest[1] === "pytest" || rest[1] === "unittest"));
  if (!ok) return "testCommand must start with 'node --test', 'python3 -m pytest' or 'python3 -m unittest'";
  for (const a of rest) if (!SAFE_ARG.test(a) && a !== "-q" && a !== "-v") return `unsafe argument in testCommand: ${a}`;
  return null;
}
export function tokenizeTestCommand(command) { return command.trim().split(/\s+/); }

// ---- Built-in JSON Schema subset validator (fallback when AJV absent) ----
function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (Number.isInteger(v)) return "integer";
  return typeof v;
}
export function validateJsonSchemaSubset(schema, value, path = "$", errors = []) {
  if (schema === true || schema === undefined) return errors;
  if (schema === false) { errors.push(`${path}: value not allowed`); return errors; }
  const types = schema.type ? (Array.isArray(schema.type) ? schema.type : [schema.type]) : null;
  if (types && !types.some((t) => (t === "number" ? typeof value === "number" : typeOf(value) === t || (t === "integer" && Number.isInteger(value) && typeof value === "number")))) {
    errors.push(`${path}: expected type ${types.join("|")}, got ${typeOf(value)}`); return errors;
  }
  if ("const" in schema && !deepEqual(value, schema.const)) errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((e) => deepEqual(value, e))) errors.push(`${path}: not in enum`);
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: shorter than minLength ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: longer than maxLength ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: does not match pattern ${schema.pattern}`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: > maximum ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push(`${path}: <= exclusiveMinimum`);
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) errors.push(`${path}: >= exclusiveMaximum`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: fewer than minItems`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: more than maxItems`);
    if (schema.items) value.forEach((item, i) => validateJsonSchemaSubset(schema.items, item, `${path}[${i}]`, errors));
    if (schema.uniqueItems && new Set(value.map(canonicalJson)).size !== value.length) errors.push(`${path}: items not unique`);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const req of schema.required ?? []) if (!(req in value)) errors.push(`${path}: missing required property '${req}'`);
    if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) errors.push(`${path}: fewer than minProperties`);
    const props = schema.properties ?? {};
    for (const [k, sub] of Object.entries(props)) if (k in value) validateJsonSchemaSubset(sub, value[k], `${path}.${k}`, errors);
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) if (!(k in props)) errors.push(`${path}: additional property '${k}' not allowed`);
    } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      for (const k of Object.keys(value)) if (!(k in props)) validateJsonSchemaSubset(schema.additionalProperties, value[k], `${path}.${k}`, errors);
    }
    if (schema.propertyNames) for (const k of Object.keys(value)) validateJsonSchemaSubset(schema.propertyNames, k, `${path}.propertyNames`, errors);
  }
  for (const sub of schema.allOf ?? []) validateJsonSchemaSubset(sub, value, path, errors);
  if (schema.anyOf && !schema.anyOf.some((s) => validateJsonSchemaSubset(s, value, "$", []).length === 0)) errors.push(`${path}: does not match anyOf`);
  if (schema.oneOf) {
    const n = schema.oneOf.filter((s) => validateJsonSchemaSubset(s, value, "$", []).length === 0).length;
    if (n !== 1) errors.push(`${path}: must match exactly one oneOf (matched ${n})`);
  }
  if (schema.not && validateJsonSchemaSubset(schema.not, value, "$", []).length === 0) errors.push(`${path}: must not match 'not' schema`);
  return errors;
}
const deepEqual = (a, b) => canonicalJson(a) === canonicalJson(b);

function safeJoin(root, rel) {
  if (typeof rel !== "string" || rel.includes("\0")) throw new Error(`unsafe file path: ${rel}`);
  const target = resolve(root, rel);
  if (target !== resolve(root) && !target.startsWith(resolve(root) + sep)) throw new Error(`file path escapes sandbox: ${rel}`);
  return target;
}

async function runUnitTests(spec, deliverable, timeoutMs) {
  const files = (deliverable && typeof deliverable === "object" && deliverable.files) || {};
  const hidden = spec.testFiles ?? spec.files ?? {};
  const dir = await mkdtemp(join(tmpdir(), "anyjob-sandbox-"));
  try {
    for (const [rel, content] of Object.entries({ ...files, ...hidden })) {
      const target = safeJoin(dir, rel);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, typeof content === "string" ? content : canonicalJson(content));
    }
    const [bin, ...args] = tokenizeTestCommand(spec.testCommand);
    const out = await new Promise((resolvePromise) => {
      execFile(bin, args, {
        cwd: dir, timeout: timeoutMs, maxBuffer: 256 * 1024,
        env: { PATH: process.env.PATH ?? "", HOME: dir, NODE_ENV: "test", PYTHONDONTWRITEBYTECODE: "1" },
      }, (err, stdout, stderr) => {
        resolvePromise({ err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      });
    });
    const pass = !out.err;
    return {
      pass,
      logs: (out.stdout + out.stderr).slice(-8000) || (pass ? "(tests passed, no output)" : String(out.err?.message ?? "test process failed")),
      checks: [{ name: `unit_test:${spec.testCommand}`, pass, detail: pass ? "exit 0" : `exit ${(out.err && (out.err.code ?? out.err.signal)) ?? "?"}${out.err?.killed ? " (timeout)" : ""}` }],
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Run verification. `ajv` optionally injected (full JSON Schema support).
 * Returns {pass, checks:[{name,pass,detail}], logs, durationMs}
 */
export async function runVerification(spec, deliverable, { timeoutMs = 10000, ajvValidate = null } = {}) {
  const t0 = Date.now();
  const done = (r) => ({ ...r, durationMs: Date.now() - t0, type: spec.type });
  const specErrors = validateVerificationSpec(spec);
  if (specErrors.length) return done({ pass: false, logs: specErrors.join("\n"), checks: specErrors.map((e) => ({ name: "spec", pass: false, detail: e })) });

  if (spec.type === "none") {
    return done({ pass: true, logs: "verification.type=none — deliverable accepted without automated checks", checks: [{ name: "none", pass: true, detail: "no automated checks configured" }] });
  }
  if (spec.type === "sha256") {
    const text = typeof deliverable === "string" ? deliverable : canonicalJson(deliverable?.content ?? deliverable);
    const actual = sha256Of(text);
    const pass = actual.toLowerCase() === String(spec.expectedSha256).toLowerCase();
    return done({
      pass, logs: `sha256(deliverable)=${actual}\nexpected=${spec.expectedSha256}\n${pass ? "PASS" : "FAIL"}`,
      checks: [{ name: "sha256", pass, detail: pass ? "digest matches" : `digest ${actual} != expected` }],
    });
  }
  if (spec.type === "json_schema") {
    let value = deliverable;
    if (typeof deliverable === "string") {
      try { value = JSON.parse(deliverable); }
      catch (e) { return done({ pass: false, logs: `deliverable is not valid JSON: ${e.message}`, checks: [{ name: "json_parse", pass: false, detail: e.message }] }); }
    }
    if (value && typeof value === "object" && "content" in value && Object.keys(value).length === 1) {
      value = typeof value.content === "string" ? JSON.parse(value.content) : value.content;
    }
    let errors;
    if (ajvValidate) errors = ajvValidate(spec.schema, value);
    else errors = validateJsonSchemaSubset(spec.schema, value);
    const pass = errors.length === 0;
    return done({ pass, logs: pass ? "JSON Schema validation passed" : errors.join("\n"), checks: [{ name: "json_schema", pass, detail: pass ? "valid" : errors.slice(0, 5).join("; ") }] });
  }
  if (spec.type === "unit_test") {
    // Deliverable may be {files:{...}} or, for convenience, a raw string saved as solution.js/solution.py
    let d = deliverable;
    if (typeof d === "string") d = { files: { [d.includes("def ") || d.includes("import ") ? "solution.py" : "solution.js"]: d } };
    return done(await runUnitTests(spec, d, timeoutMs));
  }
  return done({ pass: false, logs: `unknown verification type ${spec.type}`, checks: [] });
}

/** Dry-run: validate spec syntax and (optionally) run sample through the verifier. */
export async function dryRun(spec, sampleDeliverable, opts = {}) {
  const errors = validateVerificationSpec(spec);
  const specValid = errors.length === 0;
  if (!specValid) return { specValid, pass: false, errors, checks: [], logs: errors.join("\n") };
  if (sampleDeliverable === undefined) return { specValid, pass: null, errors: [], checks: [], logs: "spec valid; no sample deliverable provided (pass/fail not evaluated)" };
  const r = await runVerification(spec, sampleDeliverable, opts);
  return { specValid, pass: r.pass, errors: [], checks: r.checks, logs: r.logs, durationMs: r.durationMs };
}
