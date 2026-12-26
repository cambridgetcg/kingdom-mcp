/**
 * Holds the arguments to the tool's own published inputSchema, top level only.
 * Tools that read free-form nested documents check those themselves.
 */
export function checkArguments(schema: any, args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("arguments must be an object");
  const given = args as Record<string, unknown>;
  const properties: Record<string, any> = schema.properties ?? {};
  for (const name of schema.required ?? []) {
    if (!Object.hasOwn(given, name)) throw new Error(`${name} is required`);
  }
  for (const [name, value] of Object.entries(given)) {
    const rule = Object.hasOwn(properties, name) ? properties[name] : undefined;
    if (!rule) {
      if (schema.additionalProperties === false) throw new Error(`unsupported field: ${name.slice(0, 40)}`);
      continue;
    }
    if (rule.type === "string") {
      if (typeof value !== "string") throw new Error(`${name} must be a string`);
      const length = [...value].length;
      if (length < (rule.minLength ?? 0) || length > (rule.maxLength ?? Infinity)) {
        throw new Error(`${name} must have ${rule.minLength ?? 0} to ${rule.maxLength ?? "any number of"} characters`);
      }
      if (rule.pattern && !new RegExp(rule.pattern, "u").test(value)) throw new Error(`${name} must match ${rule.pattern}`);
    }
    if (rule.type === "integer" && (!Number.isInteger(value) || (value as number) < (rule.minimum ?? -Infinity) || (value as number) > (rule.maximum ?? Infinity))) {
      throw new Error(`${name} must be a whole number from ${rule.minimum} to ${rule.maximum}`);
    }
    if (rule.type === "boolean" && typeof value !== "boolean") throw new Error(`${name} must be true or false`);
    if (rule.enum && !rule.enum.includes(value)) throw new Error(`${name} must be one of: ${rule.enum.join(", ")}`);
  }
  return given;
}
