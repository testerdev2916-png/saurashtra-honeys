import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

export interface PincodeLookupResult {
  ok: boolean;
  city?: string;
  state?: string;
  error?: string;
}

const globalCache = globalThis as typeof globalThis & {
  __saurashtraPincodeCache?: Map<string, { city: string; state: string }>;
};

const pincodeCache =
  globalCache.__saurashtraPincodeCache ??
  (globalCache.__saurashtraPincodeCache = new Map<string, { city: string; state: string }>());

const pincodeSchema = z.object({
  pincode: z.string().trim().regex(/^[1-9]\d{5}$/, "Enter a valid 6-digit Indian pincode"),
});

export const lookupPincode = createServerFn({ method: "GET" })
  .inputValidator((d: { pincode: string }) => pincodeSchema.parse(d))
  .handler(async ({ data }): Promise<PincodeLookupResult> => {
    const pin = data.pincode.trim();
    const cached = pincodeCache.get(pin);
    if (cached) {
      return { ok: true, city: cached.city, state: cached.state };
    }

    // 1. Primary: Official India Post API
    try {
      const res = await fetch(`https://api.postalpincode.in/pincode/${pin}`, {
        signal: AbortSignal.timeout(4500),
      });
      if (res.ok) {
        const json = (await res.json()) as Array<{
          Status?: string;
          PostOffice?: Array<{ District?: string; Region?: string; State?: string; Name?: string }>;
        }>;
        const entry = json?.[0];
        const po = entry?.PostOffice?.[0];
        if (entry?.Status === "Success" && po?.State) {
          const city = (po.District || po.Region || po.Name || "").trim();
          const state = po.State.trim();
          if (city && state) {
            if (pincodeCache.size > 5000) pincodeCache.clear();
            pincodeCache.set(pin, { city, state });
            return { ok: true, city, state };
          }
        }
      }
    } catch {
      // Fall through to secondary provider
    }

    // 2. Secondary fallback: Zippopotam India
    try {
      const res = await fetch(`https://api.zippopotam.us/in/${pin}`, {
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          places?: Array<{ "place name"?: string; state?: string }>;
        };
        const place = json?.places?.[0];
        if (place?.state && place["place name"]) {
          const city = place["place name"].replace(/\s+(H\s*O|S\s*O|B\s*O)$/i, "").trim();
          const state = place.state.trim();
          if (pincodeCache.size > 5000) pincodeCache.clear();
          pincodeCache.set(pin, { city, state });
          return { ok: true, city, state };
        }
      }
    } catch {
      // Ignore fallback error
    }

    return { ok: false, error: "Could not auto-detect city & state for this pincode." };
  });
