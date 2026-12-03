import React, { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  Sparkles,
  Bot,
  ArrowRight,
  RotateCcw,
  MessageSquare,
  X,
  ShoppingCart,
  ShieldCheck,
  Droplets,
  Flower2,
  Beaker,
  Flame,
  Send,
  Loader2,
  Gift,
} from "lucide-react";
import { useCart } from "@/lib/cart";
import { type Product } from "@/lib/products";
import { askAiSommelier, matchHoneyQuiz } from "@/lib/ai-sommelier.functions";
import { toast } from "sonner";

export type AiHoneyFinderProps = {
  products?: Product[];
  triggerVariant?: "button" | "banner" | "floating";
  className?: string;
};

type QuizStep = "wellness" | "flavor" | "usage" | "result";

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  products?: Product[];
  followUpChips?: string[];
};

const STARTER_PROMPTS = [
  "Acidity & digestion ke liye best honey?",
  "Gift hampers or combos under ₹600",
  "Best honey for daily immunity & kids",
  "Why does raw honey crystallize?",
  "Bulk 28kg wholesale rate?",
];

const INITIAL_CHAT_MESSAGE: ChatMessage = {
  id: "welcome",
  role: "assistant",
  text: "Namaste! I'm your live Saurashtra Honey AI Sommelier. Ask me anything in English or Hinglish about acidity & digestion, kids immunity, NABL lab purity, WhatsApp COD, gift hampers, or live jar prices!",
  followUpChips: STARTER_PROMPTS.slice(0, 4),
};

export function AiHoneyFinder({
  products = [],
  triggerVariant = "button",
  className = "",
}: AiHoneyFinderProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"ask" | "quiz">("ask");

  // Live AI Chat state
  const askAiFn = useServerFn(askAiSommelier);
  const matchQuizFn = useServerFn(matchHoneyQuiz);
  const [messages, setMessages] = useState<ChatMessage[]>([INITIAL_CHAT_MESSAGE]);
  const [chatInput, setChatInput] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  // Quiz state
  const [step, setStep] = useState<QuizStep>("wellness");
  const [wellnessGoal, setWellnessGoal] = useState<string>("");
  const [flavorPref, setFlavorPref] = useState<string>("");
  const [usageRoutine, setUsageRoutine] = useState<string>("");
  const [quizBusy, setQuizBusy] = useState(false);
  const [recommendation, setRecommendation] = useState<{
    primary: Product | null;
    secondary: Product | null;
    matchScore: number;
    rationale: string;
  } | null>(null);

  const { add, setOpen: setCartOpen } = useCart();

  useEffect(() => {
    if (isOpen && activeTab === "ask") {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, chatBusy, isOpen, activeTab]);

  const resetQuiz = () => {
    setStep("wellness");
    setWellnessGoal("");
    setFlavorPref("");
    setUsageRoutine("");
    setRecommendation(null);
  };

  const resetChat = () => {
    setMessages([INITIAL_CHAT_MESSAGE]);
    setChatInput("");
  };

  const handleSendChat = async (customText?: string) => {
    const query = (customText ?? chatInput).trim();
    if (!query || chatBusy) return;

    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: "user",
      text: query,
    };

    const nextMessages = [...messages, userMsg];
    setMessages(nextMessages);
    if (!customText) setChatInput("");
    setChatBusy(true);

    try {
      const historyPayload = nextMessages
        .filter((m) => m.id !== "welcome")
        .slice(-8)
        .map((m) => ({ role: m.role, text: m.text }));

      const res = await askAiFn({
        data: { message: query, history: historyPayload },
      });

      const assistantMsg: ChatMessage = {
        id: `a_${Date.now()}`,
        role: "assistant",
        text: res.reply,
        products: res.products,
        followUpChips: res.followUpChips,
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } catch {
      const fallbackProd = products[0];
      setMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now()}`,
          role: "assistant",
          text: "Sorry, I hit a brief connection hiccup checking our live catalog. You can try asking again or message our Apiary Care team on WhatsApp (+91 96646 37665).",
          products: fallbackProd ? [fallbackProd] : [],
          followUpChips: ["Best honey for acidity?", "Show gift hampers"],
        },
      ]);
    } finally {
      setChatBusy(false);
    }
  };

  const handleCompleteQuiz = async (routineId: string) => {
    setUsageRoutine(routineId);
    setStep("result");
    setQuizBusy(true);
    try {
      const res = await matchQuizFn({
        data: {
          wellnessGoal: wellnessGoal || "immunity",
          flavorPref: flavorPref || "classic",
          usageRoutine: routineId,
        },
      });
      setRecommendation({
        primary: res.primary,
        secondary: res.secondary,
        matchScore: res.matchScore,
        rationale: res.rationale,
      });
    } catch {
      const primary = products[0] || null;
      const secondary = products[1] || null;
      setRecommendation({
        primary,
        secondary,
        matchScore: 96,
        rationale:
          "Pure, unpasteurized, NABL lab-tested Saurashtra Honey crafted for everyday natural vitality.",
      });
    } finally {
      setQuizBusy(false);
    }
  };

  const handleAddToCart = (prod: Product) => {
    add(prod, prod.sizes?.[0] || "500g", 1);
    toast.success(`Added ${prod.name} to cart!`);
    setIsOpen(false);
    setCartOpen(true);
  };

  return (
    <>
      {/* Trigger Rendering */}
      {triggerVariant === "floating" && (
        <button
          onClick={() => {
            setActiveTab("ask");
            setIsOpen(true);
          }}
          className={`fixed bottom-24 right-4 z-40 bg-[#2B2118] text-[#FDFBF7] border border-[#D97706]/40 shadow-xl rounded-full px-4 py-3 flex items-center gap-2.5 transition-all duration-300 hover:scale-105 hover:bg-[#3d2e23] hover:border-[#D97706] group ${className}`}
          aria-label="Open Live AI Honey Sommelier"
        >
          <div className="size-7 rounded-full bg-[#D97706] text-white flex items-center justify-center shadow-inner group-hover:rotate-12 transition-transform relative">
            <Sparkles className="size-4 animate-pulse" />
            <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-emerald-400 ring-2 ring-[#2B2118]" />
          </div>
          <div className="text-left hidden sm:block pr-1">
            <span className="block text-[10px] uppercase font-bold tracking-wider text-[#D97706]">
              Live AI Chat
            </span>
            <span className="block text-xs font-semibold">Ask Honey Sommelier</span>
          </div>
        </button>
      )}

      {triggerVariant === "banner" && (
        <div
          className={`bg-gradient-to-r from-[#2B2118] via-[#3B2C21] to-[#2B2118] rounded-2xl p-6 md:p-8 text-[#FDFBF7] border border-[#D97706]/30 shadow-md relative overflow-hidden my-8 ${className}`}
        >
          <div className="absolute -right-8 -top-8 size-48 rounded-full bg-[#D97706]/10 blur-2xl pointer-events-none" />
          <div className="relative z-10 flex flex-col md:flex-row items-center justify-between gap-6">
            <div className="space-y-2 text-center md:text-left">
              <div className="inline-flex items-center gap-2 bg-[#D97706]/20 text-[#D97706] border border-[#D97706]/30 px-3 py-1 rounded-full text-xs font-bold tracking-widest uppercase">
                <Sparkles className="size-3.5" /> LIVE AI HONEY SOMMELIER
              </div>
              <h3 className="font-serif text-2xl md:text-3xl text-white font-bold leading-tight">
                Not sure which raw harvest fits your routine?
              </h3>
              <p className="text-sm text-[#FDFBF7]/80 max-w-xl">
                Chat live with our AI Sommelier in English or Hinglish for instant jar picks, live
                prices, and lab purity facts—or take the 3-step matcher.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              <button
                onClick={() => {
                  setActiveTab("ask");
                  setIsOpen(true);
                }}
                className="bg-[#D97706] hover:bg-[#B45309] text-white font-bold px-6 py-3.5 rounded-full text-xs tracking-widest uppercase transition-all shadow-md hover:shadow-lg hover:scale-105 whitespace-nowrap flex items-center gap-2"
              >
                CHAT WITH AI NOW <ArrowRight className="size-4" />
              </button>
              <button
                onClick={() => {
                  resetQuiz();
                  setActiveTab("quiz");
                  setIsOpen(true);
                }}
                className="bg-white/10 hover:bg-white/20 text-[#FDFBF7] border border-white/20 font-bold px-5 py-3.5 rounded-full text-xs tracking-widest uppercase transition-all whitespace-nowrap"
              >
                3-STEP MATCHER
              </button>
            </div>
          </div>
        </div>
      )}

      {triggerVariant === "button" && (
        <button
          onClick={() => {
            setActiveTab("ask");
            setIsOpen(true);
          }}
          className={`inline-flex items-center gap-2 bg-[#FDFBF7] border border-[#D97706]/40 hover:border-[#D97706] text-[#2B2118] hover:text-[#D97706] px-4 py-2 rounded-full text-xs font-bold tracking-wider transition-all shadow-sm ${className}`}
        >
          <span className="size-2 rounded-full bg-emerald-500 animate-pulse" />
          <Sparkles className="size-3.5 text-[#D97706]" />
          <span>LIVE AI SOMMELIER</span>
        </button>
      )}

      {/* Sommelier Modal Dialog */}
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/60 backdrop-blur-sm animate-fade-in">
          <div
            className="bg-[#FDFBF7] text-[#2B2118] w-full max-w-2xl rounded-3xl shadow-2xl border border-[#D97706]/30 overflow-hidden flex flex-col max-h-[90vh]"
            role="dialog"
            aria-modal="true"
          >
            {/* Header */}
            <div className="bg-[#2B2118] text-[#FDFBF7] px-5 sm:px-6 py-4 flex items-center justify-between border-b border-[#D97706]/20 shrink-0">
              <div className="flex items-center gap-3">
                <div className="size-9 rounded-full bg-[#D97706] text-white flex items-center justify-center shadow-sm relative">
                  <Bot className="size-5" />
                  <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-emerald-400 ring-2 ring-[#2B2118]" />
                </div>
                <div>
                  <h2 className="font-serif text-base sm:text-lg font-bold flex items-center gap-2 text-white">
                    Saurashtra Honey AI Sommelier
                    <span className="text-[10px] bg-emerald-500/20 text-emerald-300 border border-emerald-400/30 px-2 py-0.5 rounded-full uppercase tracking-wider font-sans font-bold">
                      Live
                    </span>
                  </h2>
                  <p className="text-xs text-[#FDFBF7]/70">
                    Real-time catalog guide • English &amp; Hinglish
                  </p>
                </div>
              </div>
              <button
                onClick={() => setIsOpen(false)}
                className="size-8 rounded-full bg-white/10 hover:bg-white/20 text-[#FDFBF7] flex items-center justify-center transition-colors"
                aria-label="Close"
              >
                <X className="size-4" />
              </button>
            </div>

            {/* Sub-nav Tabs */}
            <div className="flex items-center justify-between border-b border-border/80 bg-[#F4EFEA] px-4 sm:px-6 pt-1 shrink-0">
              <div className="flex">
                <button
                  onClick={() => setActiveTab("ask")}
                  className={`flex items-center gap-2 px-3 sm:px-4 py-3 text-xs font-bold tracking-wider uppercase border-b-2 transition-all ${
                    activeTab === "ask"
                      ? "border-[#D97706] text-[#D97706]"
                      : "border-transparent text-[#6B6257] hover:text-[#2B2118]"
                  }`}
                >
                  <MessageSquare className="size-4" />
                  Live AI Chat
                </button>
                <button
                  onClick={() => setActiveTab("quiz")}
                  className={`flex items-center gap-2 px-3 sm:px-4 py-3 text-xs font-bold tracking-wider uppercase border-b-2 transition-all ${
                    activeTab === "quiz"
                      ? "border-[#D97706] text-[#D97706]"
                      : "border-transparent text-[#6B6257] hover:text-[#2B2118]"
                  }`}
                >
                  <Sparkles className="size-4" />
                  3-Step Matcher
                </button>
              </div>
              {activeTab === "ask" && messages.length > 1 && (
                <button
                  type="button"
                  onClick={resetChat}
                  className="text-[11px] font-bold text-[#6B6257] hover:text-[#D97706] inline-flex items-center gap-1 py-1"
                >
                  <RotateCcw className="size-3" /> New Chat
                </button>
              )}
            </div>

            {/* Modal Body */}
            {activeTab === "ask" ? (
              <div className="flex flex-col flex-1 min-h-0">
                <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
                  {messages.map((msg, mIdx) => {
                    const isLatestAssistant =
                      msg.role === "assistant" && mIdx === messages.length - 1;
                    return (
                      <div
                        key={msg.id}
                        className={`flex flex-col ${
                          msg.role === "user" ? "items-end" : "items-start"
                        }`}
                      >
                        <div
                          className={`max-w-[88%] rounded-2xl px-4 py-3 text-xs sm:text-sm leading-relaxed shadow-xs ${
                            msg.role === "user"
                              ? "bg-[#2B2118] text-[#FDFBF7] rounded-br-sm"
                              : "bg-white border border-border/80 text-[#2B2118] rounded-bl-sm"
                          }`}
                        >
                          <p className="whitespace-pre-wrap">{msg.text}</p>

                          {/* Live recommended product cards */}
                          {msg.products && msg.products.length > 0 && (
                            <div className="mt-3 pt-3 border-t border-border/60 grid gap-2.5">
                              {msg.products.map((prod) => (
                                <div
                                  key={prod.slug}
                                  className="flex items-center gap-3 bg-[#FAF7F2] border border-border/80 rounded-xl p-2.5"
                                >
                                  {prod.image && (
                                    <img
                                      src={prod.image}
                                      alt={prod.name}
                                      className="size-12 rounded-lg object-cover shrink-0 border border-border/60"
                                    />
                                  )}
                                  <div className="flex-1 min-w-0">
                                    <div className="text-[10px] uppercase tracking-wider font-bold text-[#D97706] truncate">
                                      {prod.flora || prod.category}
                                    </div>
                                    <div className="font-serif font-bold text-sm text-[#2B2118] truncate">
                                      {prod.name}
                                    </div>
                                    <div className="text-xs font-bold text-[#3B5241]">
                                      ₹{prod.price.toLocaleString()}
                                    </div>
                                  </div>
                                  <div className="flex flex-col sm:flex-row items-end sm:items-center gap-1.5 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => handleAddToCart(prod)}
                                      className="inline-flex items-center gap-1 bg-[#D97706] hover:bg-[#B45309] text-white text-[10px] font-bold tracking-wider uppercase px-2.5 py-1.5 rounded-lg transition-colors"
                                    >
                                      <ShoppingCart className="size-3" /> Add
                                    </button>
                                    <Link
                                      to="/product/$slug"
                                      params={{ slug: prod.slug }}
                                      onClick={() => setIsOpen(false)}
                                      className="text-[11px] font-bold text-[#2B2118] hover:text-[#D97706] px-2 py-1"
                                    >
                                      View →
                                    </Link>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>

                        {/* Quick follow-up chips on latest assistant reply */}
                        {isLatestAssistant &&
                          !chatBusy &&
                          msg.followUpChips &&
                          msg.followUpChips.length > 0 && (
                            <div className="mt-2.5 flex flex-wrap gap-1.5 max-w-[95%]">
                              {msg.followUpChips.map((chip) => (
                                <button
                                  key={chip}
                                  type="button"
                                  onClick={() => void handleSendChat(chip)}
                                  className="text-[11px] font-medium bg-white hover:bg-[#FAF7F2] text-[#2B2118] border border-[#D97706]/40 hover:border-[#D97706] rounded-full px-3 py-1 transition-colors shadow-2xs"
                                >
                                  {chip}
                                </button>
                              ))}
                            </div>
                          )}
                      </div>
                    );
                  })}

                  {chatBusy && (
                    <div className="flex items-start">
                      <div className="bg-white border border-border/80 rounded-2xl rounded-bl-sm px-4 py-3 text-xs text-[#6B6257] inline-flex items-center gap-2 shadow-xs">
                        <Loader2 className="size-3.5 animate-spin text-[#D97706]" />
                        <span>Checking live harvest catalog…</span>
                      </div>
                    </div>
                  )}
                  <div ref={chatEndRef} />
                </div>

                {/* Live Chat Input Bar */}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSendChat();
                  }}
                  className="p-3 sm:p-4 border-t border-border/80 bg-white flex items-center gap-2 shrink-0"
                >
                  <input
                    type="text"
                    placeholder="Ask anything (e.g. 'acidity ke liye', 'gift under 600', 'price of 1kg')..."
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    disabled={chatBusy}
                    className="flex-1 bg-[#FAF7F2] border border-border rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:border-[#D97706]"
                  />
                  <button
                    type="submit"
                    disabled={chatBusy || !chatInput.trim()}
                    className="bg-[#2B2118] hover:bg-[#D97706] disabled:opacity-50 text-white rounded-xl px-4 py-2.5 text-xs font-bold tracking-wider uppercase inline-flex items-center gap-1.5 transition-colors shrink-0"
                  >
                    <Send className="size-3.5" />
                    <span className="hidden sm:inline">Ask AI</span>
                  </button>
                </form>
              </div>
            ) : (
              <div className="p-5 sm:p-6 overflow-y-auto flex-1">
                {/* Step 1: Wellness Goal */}
                {step === "wellness" && (
                  <div className="space-y-4">
                    <div className="flex items-center justify-between text-xs text-[#6B6257]">
                      <span>STEP 1 OF 3</span>
                      <span className="font-bold text-[#D97706]">HEALTH &amp; GOALS</span>
                    </div>
                    <h3 className="font-serif text-2xl font-bold text-[#2B2118]">
                      What is your primary wellness goal?
                    </h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
                      {[
                        {
                          id: "digestion",
                          title: "Digestion, Acidity & Bloating",
                          desc: "Natural thymol & enzymes for gut ease",
                          icon: Flame,
                        },
                        {
                          id: "immunity",
                          title: "Daily Immunity & Energy",
                          desc: "Broad-spectrum wild floral antioxidants",
                          icon: ShieldCheck,
                        },
                        {
                          id: "cooling",
                          title: "Cooling & Throat Soothing",
                          desc: "Digestive cooling & calming Ayurvedic care",
                          icon: Droplets,
                        },
                        {
                          id: "combos",
                          title: "Combos & Gift Hampers",
                          desc: "Value multi-packs, honey dipper sets & gifts",
                          icon: Gift,
                        },
                        {
                          id: "specialty",
                          title: "Bee Pollen & Rose Gulkand",
                          desc: "Raw apiary superfoods & floral wellness",
                          icon: Flower2,
                        },
                      ].map(({ id, title, desc, icon: Icon }) => (
                        <button
                          key={id}
                          onClick={() => {
                            setWellnessGoal(id);
                            setStep("flavor");
                          }}
                          className={`p-4 rounded-2xl border text-left transition-all group flex items-start gap-3.5 hover:border-[#D97706] hover:bg-white hover:shadow-sm ${
                            wellnessGoal === id
                              ? "border-[#D97706] bg-white ring-1 ring-[#D97706]"
                              : "border-border/80 bg-[#FAF7F2]"
                          }`}
                        >
                          <div className="size-8 rounded-xl bg-[#D97706]/15 text-[#D97706] flex items-center justify-center shrink-0 group-hover:scale-110 transition-transform">
                            <Icon className="size-4" />
                          </div>
                          <div>
                            <div className="font-serif font-bold text-base text-[#2B2118] group-hover:text-[#D97706] transition-colors">
                              {title}
                            </div>
                            <div className="text-xs text-[#6B6257] mt-0.5">{desc}</div>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Step 2: Flavor Profile */}
                {step === "flavor" && (
                  <div className="space-y-4">
                    <div className="flex items-center justify-between text-xs text-[#6B6257]">
                      <span>STEP 2 OF 3</span>
                      <span className="font-bold text-[#D97706]">FLAVOR PREFERENCE</span>
                    </div>
                    <h3 className="font-serif text-2xl font-bold text-[#2B2118]">
                      What kind of taste profile do you prefer?
                    </h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
                      {[
                        {
                          id: "herbal",
                          title: "Warm, Herbal & Aromatic",
                          desc: "Distinct natural carom/ajwain botanical notes",
                        },
                        {
                          id: "classic",
                          title: "Classic Deep Golden Sweet",
                          desc: "Rich wildflower nectar with smooth finish",
                        },
                        {
                          id: "subtle",
                          title: "Mild, Cooling & Licorice",
                          desc: "Calming sweet fennel & delicate herbal tone",
                        },
                        {
                          id: "floral",
                          title: "Rose Petals & Raw Pollen",
                          desc: "Artisanal Honey Gulkand & nutrient granules",
                        },
                        {
                          id: "combo",
                          title: "Try All / Combo Variety",
                          desc: "Experience Multiflora, Ajwain & Fennel together",
                        },
                      ].map(({ id, title, desc }) => (
                        <button
                          key={id}
                          onClick={() => {
                            setFlavorPref(id);
                            setStep("usage");
                          }}
                          className={`p-4 rounded-2xl border text-left transition-all hover:border-[#D97706] hover:bg-white hover:shadow-sm ${
                            flavorPref === id
                              ? "border-[#D97706] bg-white ring-1 ring-[#D97706]"
                              : "border-border/80 bg-[#FAF7F2]"
                          }`}
                        >
                          <div className="font-serif font-bold text-base text-[#2B2118]">{title}</div>
                          <div className="text-xs text-[#6B6257] mt-0.5">{desc}</div>
                        </button>
                      ))}
                    </div>
                    <div className="pt-2">
                      <button
                        onClick={() => setStep("wellness")}
                        className="text-xs text-[#6B6257] hover:text-[#2B2118] font-bold underline"
                      >
                        ← Back to previous question
                      </button>
                    </div>
                  </div>
                )}

                {/* Step 3: Usage Routine */}
                {step === "usage" && (
                  <div className="space-y-4">
                    <div className="flex items-center justify-between text-xs text-[#6B6257]">
                      <span>STEP 3 OF 3</span>
                      <span className="font-bold text-[#D97706]">DAILY RITUAL</span>
                    </div>
                    <h3 className="font-serif text-2xl font-bold text-[#2B2118]">
                      How will you use it most often?
                    </h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
                      {[
                        {
                          id: "morning",
                          title: "Morning Warm Water / Detox",
                          desc: "Daily morning cleanse & metabolism boost",
                        },
                        {
                          id: "medicinal",
                          title: "Throat, Cough & Digestion Relief",
                          desc: "Direct spoon dose for natural Ayurvedic care",
                        },
                        {
                          id: "breakfast",
                          title: "Family Meals, Milk & Kids (1yr+)",
                          desc: "Smooth natural sweetener for everyday breakfast",
                        },
                        {
                          id: "gourmet",
                          title: "Gift Hampers & Combo Packs",
                          desc: "Curated honey gift boxes & wooden dipper combos",
                        },
                      ].map(({ id, title, desc }) => (
                        <button
                          key={id}
                          onClick={() => void handleCompleteQuiz(id)}
                          className={`p-4 rounded-2xl border text-left transition-all hover:border-[#D97706] hover:bg-white hover:shadow-sm ${
                            usageRoutine === id
                              ? "border-[#D97706] bg-white ring-1 ring-[#D97706]"
                              : "border-border/80 bg-[#FAF7F2]"
                          }`}
                        >
                          <div className="font-serif font-bold text-base text-[#2B2118]">{title}</div>
                          <div className="text-xs text-[#6B6257] mt-0.5">{desc}</div>
                        </button>
                      ))}
                    </div>
                    <div className="pt-2">
                      <button
                        onClick={() => setStep("flavor")}
                        className="text-xs text-[#6B6257] hover:text-[#2B2118] font-bold underline"
                      >
                        ← Back to previous question
                      </button>
                    </div>
                  </div>
                )}

                {/* Step 4: Live Matched Result */}
                {step === "result" && (
                  <div className="space-y-5">
                    {quizBusy ? (
                      <div className="py-16 text-center space-y-3">
                        <Loader2 className="size-8 animate-spin text-[#D97706] mx-auto" />
                        <p className="text-sm font-medium text-[#2B2118]">
                          Matching your routine with our live harvest catalog…
                        </p>
                      </div>
                    ) : (
                      recommendation && (
                        <>
                          <div className="bg-white rounded-2xl border border-[#D97706]/40 p-5 shadow-sm space-y-4">
                            <div className="flex items-center justify-between">
                              <span className="inline-flex items-center gap-1.5 bg-[#D97706]/15 text-[#D97706] px-3 py-1 rounded-full text-xs font-bold tracking-widest uppercase">
                                <Sparkles className="size-3.5" /> {recommendation.matchScore}% LIVE
                                MATCH
                              </span>
                              <button
                                onClick={resetQuiz}
                                className="text-xs text-[#6B6257] hover:text-[#D97706] font-bold flex items-center gap-1"
                              >
                                <RotateCcw className="size-3.5" /> Retake Quiz
                              </button>
                            </div>

                            <div className="flex flex-col sm:flex-row gap-5 items-center">
                              {recommendation.primary?.image && (
                                <img
                                  src={recommendation.primary.image}
                                  alt={recommendation.primary.name}
                                  className="size-28 rounded-xl object-cover border border-border/80 shrink-0"
                                />
                              )}
                              <div className="space-y-1.5 text-center sm:text-left flex-1">
                                <div className="text-xs font-bold uppercase tracking-wider text-[#D97706]">
                                  {recommendation.primary?.flora || "Artisanal Raw Harvest"}
                                </div>
                                <h4 className="font-serif text-xl sm:text-2xl font-bold text-[#2B2118]">
                                  {recommendation.primary?.name || "Saurashtra Raw Honey"}
                                </h4>
                                <p className="text-xs text-[#6B6257] leading-relaxed">
                                  {recommendation.rationale}
                                </p>
                                <div className="pt-1 flex items-center justify-center sm:justify-start gap-3">
                                  <span className="text-lg font-bold text-[#2B2118]">
                                    ₹{recommendation.primary?.price || 350}
                                  </span>
                                  <span className="text-xs text-[#3B5241] font-semibold bg-[#3B5241]/10 px-2 py-0.5 rounded">
                                    Live in stock • Free shipping ₹799+
                                  </span>
                                </div>
                              </div>
                            </div>

                            <div className="pt-2 flex flex-col sm:flex-row items-center gap-2.5">
                              {recommendation.primary && (
                                <button
                                  onClick={() => handleAddToCart(recommendation.primary!)}
                                  className="w-full sm:flex-1 bg-[#D97706] hover:bg-[#B45309] text-white font-bold py-3 rounded-xl text-xs tracking-wider uppercase transition-colors flex items-center justify-center gap-2 shadow-sm"
                                >
                                  <ShoppingCart className="size-4" /> ADD RECOMMENDED JAR
                                </button>
                              )}
                              {recommendation.primary && (
                                <Link
                                  to="/product/$slug"
                                  params={{ slug: recommendation.primary.slug }}
                                  onClick={() => setIsOpen(false)}
                                  className="w-full sm:w-auto text-center px-4 py-3 rounded-xl border border-border text-xs font-bold text-[#2B2118] hover:bg-[#FAF7F2] transition-colors"
                                >
                                  View Details →
                                </Link>
                              )}
                            </div>
                          </div>

                          {recommendation.secondary && (
                            <div className="p-4 rounded-xl border border-border/80 bg-[#FAF7F2] flex items-center justify-between gap-4">
                              <div className="flex items-center gap-3">
                                <div className="size-8 rounded-full bg-[#2B2118] text-white flex items-center justify-center text-xs font-bold shrink-0">
                                  #2
                                </div>
                                <div>
                                  <div className="text-[11px] font-bold text-[#6B6257] uppercase">
                                    Alternative Match • ₹{recommendation.secondary.price}
                                  </div>
                                  <div className="font-serif font-bold text-sm text-[#2B2118]">
                                    {recommendation.secondary.name}
                                  </div>
                                </div>
                              </div>
                              <Link
                                to="/product/$slug"
                                params={{ slug: recommendation.secondary.slug }}
                                onClick={() => setIsOpen(false)}
                                className="text-xs font-bold text-[#D97706] hover:underline whitespace-nowrap"
                              >
                                Explore →
                              </Link>
                            </div>
                          )}

                          {recommendation.primary && (
                            <div className="text-center">
                              <button
                                type="button"
                                onClick={() => {
                                  const prodName = recommendation.primary!.name;
                                  setActiveTab("ask");
                                  void handleSendChat(`Tell me more about ${prodName} and how to use it daily.`);
                                }}
                                className="text-xs font-bold text-[#D97706] hover:underline inline-flex items-center gap-1"
                              >
                                <Beaker className="size-3.5" /> Ask Live AI more about{" "}
                                {recommendation.primary.name} →
                              </button>
                            </div>
                          )}
                        </>
                      )
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Footer */}
            <div className="bg-[#FAF7F2] px-5 sm:px-6 py-3 border-t border-border/80 flex items-center justify-between text-[11px] text-[#6B6257] shrink-0">
              <span className="flex items-center gap-1">
                <ShieldCheck className="size-3.5 text-[#3B5241]" />
                100% Raw • Unpasteurized • NABL Lab Certified
              </span>
              <a
                href="https://wa.me/919664637665?text=Hi%20Saurashtra%20Honey%2C%20I%20would%20like%20help%20choosing%20a%20honey."
                target="_blank"
                rel="noreferrer"
                className="font-semibold text-[#D97706] hover:underline"
              >
                WhatsApp Expert →
              </a>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
