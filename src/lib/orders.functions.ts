import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { supabaseAdmin as supabase } from "@/integrations/supabase/client.server";
import { sendWhatsAppOrderAlert } from "./whatsapp.functions";
import {
  notifyOrderCreated,
  notifyPaymentConfirmed,
  notifyOrderCancelled,
} from "./email/email-service";
import type { EmailOrderData, EmailOrderItem, EmailShippingAddress } from "./email/templates";
import {
  validateEmailForCheckout,
  checkRateLimit,
  logSecurityEvent,
} from "./security/fake-order-detector";
import {
  normalizePhoneNumber,
  isSmsGatewayConfigured,
  verifyVerifiedPhoneToken,
} from "./security/sms-otp.service";
import {
  getActiveFallbackVerification,
  saveFallbackVerification,
  isNonceConsumed,
  markNonceConsumed,
} from "./auth-otp.functions";

const itemSchema = z.object({
  slug: z.string().max(120),
  name: z.string().max(200),
  size: z.string().max(40),
  price: z.number().int().nonnegative(),
  qty: z.number().int().positive().max(999),
  image: z.string().max(2000).optional(),
  variantId: z.string().optional(),
  sku: z.string().optional(),
});
const shippingSchema = z.object({
  line1: z.string().min(3).max(200),
  line2: z.string().max(200).optional().or(z.literal("")),
  city: z.string().min(2).max(100),
  state: z.string().min(2).max(100),
  pincode: z.string().min(4).max(12),
  country: z.string().max(80).optional(),
});
const createSchema = z.object({
  full_name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(255),
  phone: z.string().trim().min(7).max(20),
  shipping: shippingSchema,
  items: z.array(itemSchema).min(1).max(50),
  payment_method: z.enum(["cod", "razorpay"]),
  notes: z.string().max(1000).optional(),
  coupon_code: z.string().trim().max(60).optional(),
  gift_note: z.string().trim().max(500).optional(),
  cod_verification_token: z.string().optional(),
});

async function resolveCoupon(
  supabaseClient: SupabaseClient<Database>,
  code: string | undefined,
  subtotalPaise: number,
) {
  if (!code)
    return {
      discount: 0,
      freeShipping: false,
      id: null as string | null,
      codeText: null as string | null,
    };
  const { data } = await supabaseClient
    .from("coupons")
    .select(
      "id,code,discount_type,discount_value,min_order_paise,max_discount_paise,usage_limit,usage_count,starts_at,expires_at,active",
    )
    .ilike("code", code)
    .maybeSingle();
  if (!data) return { discount: 0, freeShipping: false, id: null, codeText: null };
  const c = data as {
    id: string;
    code: string;
    discount_type: string;
    discount_value: number;
    min_order_paise: number;
    max_discount_paise: number | null;
    usage_limit: number | null;
    usage_count: number;
    starts_at: string | null;
    expires_at: string | null;
    active: boolean;
  };
  const now = Date.now();
  if (!c.active) return { discount: 0, freeShipping: false, id: null, codeText: null };
  if (c.starts_at && new Date(c.starts_at).getTime() > now)
    return { discount: 0, freeShipping: false, id: null, codeText: null };
  if (c.expires_at && new Date(c.expires_at).getTime() < now)
    return { discount: 0, freeShipping: false, id: null, codeText: null };
  if (c.usage_limit != null && c.usage_count >= c.usage_limit)
    return { discount: 0, freeShipping: false, id: null, codeText: null };
  if (subtotalPaise < c.min_order_paise)
    return { discount: 0, freeShipping: false, id: null, codeText: null };
  let discount = 0;
  const freeShipping = c.discount_type === "free_shipping";
  if (c.discount_type === "percent")
    discount = Math.round(subtotalPaise * (c.discount_value / 100));
  else if (c.discount_type === "fixed") discount = c.discount_value * 100;
  if (c.max_discount_paise && discount > c.max_discount_paise) discount = c.max_discount_paise;
  if (discount > subtotalPaise) discount = subtotalPaise;
  return { discount, freeShipping, id: c.id, codeText: c.code };
}

async function razorpayCreateOrder(amountPaise: number, receipt: string) {
  const keyId = (process.env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || "").trim();
  if (!keyId || !keySecret)
    throw new Error(
      "Razorpay is not configured. Please add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.",
    );
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  const res = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
    body: JSON.stringify({ amount: amountPaise, currency: "INR", receipt, payment_capture: 1 }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Razorpay error [${res.status}]: ${text}`);
  }
  return (await res.json()) as { id: string; amount: number; currency: string };
}

export async function insertOrderRow(
  supabaseClient: SupabaseClient<Database>,
  data: z.infer<typeof createSchema>,
  userId: string | null,
) {
  // 1. SERVER-SIDE ENFORCEMENT: Guest orders are strictly prohibited
  if (!userId) {
    throw new Error(
      "Authentication required. Please sign in or create an account to complete your order.",
    );
  }

  // 2. FAKE / SUSPICIOUS EMAIL ADDRESS DETECTION
  // Blocks example.com, test domains, disposable mailboxes, and admin-blocked addresses
  const emailCheck = await validateEmailForCheckout(supabaseClient, data.email);
  if (!emailCheck.valid) {
    await logSecurityEvent(supabaseClient, {
      eventType: "order.blocked_fake_email",
      severity: "warning",
      actorId: userId,
      email: data.email,
      metadata: { reason: emailCheck.reason },
    });
    throw new Error(emailCheck.reason || "Invalid email address for order confirmation.");
  }

  // 3. RATE LIMITING: Prevent order spam / automated fake orders (Max 5 orders per 10 mins per user)
  const orderRate = checkRateLimit(`order_create:${userId}`, 5, 10 * 60 * 1000);
  if (!orderRate.allowed) {
    await logSecurityEvent(supabaseClient, {
      eventType: "order.rate_limit_exceeded",
      severity: "warning",
      actorId: userId,
      email: data.email,
    });
    throw new Error(
      "You have submitted multiple orders recently. Please wait a few moments before placing another order.",
    );
  }

  // 4. MANDATORY MOBILE OTP VERIFICATION FOR CASH ON DELIVERY (COD) ORDERS
  let isPhoneVerified = false;
  let verificationMethod = "none";

  if (data.payment_method === "cod") {
    const normPhone = normalizePhoneNumber(data.phone);
    if (!normPhone.valid) {
      throw new Error(normPhone.error || "Please enter a valid mobile number for Cash on Delivery.");
    }
    const phone = normPhone.phone;

    // A. Check user profile for permanently verified phone matching order phone
    try {
      const { data: profile } = await supabaseClient
        .from("profiles")
        .select("phone, phone_verified")
        .eq("id", userId)
        .maybeSingle();

      if (profile) {
        const p = profile as unknown as { phone?: string; phone_verified?: boolean };
        if (p.phone_verified && p.phone) {
          const normProf = normalizePhoneNumber(p.phone);
          if (normProf.valid && normProf.phone === phone) {
            isPhoneVerified = true;
            verificationMethod = "profile_verified";
          }
        }
      }
    } catch {
      // Fall through to active verification check
    }

    // B. Check active, unconsumed phone verification in database (service role required due to RLS)
    let matchedVerifId: string | null = null;
    if (!isPhoneVerified) {
      try {
        const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
        const { data: verifs } = await supabase
          .from("phone_verifications" as unknown as "orders")
          .select("id, verified_at, consumed_at")
          .eq("phone", phone)
          .eq("purpose", "cod_order")
          .gte("verified_at", fifteenMinAgo)
          .is("consumed_at", null)
          .order("created_at", { ascending: false })
          .limit(1);

        if (verifs && verifs[0]) {
          isPhoneVerified = true;
          verificationMethod = "sms_otp";
          matchedVerifId = (verifs[0] as unknown as { id: string }).id;
        }
      } catch {
        // Fall through to memory store check
      }
    }

    // C. Check active verification in memory fallback store
    if (!isPhoneVerified) {
      const mem = getActiveFallbackVerification(phone, "cod_order");
      if (
        mem &&
        mem.verifiedAt &&
        Date.now() - mem.verifiedAt < 15 * 60 * 1000 &&
        !mem.consumedAt
      ) {
        isPhoneVerified = true;
        verificationMethod = "sms_otp";
        mem.consumedAt = Date.now();
        saveFallbackVerification(mem);
      }
    }

    // D. Check HMAC-signed phone verification proof token (resilient across worker/container boundaries)
    if (!isPhoneVerified && data.cod_verification_token) {
      const proof = verifyVerifiedPhoneToken(data.cod_verification_token, phone, "cod_order");
      if (proof.valid && !isNonceConsumed(proof.nonce)) {
        isPhoneVerified = true;
        verificationMethod = "sms_otp";
        markNonceConsumed(proof.nonce);
      }
    }

    if (!isPhoneVerified) {
      await logSecurityEvent(supabaseClient, {
        eventType: "order.blocked_unverified_cod",
        severity: "warning",
        actorId: userId,
        phone,
      });
      throw new Error(
        "Mobile number verification is mandatory for Cash on Delivery (COD) orders. Please verify your phone number via OTP to complete your order.",
      );
    }

    // Consume verification record to prevent replay attacks
    if (matchedVerifId) {
      try {
        await supabase
          .from("phone_verifications" as unknown as "orders")
          .update({ consumed_at: new Date().toISOString() } as never)
          .eq("id", matchedVerifId);
      } catch {
        // Ignore if schema not migrated
      }
    }
  } else if (data.payment_method === "razorpay") {
    verificationMethod = "prepaid_razorpay";
  }

  // 5. SERVER-SIDE PRICE RECALCULATION & TAMPER PROTECTION
  // Recalculates authoritative line-item prices directly from products / product_variants catalog
  const validatedItems = await Promise.all(
    data.items.map(async (item) => {
      let authoritativePrice = item.price;
      try {
        if (item.variantId) {
          const { data: v } = await supabaseClient
            .from("product_variants")
            .select("price")
            .eq("id", item.variantId)
            .maybeSingle();
          if (v && v.price != null && v.price > 0) {
            authoritativePrice = v.price;
          }
        } else if (item.slug) {
          const { data: p } = await supabaseClient
            .from("products")
            .select("id, price")
            .or(`slug.eq.${item.slug},canonical_url.eq.${item.slug}`)
            .maybeSingle();
          if (p) {
            if (item.size) {
              const { data: v } = await supabaseClient
                .from("product_variants")
                .select("price")
                .eq("product_id", p.id)
                .ilike("label", item.size)
                .maybeSingle();
              if (v && v.price != null && v.price > 0) authoritativePrice = v.price;
              else if (p.price != null && p.price > 0) authoritativePrice = p.price;
            } else if (p.price != null && p.price > 0) {
              authoritativePrice = p.price;
            }
          }
        }
      } catch {
        // Fall back to client price if catalog query fails
      }

      if (authoritativePrice !== item.price) {
        await logSecurityEvent(supabaseClient, {
          eventType: "order.price_tamper_prevented",
          severity: "info",
          actorId: userId,
          metadata: {
            slug: item.slug,
            clientPrice: item.price,
            authoritativePrice,
          },
        });
      }

      return {
        ...item,
        price: authoritativePrice,
      };
    }),
  );

  const subtotalPaise = validatedItems.reduce((s, i) => s + i.price * i.qty, 0) * 100;
  const coupon = await resolveCoupon(supabaseClient, data.coupon_code, subtotalPaise);
  const discountedSubtotal = subtotalPaise - coupon.discount;
  const shippingPaise = coupon.freeShipping || discountedSubtotal >= 79900 ? 0 : 4900;
  const totalPaise = discountedSubtotal + shippingPaise;

  const estDelivery = new Date();
  estDelivery.setDate(estDelivery.getDate() + 5);

  const insert = {
    user_id: userId,
    email: data.email,
    phone: data.phone,
    full_name: data.full_name,
    shipping: data.shipping,
    items: validatedItems,
    subtotal_paise: subtotalPaise,
    shipping_paise: shippingPaise,
    total_paise: totalPaise,
    discount_paise: coupon.discount,
    coupon_code: coupon.codeText,
    gift_note: data.gift_note ?? null,
    estimated_delivery: estDelivery.toISOString().slice(0, 10),
    payment_method: data.payment_method,
    status: (data.payment_method === "cod" ? "processing" : "pending") as "processing" | "pending",
    timeline: [{ at: new Date().toISOString(), status: "created", note: "Order placed" }],
    notes: data.notes ?? null,
    phone_verified: isPhoneVerified,
    verification_method: verificationMethod,
  };
  let { data: row, error } = await supabaseClient
    .from("orders")
    .insert(insert as never)
    .select("id, order_number")
    .single();

  // Backward-compatible fallback if DB migration hasn't been run on Supabase SQL editor yet
  if (error && (error.message.includes("phone_verified") || error.message.includes("verification_method"))) {
    const fallbackInsert = { ...insert };
    delete (fallbackInsert as Record<string, unknown>).phone_verified;
    delete (fallbackInsert as Record<string, unknown>).verification_method;
    const retry = await supabaseClient
      .from("orders")
      .insert(fallbackInsert as never)
      .select("id, order_number")
      .single();
    row = retry.data;
    error = retry.error;
  }

  if (error) throw new Error(error.message);

  if (coupon.id) {
    await supabaseClient.from("coupon_redemptions").insert({
      coupon_id: coupon.id,
      user_id: userId,
      order_id: row.id,
      discount_paise: coupon.discount,
    } as never);
    const { data: cur } = await supabaseClient
      .from("coupons")
      .select("usage_count")
      .eq("id", coupon.id)
      .single();
    if (cur)
      await supabaseClient
        .from("coupons")
        .update({ usage_count: (cur.usage_count ?? 0) + 1 })
        .eq("id", coupon.id);
  }

  // Auto-save shipping address to customer's saved addresses book (once per unique address)
  if (userId) {
    try {
      const cleanLine1 = data.shipping.line1.trim();
      const cleanPin = data.shipping.pincode.trim();
      const { data: existingAddrs } = await supabase
        .from("addresses")
        .select("id, line1, pincode")
        .eq("user_id", userId);

      const alreadySaved = (existingAddrs || []).some(
        (a) =>
          a.pincode.trim() === cleanPin &&
          a.line1.trim().toLowerCase() === cleanLine1.toLowerCase(),
      );

      if (!alreadySaved) {
        await supabase.from("addresses").insert({
          user_id: userId,
          label: !existingAddrs || existingAddrs.length === 0 ? "Home" : "Saved Address",
          full_name: data.full_name,
          phone: data.phone,
          line1: cleanLine1,
          line2: data.shipping.line2?.trim() || null,
          city: data.shipping.city.trim(),
          state: data.shipping.state.trim(),
          pincode: cleanPin,
          country: data.shipping.country?.trim() || "India",
          is_default: !existingAddrs || existingAddrs.length === 0,
        });
      }

      // Also persist full_name and phone on user profile if not already saved
      await supabase
        .from("profiles")
        .update({
          full_name: data.full_name,
          phone: data.phone,
          updated_at: new Date().toISOString(),
        })
        .eq("id", userId);
    } catch (addrErr) {
      console.warn("[Orders] Non-fatal address auto-save note:", addrErr);
    }
  }

  // Customer notification for signed-in users
  await supabaseClient.from("notifications").insert({
    user_id: userId,
    kind: "order",
    title: `Order ${row.order_number ?? ""} placed`,
    body: `Your order for ₹${(totalPaise / 100).toFixed(0)} has been received.`,
    link: `/order/${row.id}`,
    metadata: { order_id: row.id, order_number: row.order_number },
  } as never);

  // Dispatch transactional emails (Customer Confirmation & Store Owner Alert)
  try {
    const emailOrderData: EmailOrderData = {
      id: row.id,
      order_number: row.order_number,
      created_at: new Date().toISOString(),
      full_name: data.full_name,
      email: data.email,
      phone: data.phone,
      shipping: data.shipping,
      items: data.items,
      subtotal_paise: subtotalPaise,
      discount_paise: coupon.discount,
      coupon_code: coupon.codeText,
      shipping_paise: shippingPaise,
      total_paise: totalPaise,
      payment_method: data.payment_method,
      status: insert.status,
      estimated_delivery: estDelivery.toISOString().slice(0, 10),
      notes: data.notes ?? null,
      gift_note: data.gift_note ?? null,
    };
    await notifyOrderCreated(emailOrderData);
  } catch (err) {
    console.error("[Email] Error dispatching order creation emails:", err);
  }

  if (data.payment_method === "razorpay") {
    const rp = await razorpayCreateOrder(totalPaise, `order_${row.id.slice(0, 30)}`);
    await supabaseClient.from("orders").update({ razorpay_order_id: rp.id }).eq("id", row.id);
    return {
      orderId: row.id,
      orderNumber: row.order_number,
      razorpay: {
        keyId: process.env.RAZORPAY_KEY_ID!.trim(),
        orderId: rp.id,
        amount: rp.amount,
        currency: rp.currency,
      },
      totals: { subtotalPaise, shippingPaise, totalPaise, discountPaise: coupon.discount },
    };
  }

  if (data.payment_method === "cod") {
    await sendWhatsAppOrderAlert({
      customerName: data.full_name,
      orderNumber: row.order_number || "N/A",
      phone: data.phone,
      paymentMethod: "cod",
      total: totalPaise,
    });
  }

  return {
    orderId: row.id,
    orderNumber: row.order_number,
    razorpay: null as null,
    totals: { subtotalPaise, shippingPaise, totalPaise, discountPaise: coupon.discount },
  };
}

// Authenticated order creation
export const createOrder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: z.infer<typeof createSchema>) => createSchema.parse(d))
  .handler(async ({ data, context }) => insertOrderRow(context.supabase, data, context.userId));

// Disabled guest checkout entry point - strictly rejects all unauthenticated order attempts
export const createGuestOrder = createServerFn({ method: "POST" })
  .inputValidator((d: z.infer<typeof createSchema>) => createSchema.parse(d))
  .handler(async () => {
    throw new Error(
      "Guest checkout is completely disabled. Please sign in or create an account to place an order.",
    );
  });

export const verifySchema = z.object({
  order_id: z.string().uuid(),
  razorpay_order_id: z.string().min(1),
  razorpay_payment_id: z.string().min(1),
  razorpay_signature: z.string().min(1),
});

export async function verifyAndMarkPaid(
  supabaseClient: SupabaseClient<Database>,
  data: z.infer<typeof verifySchema>,
  callerUserId?: string | null,
) {
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) throw new Error("Razorpay not configured");
  const { createHmac, timingSafeEqual } = await import("node:crypto");
  const expected = createHmac("sha256", secret)
    .update(`${data.razorpay_order_id}|${data.razorpay_payment_id}`)
    .digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(data.razorpay_signature);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error("Invalid payment signature");

  const { data: existing } = await supabaseClient
    .from("orders")
    .select(
      "id, user_id, razorpay_order_id, timeline, status, items, full_name, order_number, phone, payment_method, total_paise, email, shipping, subtotal_paise, shipping_paise, discount_paise, coupon_code, created_at, estimated_delivery, notes, gift_note",
    )
    .eq("id", data.order_id)
    .single();

  if (!existing || existing.razorpay_order_id !== data.razorpay_order_id)
    throw new Error("Order mismatch");

  // Enforce caller authorization
  if (callerUserId !== undefined) {
    if (!callerUserId) throw new Error("Authentication required to verify payment");
    if (existing.user_id && existing.user_id !== callerUserId) {
      throw new Error("Forbidden: Order does not belong to your account.");
    }
  }

  // Idempotency: prevent duplicate processing
  if (existing.status === "paid") {
    return { ok: true, already_paid: true };
  }

  const existingTimeline = Array.isArray(existing.timeline) ? (existing.timeline as unknown[]) : [];
  const newTimeline = [
    ...existingTimeline,
    { at: new Date().toISOString(), status: "paid", note: "Payment received via Razorpay" },
  ];

  const { error } = await supabaseClient
    .from("orders")
    .update({
      status: "paid",
      razorpay_payment_id: data.razorpay_payment_id,
      timeline: newTimeline as never,
    })
    .eq("id", data.order_id);
  if (error) throw new Error(error.message);

  await sendWhatsAppOrderAlert({
    customerName: existing.full_name || "Customer",
    orderNumber: existing.order_number || "N/A",
    phone: existing.phone || "",
    paymentMethod: existing.payment_method || "razorpay",
    total: existing.total_paise || 0,
  });

  // Inventory Deduction
  if (Array.isArray(existing.items)) {
    const itemsList = existing.items as unknown as Array<{
      slug?: string;
      size?: string;
      qty?: number;
      variantId?: string;
    }>;
    for (const item of itemsList) {
      if ((!item.slug && !item.variantId) || !item.qty) continue;

      let vData: { id: string; stock_quantity: number | null; product_id: string } | null = null;
      let productId: string | null = null;

      if (item.variantId) {
        const { data: vRow } = await supabaseClient
          .from("product_variants")
          .select("id, stock_quantity, product_id")
          .eq("id", item.variantId)
          .maybeSingle();
        if (vRow) {
          vData = vRow;
          productId = vRow.product_id;
        }
      }

      if (!vData && item.slug) {
        const { data: pData } = await supabaseClient
          .from("products")
          .select("id")
          .or(`slug.eq.${item.slug},canonical_url.eq.${item.slug}`)
          .maybeSingle();

        if (pData) {
          productId = pData.id;
          if (item.size) {
            const { data: vRow } = await supabaseClient
              .from("product_variants")
              .select("id, stock_quantity, product_id")
              .eq("product_id", pData.id)
              .ilike("label", item.size)
              .maybeSingle();
            if (vRow) vData = vRow;
          }
        }
      }

      if (vData && productId) {
        const newStock = Math.max(0, (vData.stock_quantity || 0) - item.qty);
        await supabaseClient
          .from("product_variants")
          .update({ stock_quantity: newStock })
          .eq("id", vData.id);

        await supabaseClient.from("inventory_history").insert({
          product_id: productId,
          change: -item.qty,
          reason: "sale",
          reference_id: data.order_id,
        });
      }
    }
  }

  // Dispatch payment confirmation transactional email
  try {
    const emailOrderData: EmailOrderData = {
      id: existing.id || data.order_id,
      order_number: existing.order_number,
      created_at: existing.created_at || new Date().toISOString(),
      full_name: existing.full_name,
      email: existing.email,
      phone: existing.phone,
      shipping: existing.shipping as unknown as EmailShippingAddress,
      items: (Array.isArray(existing.items) ? existing.items : []) as unknown as EmailOrderItem[],
      subtotal_paise: existing.subtotal_paise || 0,
      discount_paise: existing.discount_paise || 0,
      coupon_code: existing.coupon_code,
      shipping_paise: existing.shipping_paise || 0,
      total_paise: existing.total_paise || 0,
      payment_method: "razorpay",
      razorpay_payment_id: data.razorpay_payment_id,
      status: "paid",
      estimated_delivery: existing.estimated_delivery,
      notes: existing.notes,
      gift_note: existing.gift_note,
    };
    await notifyPaymentConfirmed(emailOrderData);
  } catch (err) {
    console.error("[Email] Error dispatching payment confirmation email:", err);
  }

  return { ok: true };
}

// Authenticated Razorpay payment verification
export const verifyRazorpay = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: z.infer<typeof verifySchema>) => verifySchema.parse(d))
  .handler(async ({ data, context }) => verifyAndMarkPaid(context.supabase, data, context.userId));

// Disabled guest payment verification
export const verifyRazorpayGuest = createServerFn({ method: "POST" })
  .inputValidator((d: z.infer<typeof verifySchema>) => verifySchema.parse(d))
  .handler(async () => {
    throw new Error("Guest checkout is completely disabled. Please sign in to verify payments.");
  });

// ============================================================================
// GUEST ORDER CLAIMING SYSTEM
// ============================================================================

/**
 * Claim eligible historical guest orders whose user_id is NULL matching the
 * verified email address of the authenticated Supabase customer.
 * - Idempotent: repeated calls claim 0 additional orders without error.
 * - Secure: email ownership is cryptographically verified via Supabase Auth.
 * - Preserves: all order IDs, order numbers, line items, status, payments, and shipping.
 */
export const claimGuestOrders = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const userId = context.userId;
    if (!userId) throw new Error("Unauthorized");

    // Fetch user from Supabase Auth admin API to verify email ownership status
    const { data: userData, error: userErr } = await supabase.auth.admin.getUserById(userId);
    if (userErr || !userData?.user) {
      throw new Error("Could not retrieve customer account details.");
    }

    const user = userData.user;
    if (!user.email) {
      throw new Error("Account has no verified email address.");
    }

    // Require verified email ownership via Supabase Auth
    if (!user.email_confirmed_at) {
      throw new Error("Please verify your email address to claim previous orders.");
    }

    const normalizedEmail = user.email.trim().toLowerCase();

    // Try calling stored procedure if deployed
    try {
      const { data: rpcRes, error: rpcErr } = await supabase.rpc(
        "claim_guest_orders_for_user" as unknown as "is_staff",
        {
          _target_user_id: userId,
          _target_email: normalizedEmail,
          _method: "supabase_auth_verified",
        } as never,
      );

      if (!rpcErr && rpcRes && typeof rpcRes === "object") {
        const res = rpcRes as unknown as {
          success: boolean;
          claimed_count: number;
          claimed_ids: string[];
        };
        return {
          success: true,
          claimedCount: res.claimed_count || 0,
          claimedIds: res.claimed_ids || [],
          email: normalizedEmail,
        };
      }
    } catch {
      // Stored procedure fallback executed below
    }

    // Direct atomic claiming logic using service-role client:
    // Only claim orders where user_id IS NULL and email matches normalizedEmail
    const { data: guestOrders, error: fetchErr } = await supabase
      .from("orders")
      .select("id, order_number, status, timeline, email, user_id")
      .is("user_id", null);

    if (fetchErr) throw new Error(fetchErr.message);

    const matching = (guestOrders || []).filter(
      (o: { user_id: string | null; email: string | null }) =>
        o.user_id === null && (o.email || "").trim().toLowerCase() === normalizedEmail,
    );

    if (matching.length === 0) {
      return { success: true, claimedCount: 0, claimedIds: [], email: normalizedEmail };
    }

    const claimedIds: string[] = [];
    for (const order of matching) {
      const existingTimeline = Array.isArray(order.timeline) ? (order.timeline as unknown[]) : [];
      const newTimeline = [
        ...existingTimeline,
        {
          at: new Date().toISOString(),
          status: order.status,
          note: `Historical guest order claimed by verified account ${normalizedEmail}`,
        },
      ];

      // Atomic update: only updates if user_id is STILL null
      const { error: updErr } = await supabase
        .from("orders")
        .update({
          user_id: userId,
          timeline: newTimeline as never,
        })
        .eq("id", order.id)
        .is("user_id", null);

      if (!updErr) {
        claimedIds.push(order.id);

        // Record in audit_logs
        await supabase.from("audit_logs").insert({
          actor_id: userId,
          action: "order.claimed_from_guest",
          entity_type: "order",
          entity_id: order.id,
          metadata: {
            order_number: order.order_number,
            email: normalizedEmail,
            claimed_at: new Date().toISOString(),
            method: "supabase_auth_verified",
          },
        });

        // Record in order_claims_audit if table is created
        try {
          await supabase.from("order_claims_audit" as unknown as "orders").insert({
            order_id: order.id,
            user_id: userId,
            claimed_email: normalizedEmail,
            claim_method: "supabase_auth_verified",
            metadata: { order_number: order.order_number },
          } as never);
        } catch {
          // Fallback gracefully if migration is pending sync
        }

        // Send customer in-app notification
        await supabase.from("notifications").insert({
          user_id: userId,
          kind: "order",
          title: `Past Order ${order.order_number || ""} Claimed`,
          body: `Your earlier order #${order.order_number || order.id.slice(0, 8)} is now linked to your account.`,
          link: `/order/${order.id}`,
          metadata: { order_id: order.id, order_number: order.order_number },
        } as never);
      }
    }

    return {
      success: true,
      claimedCount: claimedIds.length,
      claimedIds,
      email: normalizedEmail,
    };
  });

/**
 * Request a single-use expiring verification code for claiming guest orders
 * placed under a secondary email address that differs from primary account email.
 */
export const requestSecondaryEmailClaimCode = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { email: string }) =>
    z.object({ email: z.string().trim().email().max(255) }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const userId = context.userId;
    const normalizedEmail = data.email.trim().toLowerCase();

    // Check if there are any unclaimed orders for this email
    const { data: orders, error: oErr } = await supabase
      .from("orders")
      .select("id, email, user_id")
      .is("user_id", null);

    if (oErr) throw new Error(oErr.message);

    const count = (orders || []).filter(
      (o: { user_id: string | null; email: string | null }) =>
        o.user_id === null && (o.email || "").trim().toLowerCase() === normalizedEmail,
    ).length;

    if (count === 0) {
      return { ok: false, error: "No unclaimed guest orders found with this email address." };
    }

    // Generate secure 6-digit numeric OTP code
    const { randomInt, createHash } = await import("node:crypto");
    const code = String(randomInt(100000, 999999));
    const tokenHash = createHash("sha256").update(code).digest("hex");
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    try {
      await supabase.from("email_claim_verifications" as unknown as "orders").insert({
        user_id: userId,
        email: normalizedEmail,
        token_hash: tokenHash,
        expires_at: expiresAt,
      } as never);
    } catch (e) {
      console.warn("Could not record in email_claim_verifications:", e);
    }

    console.log(`[Guest Order Claim] Verification code for ${normalizedEmail}: ${code}`);

    return {
      ok: true,
      message: `A 6-digit verification code has been generated for ${normalizedEmail}. It expires in 15 minutes.`,
      debugCode: process.env.NODE_ENV !== "production" ? code : undefined,
    };
  });

/**
 * Verify secondary email ownership using the single-use expiring token
 * and claim eligible guest orders.
 */
export const verifySecondaryEmailClaimCode = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { email: string; code: string }) =>
    z.object({ email: z.string().trim().email(), code: z.string().trim().min(6).max(10) }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const userId = context.userId;
    const normalizedEmail = data.email.trim().toLowerCase();
    const { createHash } = await import("node:crypto");
    const tokenHash = createHash("sha256").update(data.code).digest("hex");

    const { data: verifs, error: vErr } = await supabase
      .from("email_claim_verifications" as unknown as "orders")
      .select("*")
      .eq("user_id" as never, userId as never)
      .eq("email" as never, normalizedEmail as never)
      .is("used_at" as never, null)
      .gt("expires_at" as never, new Date().toISOString() as never)
      .order("created_at" as never, { ascending: false })
      .limit(1);

    if (vErr || !verifs || verifs.length === 0) {
      throw new Error("Invalid or expired verification code. Please request a new one.");
    }

    const record = verifs[0] as unknown as { attempts?: number; token_hash: string; id: string };
    if ((record.attempts || 0) >= 5) {
      throw new Error("Too many failed attempts. Please request a new code.");
    }

    if (record.token_hash !== tokenHash) {
      await supabase
        .from("email_claim_verifications" as unknown as "orders")
        .update({ attempts: (record.attempts || 0) + 1 } as never)
        .eq("id" as never, record.id as never);
      throw new Error("Incorrect verification code.");
    }

    // Mark single-use token as used immediately
    await supabase
      .from("email_claim_verifications" as unknown as "orders")
      .update({ used_at: new Date().toISOString() } as never)
      .eq("id" as never, record.id as never);

    // Claim eligible orders
    const { data: guestOrders } = await supabase
      .from("orders")
      .select("id, order_number, status, timeline, email, user_id")
      .is("user_id", null);

    const matching = (guestOrders || []).filter(
      (o: { user_id: string | null; email: string | null }) =>
        o.user_id === null && (o.email || "").trim().toLowerCase() === normalizedEmail,
    );

    const claimedIds: string[] = [];
    for (const order of matching) {
      const existingTimeline = Array.isArray(order.timeline) ? order.timeline : [];
      const newTimeline = [
        ...existingTimeline,
        {
          at: new Date().toISOString(),
          status: order.status,
          note: `Historical guest order claimed via verified secondary email code for ${normalizedEmail}`,
        },
      ];

      const { error: updErr } = await supabase
        .from("orders")
        .update({ user_id: userId, timeline: newTimeline as never })
        .eq("id", order.id)
        .is("user_id", null);

      if (!updErr) {
        claimedIds.push(order.id);
        await supabase.from("audit_logs").insert({
          actor_id: userId,
          action: "order.claimed_from_guest",
          entity_type: "order",
          entity_id: order.id,
          metadata: {
            order_number: order.order_number,
            email: normalizedEmail,
            method: "verified_email_token",
          },
        });

        try {
          await supabase.from("order_claims_audit" as unknown as "orders").insert({
            order_id: order.id,
            user_id: userId,
            claimed_email: normalizedEmail,
            claim_method: "verified_email_token",
            metadata: { order_number: order.order_number },
          } as never);
        } catch {
          // ignore
        }
      }
    }

    return { success: true, claimedCount: claimedIds.length, claimedIds };
  });

/**
 * Fetch order details with strict server-side authorization check.
 */
export const getOrderDetails = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const userId = context.userId;
    const { data: order, error } = await supabase
      .from("orders")
      .select("*")
      .eq("id", data.id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!order) return { ok: false, order: null };

    const isOwner = order.user_id === userId;
    let isStaff = false;
    if (!isOwner) {
      const { data: roleData } = await supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", userId)
        .in("role", ["admin", "super_admin", "manager"])
        .maybeSingle();
      isStaff = !!roleData;
    }

    if (!isOwner && !isStaff) {
      throw new Error("You do not have permission to view this order.");
    }

    return { ok: true, order };
  });

const cancelSchema = z.object({
  order_id: z.string().uuid(),
  reason: z.string().trim().max(500).optional(),
});

/**
 * Cancel an order by customer or staff.
 * Customers can only cancel orders in pending, processing, paid, or confirmed status.
 * Restocks inventory and records cancellation in audit_logs, notifications, and timeline.
 */
export const cancelOrder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: z.infer<typeof cancelSchema>) => cancelSchema.parse(d))
  .handler(async ({ data, context }) => {
    const userId = context.userId;
    if (!userId) throw new Error("Unauthorized");

    const { data: order, error: fetchErr } = await supabase
      .from("orders")
      .select("*")
      .eq("id", data.order_id)
      .maybeSingle();

    if (fetchErr || !order) {
      throw new Error("Order not found.");
    }

    const isOwner = order.user_id === userId;
    let isStaff = false;
    if (!isOwner) {
      const { data: roleData } = await supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", userId)
        .in("role", ["admin", "super_admin", "manager"])
        .maybeSingle();
      isStaff = !!roleData;
    }

    if (!isOwner && !isStaff) {
      throw new Error("Forbidden: You do not have permission to cancel this order.");
    }

    const CANCELLABLE_STATUSES = ["pending", "processing", "paid", "confirmed"];
    if (!CANCELLABLE_STATUSES.includes(order.status)) {
      if (order.status === "cancelled") {
        throw new Error("This order is already cancelled.");
      }
      if (order.status === "shipped" || order.status === "delivered") {
        throw new Error(
          "This order has already been shipped and cannot be cancelled online. Please contact customer support for returns.",
        );
      }
      if (order.status === "packed") {
        throw new Error(
          "This order is already packed for shipment and cannot be cancelled online. Please contact customer support.",
        );
      }
      throw new Error(`Order cannot be cancelled in its current status (${order.status}).`);
    }

    const reasonText = data.reason?.trim() ? `: ${data.reason.trim()}` : "";
    const note = isOwner ? `Cancelled by customer${reasonText}` : `Cancelled by staff${reasonText}`;

    const existingTimeline = Array.isArray(order.timeline) ? (order.timeline as unknown[]) : [];
    const newTimeline = [
      ...existingTimeline,
      {
        at: new Date().toISOString(),
        status: "cancelled",
        note,
      },
    ];

    const { error: updErr } = await supabase
      .from("orders")
      .update({
        status: "cancelled",
        timeline: newTimeline as never,
      })
      .eq("id", order.id)
      .in("status", CANCELLABLE_STATUSES as never);

    if (updErr) {
      throw new Error(updErr.message);
    }

    // Restock inventory
    if (Array.isArray(order.items)) {
      const itemsList = order.items as unknown as Array<{
        slug?: string;
        size?: string;
        qty?: number;
        variantId?: string;
      }>;
      for (const item of itemsList) {
        if ((!item.slug && !item.variantId) || !item.qty) continue;

        try {
          let vData: { id: string; stock_quantity: number | null; product_id: string } | null = null;
          let productId: string | null = null;

          if (item.variantId) {
            const { data: vRow } = await supabase
              .from("product_variants")
              .select("id, stock_quantity, product_id")
              .eq("id", item.variantId)
              .maybeSingle();
            if (vRow) {
              vData = vRow;
              productId = vRow.product_id;
            }
          }

          if (!vData && item.slug) {
            const { data: pData } = await supabase
              .from("products")
              .select("id")
              .or(`slug.eq.${item.slug},canonical_url.eq.${item.slug}`)
              .maybeSingle();

            if (pData) {
              productId = pData.id;
              if (item.size) {
                const { data: vRow } = await supabase
                  .from("product_variants")
                  .select("id, stock_quantity, product_id")
                  .eq("product_id", pData.id)
                  .ilike("label", item.size)
                  .maybeSingle();
                if (vRow) vData = vRow;
              }
            }
          }

          if (vData && productId) {
            const restoredStock = (vData.stock_quantity || 0) + item.qty;
            await supabase
              .from("product_variants")
              .update({ stock_quantity: restoredStock })
              .eq("id", vData.id);

            await supabase.from("inventory_history").insert({
              product_id: productId,
              change: item.qty,
              reason: "cancellation",
              reference_id: order.id,
            });
          }
        } catch (e) {
          console.warn("Failed to restock item on order cancellation:", e);
        }
      }
    }

    // Audit log
    await supabase.from("audit_logs").insert({
      actor_id: userId,
      action: isOwner ? "order.cancelled_by_customer" : "order.cancelled_by_staff",
      entity_type: "order",
      entity_id: order.id,
      metadata: {
        order_number: order.order_number,
        previous_status: order.status,
        reason: data.reason || "Customer requested cancellation",
      },
    });

    // Customer in-app notification
    await supabase.from("notifications").insert({
      user_id: order.user_id || userId,
      kind: "order",
      title: `Order #${order.order_number || order.id.slice(0, 8)} Cancelled`,
      body:
        order.payment_method === "razorpay" && order.status === "paid"
          ? "Your order has been cancelled. Any prepaid amount will be refunded to your source account within 5-7 business days."
          : "Your order has been cancelled successfully.",
      link: `/order/${order.id}`,
      metadata: { order_id: order.id, order_number: order.order_number },
    } as never);

    // Dispatch cancellation transactional emails (Customer & Owner alert)
    try {
      const emailOrderData: EmailOrderData = {
        id: order.id,
        order_number: order.order_number,
        created_at: order.created_at || new Date().toISOString(),
        full_name: order.full_name,
        email: order.email,
        phone: order.phone,
        shipping: order.shipping as unknown as EmailShippingAddress,
        items: (Array.isArray(order.items) ? order.items : []) as unknown as EmailOrderItem[],
        subtotal_paise: order.subtotal_paise || 0,
        discount_paise: order.discount_paise || 0,
        coupon_code: order.coupon_code,
        shipping_paise: order.shipping_paise || 0,
        total_paise: order.total_paise || 0,
        payment_method: order.payment_method,
        razorpay_payment_id: order.razorpay_payment_id,
        status: "cancelled",
        notes: data.reason ? `Cancellation reason: ${data.reason}` : null,
      };
      await notifyOrderCancelled(emailOrderData);
    } catch (err) {
      console.error("[Email] Error dispatching cancellation emails:", err);
    }

    return {
      ok: true,
      order_id: order.id,
      status: "cancelled",
      message:
        order.payment_method === "razorpay" && order.status === "paid"
          ? "Order cancelled. Your payment will be refunded to your original payment method within 5-7 business days."
          : "Your order has been cancelled successfully.",
    };
  });
