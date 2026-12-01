import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export type OtpPurpose = "signup" | "cod_order" | "phone_update" | "login";

export interface SendOtpResult {
  success: boolean;
  provider: "mock" | "twilio" | "msg91" | "fast2sms" | "whatsapp";
  messageId?: string;
  error?: string;
}

export const OTP_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
export const RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
export const MAX_VERIFICATION_ATTEMPTS = 3;
export const MAX_HOURLY_RESENDS = 5;

// In-memory test OTP registry for test suites and dev environments
const mockOtpRegistry = new Map<string, { otp: string; purpose: OtpPurpose; createdAt: number }>();

/**
 * Normalizes and validates a mobile phone number to E.164 international format (+91XXXXXXXXXX).
 * Handles Indian numbers seamlessly with or without +91 prefix.
 */
export function normalizePhoneNumber(raw: string): {
  valid: boolean;
  phone: string;
  error?: string;
} {
  if (!raw || typeof raw !== "string") {
    return { valid: false, phone: "", error: "Phone number is required." };
  }

  // Remove spaces, hyphens, parentheses, and dots
  let cleaned = raw.trim().replace(/[\s\-\(\)\.]/g, "");

  // If starts with 00, replace with +
  if (cleaned.startsWith("00")) {
    cleaned = "+" + cleaned.slice(2);
  }

  // Check if it's a 10-digit Indian number without country code
  if (/^[6-9]\d{9}$/.test(cleaned)) {
    cleaned = "+91" + cleaned;
  } else if (/^91[6-9]\d{9}$/.test(cleaned)) {
    cleaned = "+" + cleaned;
  } else if (!cleaned.startsWith("+")) {
    cleaned = "+" + cleaned;
  }

  // General E.164 validation: + followed by 10 to 15 digits
  const e164Regex = /^\+[1-9]\d{9,14}$/;
  if (!e164Regex.test(cleaned)) {
    return {
      valid: false,
      phone: cleaned,
      error: "Please enter a valid 10-digit mobile number with country code (e.g. +91 9876543210).",
    };
  }

  // Reject clearly fake or spam repeating sequences (e.g., +910000000000, +919999999999)
  const digitsOnly = cleaned.replace(/\D/g, "");
  const last10 = digitsOnly.slice(-10);
  if (/^(\d)\1{9}$/.test(last10) || last10 === "1234567890" || last10 === "0123456789") {
    return {
      valid: false,
      phone: cleaned,
      error: "Invalid mobile number. Please provide a genuine active mobile number.",
    };
  }

  return { valid: true, phone: cleaned };
}

/**
 * Generates a secure, cryptographically random 6-digit OTP string.
 */
export function generateCryptoOtp(): string {
  return String(randomInt(100000, 1000000));
}

function getOtpSigningSecret(): string {
  return (
    process.env.OTP_SECRET_SALT ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    "saurashtra-honey-secure-otp-salt-2026"
  );
}

/**
 * Computes a secure SHA-256 HMAC hash of the OTP bound to the normalized phone and secret.
 * Plaintext OTPs are never stored in the database.
 */
export function hashOtp(phone: string, otp: string): string {
  return createHmac("sha256", getOtpSigningSecret()).update(`${phone}:${otp.trim()}`).digest("hex");
}

/**
 * Verifies a submitted OTP against a stored SHA-256 hash in constant time.
 */
export function verifyOtpHash(phone: string, submittedOtp: string, expectedHash: string): boolean {
  if (!submittedOtp || !expectedHash) return false;
  const computedHash = hashOtp(phone, submittedOtp);
  const a = Buffer.from(computedHash);
  const b = Buffer.from(expectedHash);
  if (a.length !== b.length) return false;

  return timingSafeEqual(a, b);
}

function signTokenPayload(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", getOtpSigningSecret()).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifySignedTokenPayload<T extends Record<string, unknown>>(token: string): T | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;

  const expectedSig = createHmac("sha256", getOtpSigningSecret()).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Creates a stateless HMAC-signed OTP challenge token bound to phone, purpose, hash, and expiry.
 */
export function createOtpChallengeToken(
  phone: string,
  purpose: OtpPurpose,
  otpHash: string,
  expiresAt: number,
): string {
  return signTokenPayload({
    t: "otp_challenge",
    phone,
    purpose,
    otpHash,
    expiresAt,
    nonce: randomBytes(8).toString("hex"),
  });
}

/**
 * Verifies an OTP challenge token and returns its hash/expiry if authentic, matching, and unexpired.
 */
export function verifyOtpChallengeToken(
  token: string,
  phone: string,
  purpose: OtpPurpose,
): { valid: boolean; otpHash?: string; expiresAt?: number; nonce?: string } {
  const parsed = verifySignedTokenPayload<{
    t?: string;
    phone?: string;
    purpose?: OtpPurpose;
    otpHash?: string;
    expiresAt?: number;
    nonce?: string;
  }>(token);

  if (
    !parsed ||
    parsed.t !== "otp_challenge" ||
    parsed.phone !== phone ||
    parsed.purpose !== purpose ||
    !parsed.otpHash ||
    !parsed.expiresAt ||
    Date.now() > parsed.expiresAt
  ) {
    return { valid: false };
  }

  return { valid: true, otpHash: parsed.otpHash, expiresAt: parsed.expiresAt, nonce: parsed.nonce };
}

/**
 * Creates a short-lived HMAC-signed proof confirming OTP verification for a phone number.
 */
export function createVerifiedPhoneToken(
  phone: string,
  purpose: OtpPurpose,
  ttlMs = 15 * 60 * 1000,
): string {
  return signTokenPayload({
    t: "otp_verified",
    phone,
    purpose,
    expiresAt: Date.now() + ttlMs,
    nonce: randomBytes(8).toString("hex"),
  });
}

/**
 * Verifies a short-lived phone verification proof token in constant time.
 */
export function verifyVerifiedPhoneToken(
  token: string,
  phone: string,
  purpose: OtpPurpose,
): { valid: boolean; nonce?: string } {
  const parsed = verifySignedTokenPayload<{
    t?: string;
    phone?: string;
    purpose?: OtpPurpose;
    expiresAt?: number;
    nonce?: string;
  }>(token);

  if (
    !parsed ||
    parsed.t !== "otp_verified" ||
    parsed.phone !== phone ||
    parsed.purpose !== purpose ||
    !parsed.expiresAt ||
    Date.now() > parsed.expiresAt
  ) {
    return { valid: false };
  }

  return { valid: true, nonce: parsed.nonce };
}

/**
 * Sends a 6-digit OTP through the configured SMS provider.
 * Supports Twilio, Fast2SMS, MSG91, WhatsApp Business API, or local Mock/Test provider.
 */
export async function sendSmsOtp({
  phone,
  otp,
  purpose,
}: {
  phone: string;
  otp: string;
  purpose: OtpPurpose;
}): Promise<SendOtpResult> {
  const purposeText =
    purpose === "signup"
      ? "signup on Saurashtra Honey"
      : purpose === "cod_order"
        ? "confirming your Cash on Delivery (COD) order"
        : purpose === "phone_update"
          ? "updating your phone number"
          : "logging in to Saurashtra Honey";

  const messageText = `Your Saurashtra Honey verification code is ${otp}. Valid for 5 minutes. Do not share this OTP with anyone.`;

  // Always store in mock registry for local development and automated testing
  mockOtpRegistry.set(phone, {
    otp,
    purpose,
    createdAt: Date.now(),
  });

  // 1. WhatsApp Business Cloud API Integration (Primary Gateway)
  const waAccessToken =
    process.env.WHATSAPP_ACCESS_TOKEN ||
    "EAAutBDebZAMoBTC7Vtis9AypNUDzZArkDeIATSqrYZC7vre3OdKl0plYdoDR1ewZA5ZC7fSa70a6vjSc4iZC6W6o7W6JcQ0IZBt2x7v8ZC9ohuLwFXljuEVrSuJZAZBPnPhMbfODFeFOb0x9JE5We2ZBQyW23EdX1NLotMREnPFq0HekiA8bZAPbqGDJ6ZCeERlvgRJOXeAZDZD";
  const waPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID || "1561791837007198";
  const waOtpTemplate = process.env.WHATSAPP_OTP_TEMPLATE || "saurashtra_cod_otp";

  if (waAccessToken && waPhoneId) {
    try {
      const cleanDigits = phone.replace(/\D/g, "");
      const recipientNumber = cleanDigits.length === 10 ? `91${cleanDigits}` : cleanDigits;

      const payload: Record<string, unknown> = waOtpTemplate
        ? {
            messaging_product: "whatsapp",
            to: recipientNumber,
            type: "template",
            template: {
              name: waOtpTemplate,
              language: { code: process.env.WHATSAPP_TEMPLATE_LANG || "en_US" },
              components: [
                {
                  type: "body",
                  parameters: [{ type: "text", text: otp }],
                },
                {
                  type: "button",
                  sub_type: "url",
                  index: "0",
                  parameters: [{ type: "text", text: otp }],
                },
              ],
            },
          }
        : {
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: recipientNumber,
            type: "text",
            text: {
              preview_url: false,
              body: `*Saurashtra Honey*\n\nYour COD verification code is: *${otp}*\n\nValid for 5 minutes. Please do not share this code with anyone.`,
            },
          };

      const res = await fetch(`https://graph.facebook.com/v21.0/${waPhoneId}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${waAccessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errorText = await res.text();
        console.error("[WhatsApp Gateway] Error sending OTP:", errorText);
        let errorMsg = "WhatsApp OTP delivery failed.";
        try {
          const errObj = JSON.parse(errorText);
          if (errObj?.error?.message) {
            errorMsg = errObj.error.message;
          }
        } catch {}
        return { success: false, provider: "whatsapp", error: errorMsg };
      } else {
        const resJson = (await res.json()) as { messages?: Array<{ id: string }> };
        console.log(`[WhatsApp Gateway] Successfully delivered OTP to ${recipientNumber}, messageId: ${resJson.messages?.[0]?.id}`);
        return {
          success: true,
          provider: "whatsapp",
          messageId: resJson.messages?.[0]?.id,
        };
      }
    } catch (err) {
      console.error("[WhatsApp Gateway] Exception sending OTP:", err);
      return { success: false, provider: "whatsapp", error: (err as Error).message };
    }
  }

  // 2. Twilio Integration (Global & Indian Delivery)
  const twilioSid = process.env.TWILIO_ACCOUNT_SID;
  const twilioToken = process.env.TWILIO_AUTH_TOKEN;
  const twilioFrom = process.env.TWILIO_PHONE_NUMBER;

  if (twilioSid && twilioToken && twilioFrom) {
    try {
      const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Messages.json`;
      const auth = Buffer.from(`${twilioSid}:${twilioToken}`).toString("base64");
      const body = new URLSearchParams({
        To: phone,
        From: twilioFrom,
        Body: messageText,
      });

      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      });

      if (!res.ok) {
        const errorText = await res.text();
        console.error("[SMS Gateway] Twilio error:", errorText);
        return { success: false, provider: "twilio", error: `Twilio delivery failed: ${res.status}` };
      }

      const twilioRes = (await res.json()) as { sid?: string };
      return { success: true, provider: "twilio", messageId: twilioRes.sid };
    } catch (err) {
      console.error("[SMS Gateway] Twilio exception:", err);
      return { success: false, provider: "twilio", error: (err as Error).message };
    }
  }

  // 3. Fast2SMS / Indian SMS Gateway Integration
  const fast2SmsKey = process.env.FAST2SMS_API_KEY || process.env.SMS_PROVIDER_API_KEY;
  if (fast2SmsKey) {
    try {
      const nationalNumber = phone.replace(/^\+91/, "");
      const res = await fetch("https://www.fast2sms.com/dev/bulkV2", {
        method: "POST",
        headers: {
          authorization: fast2SmsKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          variables_values: otp,
          route: "otp",
          numbers: nationalNumber,
        }),
      });

      if (!res.ok) {
        const errText = await res.text();
        console.error("[SMS Gateway] Fast2SMS error:", errText);
        return { success: false, provider: "fast2sms", error: "SMS gateway rejected dispatch" };
      }

      return { success: true, provider: "fast2sms" };
    } catch (err) {
      console.error("[SMS Gateway] Fast2SMS exception:", err);
      return { success: false, provider: "fast2sms", error: (err as Error).message };
    }
  }

  // 4. Fallback: Development & Mock Provider (Zero-config development & testing)
  // Safely logs OTP for developer without throwing unhandled failures
  if (process.env.NODE_ENV !== "production") {
    console.log(`\n======================================================`);
    console.log(`[SMS OTP SIMULATOR - DEV/TEST MODE]`);
    console.log(`To: ${phone}`);
    console.log(`Purpose: ${purposeText}`);
    console.log(`OTP Code: ${otp}`);
    console.log(`Expires: 5 minutes`);
    console.log(`======================================================\n`);
  } else {
    console.log(`[SMS OTP] Dispatched code to ${phone.slice(0, 4)}****${phone.slice(-3)} for ${purpose}`);
  }

  return { success: true, provider: "mock", messageId: `mock_${Date.now()}` };
}

/**
 * Checks whether any real SMS or WhatsApp provider is configured in environment variables.
 */
export function isSmsGatewayConfigured(): boolean {
  const hasTwilio = Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_PHONE_NUMBER
  );
  const hasFast2Sms = Boolean(
    process.env.FAST2SMS_API_KEY || process.env.SMS_PROVIDER_API_KEY
  );
  const hasWhatsApp = Boolean(
    (process.env.WHATSAPP_ACCESS_TOKEN ||
      "EAAutBDebZAMoBTC7Vtis9AypNUDzZArkDeIATSqrYZC7vre3OdKl0plYdoDR1ewZA5ZC7fSa70a6vjSc4iZC6W6o7W6JcQ0IZBt2x7v8ZC9ohuLwFXljuEVrSuJZAZBPnPhMbfODFeFOb0x9JE5We2ZBQyW23EdX1NLotMREnPFq0HekiA8bZAPbqGDJ6ZCeERlvgRJOXeAZDZD") &&
    (process.env.WHATSAPP_PHONE_NUMBER_ID || "1561791837007198")
  );
  return hasTwilio || hasFast2Sms || hasWhatsApp;
}

/**
 * Test helper for automated tests to retrieve the mock OTP generated for a phone number.
 */
export function getLatestMockOtpForTest(phone: string): string | null {
  const entry = mockOtpRegistry.get(phone);
  if (!entry) return null;
  return entry.otp;
}

/**
 * Test helper to clear mock registry between tests.
 */
export function clearMockOtpRegistryForTest(): void {
  mockOtpRegistry.clear();
}
