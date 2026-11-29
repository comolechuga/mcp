/** MTLS_MODE values. See ./client-cert.ts. Kept apart to avoid an import cycle with config.ts. */
export const MTLS_MODES = ["off", "observe", "enforce"] as const;
export type MtlsMode = (typeof MTLS_MODES)[number];

export function parseMtlsMode(value: string | undefined): MtlsMode {
  const mode = value || "off";
  if (!(MTLS_MODES as readonly string[]).includes(mode)) {
    throw new Error(`MTLS_MODE must be one of ${MTLS_MODES.join(", ")}, got "${mode}"`);
  }
  return mode as MtlsMode;
}
