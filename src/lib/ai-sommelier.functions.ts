import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { fetchProducts, fetchWholesaleProducts } from "./product-catalog";
import type { Product } from "./products";

const chatMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string().max(1500),
});

const askSchema = z.object({
  message: z.string().trim().min(1).max(600),
  history: z.array(chatMessageSchema).max(12).optional().default([]),
});

const quizSchema = z.object({
  wellnessGoal: z.string().trim().min(1),
  flavorPref: z.string().trim().min(1),
  usageRoutine: z.string().trim().min(1),
});

export interface AiSommelierResponse {
  ok: boolean;
  mode: "live-llm" | "realtime-catalog";
  reply: string;
  products: Product[];
  followUpChips: string[];
}

export interface QuizMatchResponse {
  ok: boolean;
  primary: Product | null;
  secondary: Product | null;
  matchScore: number;
  rationale: string;
}

function summarizeCatalogForPrompt(products: Product[]): string {
  return products
    .slice(0, 30)
    .map((p) => {
      const benefits = (p.benefits || []).slice(0, 3).join(", ");
      const sizes = (p.sizes || []).join("/");
      return `- slug="${p.slug}" | name="${p.name}" | category="${p.category}" | flora="${p.flora || "N/A"}" | price=Rs.${p.price} | sizes=[${sizes}] | wholesale=${Boolean(p.is_wholesale)} | tagline="${p.tagline}" | benefits=[${benefits}]`;
    })
    .join("\n");
}

function detectHinglish(text: string): boolean {
  const lower = text.toLowerCase();
  const hinglishTokens = [
    "kya",
    "kaise",
    "kaunsa",
    "konsa",
    "chahiye",
    "batao",
    "btao",
    "liye",
    "mera",
    "meri",
    "pet",
    "khansi",
    "gala",
    "shahad",
    "honey lena",
    "kitna",
    "rate",
    "bhai",
    "yaar",
    "hai",
    "hu ",
    "nahi",
    "accha",
    "sasta",
    "andar",
  ];
  return hinglishTokens.some((t) => lower.includes(t));
}

function extractBudget(text: string): number | null {
  const match = text.match(/(?:under|below|less than|within|upto|up to|ke andar|se kam|max)\s*(?:rs\.?|inr|₹)?\s*(\d{2,5})/i)
    || text.match(/(?:rs\.?|inr|₹)\s*(\d{2,5})\s*(?:under|below|ke andar|tak)/i);
  if (!match) return null;
  const val = Number(match[1]);
  return Number.isFinite(val) && val > 0 ? val : null;
}

async function tryExternalLlm(
  message: string,
  history: Array<{ role: "user" | "assistant"; text: string }>,
  catalog: Product[],
): Promise<{ reply: string; recommendedSlugs: string[]; followUpChips: string[] } | null> {
  const systemPrompt = `You are the live AI Honey Sommelier for Saurashtra Honey (saurashtrahoney.com), Gujarat's trusted raw, unpasteurized, NABL lab-tested honey farm.
Store facts:
- Harvested raw & unheated (below 35°C) with natural pollen & enzymes intact.
- Never give honey to infants under 12 months (1 year).
- Natural crystallization proves raw purity (warm jar in <40°C water bowl, never microwave).
- Free shipping on orders ₹799+; ₹49 shipping below ₹799. Ships in 24-48 hrs. COD available with instant WhatsApp OTP confirmation. Customer care WhatsApp: +91 96646 37665.
- Match the user's language naturally (English or warm Hinglish if user writes in Hinglish).
- ONLY recommend slugs from the LIVE CATALOG below. Never invent products or prices.

LIVE CATALOG:
${summarizeCatalogForPrompt(catalog)}

Return strict JSON ONLY with shape:
{"reply": "concise helpful answer (2-4 sentences)", "recommendedSlugs": ["exact-slug-1", "exact-slug-2"], "followUpChips": ["short follow-up 1", "short follow-up 2"]}`;

  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (geminiKey) {
    try {
      const contents = [
        ...history.slice(-6).map((m) => ({
          role: m.role === "user" ? "user" : "model",
          parts: [{ text: m.text }],
        })),
        { role: "user", parts: [{ text: message }] },
      ];
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents,
            generationConfig: {
              temperature: 0.4,
              responseMimeType: "application/json",
            },
          }),
        },
      );
      if (res.ok) {
        const json = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText) {
          const parsed = JSON.parse(rawText) as {
            reply?: string;
            recommendedSlugs?: string[];
            followUpChips?: string[];
          };
          if (parsed.reply) {
            return {
              reply: parsed.reply,
              recommendedSlugs: Array.isArray(parsed.recommendedSlugs) ? parsed.recommendedSlugs : [],
              followUpChips: Array.isArray(parsed.followUpChips) ? parsed.followUpChips.slice(0, 3) : [],
            };
          }
        }
      }
    } catch {
      // Fall through to OpenAI or live catalog reasoning
    }
  }

  const openaiKey = (process.env.OPENAI_API_KEY || "").trim();
  if (openaiKey) {
    try {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${openaiKey}`,
        },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          model: "gpt-4o-mini",
          temperature: 0.4,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            ...history.slice(-6).map((m) => ({ role: m.role, content: m.text })),
            { role: "user", content: message },
          ],
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const rawText = json.choices?.[0]?.message?.content;
        if (rawText) {
          const parsed = JSON.parse(rawText) as {
            reply?: string;
            recommendedSlugs?: string[];
            followUpChips?: string[];
          };
          if (parsed.reply) {
            return {
              reply: parsed.reply,
              recommendedSlugs: Array.isArray(parsed.recommendedSlugs) ? parsed.recommendedSlugs : [],
              followUpChips: Array.isArray(parsed.followUpChips) ? parsed.followUpChips.slice(0, 3) : [],
            };
          }
        }
      }
    } catch {
      // Fall through to live catalog reasoning
    }
  }

  return null;
}

function scoreProductsForQuery(query: string, catalog: Product[]): Product[] {
  const q = query.toLowerCase();
  const budget = extractBudget(q);
  const wantsBulk = /\b(bulk|wholesale|28\s*kg|10\s*kg|bucket|tin)\b/i.test(q);

  let pool = catalog.filter((p) => (wantsBulk ? true : !p.is_wholesale));
  if (budget !== null) {
    const withinBudget = pool.filter((p) => p.price <= budget);
    if (withinBudget.length > 0) pool = withinBudget;
  }

  const scored = pool.map((p) => {
    let score = 0;
    const hay = `${p.name} ${p.slug} ${p.category} ${p.flora || ""} ${p.tagline} ${p.description} ${(p.benefits || []).join(" ")}`.toLowerCase();

    if (wantsBulk && p.is_wholesale) score += 25;

    // Direct token matches against live product fields
    const tokens = q.split(/\W+/).filter((w) => w.length >= 3);
    for (const tok of tokens) {
      if (p.name.toLowerCase().includes(tok)) score += 12;
      else if ((p.flora || "").toLowerCase().includes(tok)) score += 10;
      else if (hay.includes(tok)) score += 4;
    }

    // Semantic wellness / use-case matching
    if (/(acidity|gas|bloating|digest|gut|stomach|pet|ajwain|constipat|weight|fat|slim)/i.test(q)) {
      if (hay.includes("ajwain")) score += 18;
      if (hay.includes("fennel")) score += 10;
    }
    if (/(cool|throat|cough|cold|summer|heat|khansi|gala|fennel|saunf|soothe)/i.test(q)) {
      if (hay.includes("fennel")) score += 18;
      if (hay.includes("ajwain")) score += 9;
    }
    if (/(immunity|daily|family|kid|child|morning|breakfast|multiflora|energy|weakness|everyday)/i.test(q)) {
      if (hay.includes("multiflora")) score += 16;
      if (hay.includes("pollen")) score += 10;
    }
    if (/(gift|hamper|combo|diwali|wedding|present|pack|dipper|festival)/i.test(q)) {
      if (p.category.toLowerCase().includes("gift") || hay.includes("hamper") || hay.includes("combo")) {
        score += 18;
      }
    }
    if (/(gulkand|rose|skin|glow|beauty|cream|gel|wax|candle|foot|soft)/i.test(q)) {
      if (hay.includes("gulkand") || hay.includes("soft") || hay.includes("foot") || hay.includes("wax")) {
        score += 18;
      }
    }
    if (/(pollen|protein|gym|workout|superfood|athlete|stamina)/i.test(q)) {
      if (hay.includes("pollen")) score += 22;
    }
    if (/\b250\s*g|\b250gm\b/i.test(q) && /250/i.test(p.name + p.slug)) score += 8;
    if (/\b500\s*g|\b500gm\b/i.test(q) && /500/i.test(p.name + p.slug)) score += 8;
    if (/\b1\s*kg|\b1kg\b/i.test(q) && /1\s*kg/i.test(p.name + p.slug)) score += 8;

    return { product: p, score };
  });

  scored.sort((a, b) => b.score - a.score || a.product.price - b.product.price);
  const top = scored.filter((s) => s.score > 0).slice(0, 2).map((s) => s.product);
  if (top.length > 0) return top;

  // Fallback to signature bestsellers from live catalog
  const sig = pool.filter((p) =>
    ["multiflora-honey-500GM", "ajwain-honey-500", "fennel-honey-500GM", "Gift Hamper 250g"].some(
      (s) => p.slug.toLowerCase() === s.toLowerCase(),
    ),
  );
  return (sig.length > 0 ? sig : pool).slice(0, 2);
}

function buildRealtimeReply(
  message: string,
  history: Array<{ role: "user" | "assistant"; text: string }>,
  catalog: Product[],
): { reply: string; products: Product[]; followUpChips: string[] } {
  const combinedContext = `${history.slice(-2).map((h) => h.text).join(" ")} ${message}`.trim();
  const q = message.toLowerCase();
  const hinglish = detectHinglish(message);
  const budget = extractBudget(message);
  const matched = scoreProductsForQuery(combinedContext, catalog);
  const p1 = matched[0];
  const p2 = matched[1];

  // 1. Infant safety
  if (/(baby|infant|newborn|month old|bacch|months|6 month|1 year|toddler)/i.test(q)) {
    return {
      reply: hinglish
        ? "1 saal (12 months) se chote bachon ko kisi bhi tarah ka honey nahi dena chahiye. Lekin 1 saal se bade bachon ke liye hamara raw Multiflora ya Fennel Honey rozana immunity aur healthy energy ke liye bilkul safe hai."
        : "In line with pediatric safety guidelines, honey should never be given to infants under 12 months. For children aged 1 year and older, our gentle Multiflora Honey and Fennel Honey are safe, unheated, and packed with natural nutrition.",
      products: matched.filter((p) => !p.is_wholesale),
      followUpChips: ["Best honey for daily immunity?", "How to check lab purity?", "Show 250g starter jars"],
    };
  }

  // 2. Crystallization / Freezing / Raw Purity
  if (/(crystal|crystalliz|jam |freeze|sugar|adulter|pure|purity|test|lab|nabl|fake|original|asli|hmf|unheated)/i.test(q)) {
    return {
      reply: hinglish
        ? "Raw aur unheated honey ka thand me jamna (crystallization) iski 100% asli shuddhata ka saboot hai! Commercial brands honey ko 70-80°C par garam karke polish kar dete hain, jabki hamara har batch NABL lab tested hai aur 35°C se niche raw rakha jata hai. Jamne par jar ko bas gungune paani (<40°C) me rakhein."
        : "Natural crystallization is actually the strongest sign of real, unpasteurized raw honey! Every Saurashtra Honey batch is NABL lab-tested for moisture (<20%), low HMF, natural pollen count, and zero added sugar syrup. To soften crystallized honey, warm the closed glass jar gently in a bowl of warm water (below 40°C).",
      products: matched,
      followUpChips: ["Which honey helps with digestion?", "Do you have Cash on Delivery?", "Show combo packs"],
    };
  }

  // 3. Delivery, COD, WhatsApp OTP, Shipping
  if (/(cod|cash on delivery|shipping|deliver|otp|whatsapp|track|return|cancel|order|free shipping)/i.test(q)) {
    return {
      reply: hinglish
        ? "Haan ji! ₹799 se upar ke sabhi orders par FREE shipping hai (usse kam par sirf ₹49), aur order 24-48 ghante me dispatch hota hai. Cash on Delivery (COD) bhi available hai jisme aapke WhatsApp par instant OTP aata hai aur order turant confirm ho jata hai."
        : "Yes! We offer FREE shipping on orders of ₹799+ (₹49 below ₹799) with fast 24–48 hour dispatch across India. Cash on Delivery is available with instant WhatsApp OTP confirmation, and prepaid Razorpay orders get hassle-free checkout too.",
      products: matched,
      followUpChips: ["Show combos for free shipping (₹799+)", "Show 500g raw honey jars", "Best gift hampers"],
    };
  }

  // 4. Wholesale / Bulk
  if (/(bulk|wholesale|28\s*kg|10\s*kg|resell|hotel|bakery|distributor)/i.test(q)) {
    return {
      reply: hinglish
        ? `Bulk aur commercial orders ke liye hamare paas 28 Kg Multiflora, Ajwain, aur Fennel Honey buckets aur 10 Kg Beeswax directly farm rates par available hain${p1 ? ` (jaise ${p1.name} ₹${p1.price.toLocaleString()})` : ""}. Aap Bulk & Gifting page ya WhatsApp (+91 96646 37665) par bhi quote le sakte hain.`
        : `For commercial kitchens, brands, and distributors, we supply direct farm-rate 28 Kg honey buckets (Multiflora, Ajwain, Fennel) and 10 Kg Beeswax. ${p1 ? `${p1.name} is currently live at ₹${p1.price.toLocaleString()}.` : ""} Check the options below or contact our bulk desk.`,
      products: matched,
      followUpChips: ["Show retail 1kg jars instead", "Are bulk batches NABL lab tested?", "Shipping timeline for bulk"],
    };
  }

  // 5. Acidity / Digestion / Weight Loss
  if (/(acidity|gas|bloating|digest|gut|stomach|pet|ajwain|weight|fat|slim)/i.test(q)) {
    return {
      reply: hinglish
        ? `Pet, acidity, gas aur digestion ke liye hamara ${p1?.name || "Ajwain Honey"} best hai — isme natural thymol aur raw enzymes hote hain. Subah khali pet gungune paani me 1 chammach lene se acidity, bloating aur metabolism me bohot fayda milta hai.`
        : `For acidity, bloating, digestion, and morning metabolism support, we recommend ${p1?.name || "Ajwain Honey"}. Harvested from Gujarat's carom (ajwain) blossoms, it is naturally rich in thymol and living enzymes—best taken as 1 teaspoon in lukewarm water on an empty stomach.`,
      products: matched,
      followUpChips: ["How much Ajwain Honey should I take daily?", "Show Ajwain Honey + Dipper combo", "What about cooling Fennel Honey?"],
    };
  }

  // 6. Cooling / Throat / Cough
  if (/(cool|throat|cough|cold|summer|heat|khansi|gala|fennel|saunf)/i.test(q)) {
    return {
      reply: hinglish
        ? `Gale ki kharash, khansi aur body cooling ke liye ${p1?.name || "Fennel Honey"} (Saunf Honey) best choice hai. Iska mild, soothing taste thandak deta hai aur raat ko sone se pehle ya chai/gungune paani me bohot accha lagta hai.`
        : `For throat soothing, seasonal cough relief, and digestive cooling, ${p1?.name || "Fennel Honey"} is ideal. Its gentle, naturally sweet fennel profile calms irritation while keeping raw antioxidants intact.`,
      products: matched,
      followUpChips: ["Compare Fennel vs Multiflora Honey", "Show 250g pack price", "How to store raw honey?"],
    };
  }

  // 7. Gifting / Combos / Budget
  if (/(gift|hamper|combo|diwali|wedding|pack|dipper|under|below|sasta|andar)/i.test(q)) {
    const budgetNote = budget ? ` within ₹${budget}` : "";
    return {
      reply: hinglish
        ? `${budget ? `₹${budget} ke andar` : "Gifting aur combos me"} abhi hamare live catalog me ${p1?.name || "Gift Hamper"} (₹${p1?.price ?? ""})${p2 ? ` aur ${p2.name} (₹${p2.price})` : ""} available hain. Neeche se aap seedhe Cart me add kar sakte hain!`
        : `Here are the top live ${budget ? "budget" : "combo & gift"} picks${budgetNote} straight from our catalog right now${p1 ? ` — starting with ${p1.name} at ₹${p1.price}` : ""}. Tap below to add directly to your cart!`,
      products: matched,
      followUpChips: ["Combos under ₹500", "Free shipping packs (₹799+)", "Corporate bulk gifting"],
    };
  }

  // 8. General live product recommendation (Gulkand, Bee Pollen, Skin Gel, Wax, Multiflora, etc.)
  return {
    reply: hinglish
      ? `Hamare live catalog ke hisaab se aapke liye ${p1?.name || "Multiflora Honey"}${p1 ? ` (₹${p1.price})` : ""}${p2 ? ` aur ${p2.name} (₹${p2.price})` : ""} bilkul sahi match hain. Har jar 100% raw, unheated aur NABL lab certified hai — neeche se turant explore ya Add to Cart kar sakte hain!`
      : `Based on our live harvest catalog right now, I recommend ${p1?.name || "Multiflora Honey"}${p1 ? ` (₹${p1.price})` : ""}${p2 ? ` and ${p2.name} (₹${p2.price})` : ""}. Every batch is 100% raw, unpasteurized, and NABL lab-tested for purity.`,
    products: matched,
    followUpChips: ["Best for acidity & digestion", "Show gift hampers & combos", "Why does raw honey crystallize?"],
  };
}

export const askAiSommelier = createServerFn({ method: "POST" })
  .inputValidator((d: z.infer<typeof askSchema>) => askSchema.parse(d))
  .handler(async ({ data }): Promise<AiSommelierResponse> => {
    const [retail, wholesale] = await Promise.all([
      fetchProducts().catch(() => [] as Product[]),
      fetchWholesaleProducts().catch(() => [] as Product[]),
    ]);

    const seen = new Set<string>();
    const fullCatalog: Product[] = [];
    for (const p of [...retail, ...wholesale]) {
      if (!seen.has(p.slug)) {
        seen.add(p.slug);
        fullCatalog.push(p);
      }
    }

    // 1. Try real generative LLM (Gemini or OpenAI) if configured
    const llmResult = await tryExternalLlm(data.message, data.history || [], fullCatalog);
    if (llmResult) {
      const matchedProducts = llmResult.recommendedSlugs
        .map((s) => fullCatalog.find((p) => p.slug.toLowerCase() === s.toLowerCase()))
        .filter((p): p is Product => Boolean(p))
        .slice(0, 3);

      return {
        ok: true,
        mode: "live-llm",
        reply: llmResult.reply,
        products:
          matchedProducts.length > 0
            ? matchedProducts
            : scoreProductsForQuery(data.message, fullCatalog),
        followUpChips:
          llmResult.followUpChips.length > 0
            ? llmResult.followUpChips
            : ["Best for digestion?", "Show gift hampers", "COD & shipping info"],
      };
    }

    // 2. Real-time live Supabase catalog & apiary reasoning engine
    const rt = buildRealtimeReply(data.message, data.history || [], fullCatalog);
    return {
      ok: true,
      mode: "realtime-catalog",
      reply: rt.reply,
      products: rt.products,
      followUpChips: rt.followUpChips,
    };
  });

export const matchHoneyQuiz = createServerFn({ method: "POST" })
  .inputValidator((d: z.infer<typeof quizSchema>) => quizSchema.parse(d))
  .handler(async ({ data }): Promise<QuizMatchResponse> => {
    const retail = await fetchProducts().catch(() => [] as Product[]);
    const pool = retail.filter((p) => !p.is_wholesale);

    let keywordQuery = "";
    let matchScore = 96;
    let rationale =
      "A versatile 100% raw, unheated Saurashtra harvest ideal for daily vitality and family wellness.";

    if (data.wellnessGoal === "digestion" || data.flavorPref === "herbal") {
      keywordQuery = "ajwain 500gm digestion acidity";
      matchScore = 99;
      rationale =
        "Rich in natural thymol and living enzymes from Gujarat's blooming carom (ajwain) fields—ideal for soothing acidity, bloating, and gut comfort.";
    } else if (data.wellnessGoal === "cooling" || data.flavorPref === "subtle") {
      keywordQuery = "fennel 500gm cooling throat";
      matchScore = 98;
      rationale =
        "Harvested from Gujarat's aromatic fennel fields, prized for natural cooling relief, smooth sweetness, and throat comfort.";
    } else if (data.wellnessGoal === "combos" || data.flavorPref === "combo" || data.usageRoutine === "gourmet") {
      keywordQuery = "gift hamper combo dipper";
      matchScore = 98;
      rationale =
        "Curated directly from our live collection—enjoy multiple floral varieties or artisanal gift hampers perfect for tasting and sharing.";
    } else if (data.wellnessGoal === "specialty" || data.flavorPref === "floral") {
      keywordQuery = "gulkand bee pollen rose";
      matchScore = 97;
      rationale =
        "Packed with raw apiary superfoods and botanical nectar for deep daily nourishment, stamina, and gourmet enjoyment.";
    } else {
      keywordQuery = "multiflora 500gm daily immunity";
      matchScore = 97;
      rationale =
        "Our signature broad-spectrum wildflower harvest—unpasteurized, NABL lab-tested, and rich in natural antioxidants for daily immunity.";
    }

    if (data.usageRoutine === "morning") {
      rationale += " Ideal for your morning lukewarm water ritual.";
    } else if (data.usageRoutine === "breakfast") {
      rationale += " Smooth, pourable texture makes it delicious over warm milk, oats, and toast.";
    }

    const matched = scoreProductsForQuery(keywordQuery, pool);
    const primary = matched[0] || pool[0] || null;
    const secondary =
      matched[1] || pool.find((p) => p.slug !== primary?.slug) || null;

    return {
      ok: true,
      primary,
      secondary,
      matchScore,
      rationale,
    };
  });
