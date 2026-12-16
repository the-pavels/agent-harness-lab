// The two harness setups compared in the lab: the bare kubectl loop and the full harness.
export type VariantConfig = {
  name: "bare" | "full";
  tools: "passthrough" | "compact";
  gate: boolean; // enforce the evidence gate (otherwise it runs in shadow mode)
};

const variants: Record<VariantConfig["name"], Omit<VariantConfig, "name">> = {
  bare: { tools: "passthrough", gate: false },
  full: { tools: "compact", gate: true },
};

export const VARIANTS: readonly VariantConfig["name"][] = ["bare", "full"];

export function parseVariant(name: string): VariantConfig | string {
  if (!Object.hasOwn(variants, name)) return `unknown variant "${name}". Use one of: ${VARIANTS.join(", ")}`;
  const key = name as VariantConfig["name"];
  return { name: key, ...variants[key] };
}
