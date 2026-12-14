/**
 * Where Runmill keeps values that are too large to store on the run itself.
 * Oversized trigger payloads, run outputs, and step results move to R2 and
 * leave a reference behind; reads resolve them transparently.
 */
import { EngineError, MAX_INLINE_BYTES, type PayloadSpillOptions } from "@runmill/engine";

/** Settings accepted by `createRunmill({ payloads })`. */
export interface PayloadSettings {
  /** R2 bucket binding that receives values above the threshold. */
  spillTo: string;
  /**
   * Serialized byte size above which a value spills. Defaults to 128 KiB; at
   * most `MAX_INLINE_BYTES` (1 MiB), the most a run's record holds of one.
   */
  threshold?: number;
}

/** Validate the option and return it in the shape the engine expects. */
export function resolvePayloadSettings(settings: PayloadSettings): PayloadSpillOptions {
  if (typeof settings.spillTo !== "string" || settings.spillTo.length === 0) {
    throw new EngineError("payloads.spillTo must name an R2 bucket binding");
  }
  const threshold = settings.threshold;
  if (threshold !== undefined && (!Number.isInteger(threshold) || threshold < 1 || threshold > MAX_INLINE_BYTES)) {
    throw new EngineError(
      `payloads.threshold must be a whole number of bytes from 1 to ${MAX_INLINE_BYTES} (got ${threshold})`
    );
  }
  return threshold === undefined
    ? { spillTo: settings.spillTo }
    : { spillTo: settings.spillTo, threshold };
}
