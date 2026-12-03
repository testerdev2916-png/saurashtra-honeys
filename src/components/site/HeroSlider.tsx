import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, ArrowRight } from "lucide-react";
import { optimizeImage } from "@/lib/product-images";

export type HeroSlide = {
  image: string;
  mobileImage?: string | null;
  title: string;
  eyebrow?: string | null;
  description?: string | null;
  features?: string[];
  ctaText?: string | null;
  ctaTo?: string;
  ctaParams?: Record<string, string>;
  updatedAt?: string;
};

export function HeroSlider({
  slides,
  interval = 1000,
  size = "md",
  variant,
}: {
  slides: HeroSlide[];
  interval?: number;
  size?: "sm" | "md" | "home" | "inner";
  variant?: "home" | "inner";
}) {
  const [i, setI] = useState(0);
  const [prevI, setPrevI] = useState(0);
  const [dir, setDir] = useState<1 | -1>(1);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const paused = useRef(false);
  const touchX = useRef<number | null>(null);
  const isAnimating = useRef(false);

  // Preload all slides immediately for fast 1s rotation without image flicker
  const [loaded, setLoaded] = useState<Set<number>>(() => {
    const s = new Set<number>();
    (slides || []).forEach((_, idx) => s.add(idx));
    return s;
  });

  const go = (n: number, d: 1 | -1 = 1) => {
    if (!slides || slides.length <= 1) return;
    if (isAnimating.current) return;

    isAnimating.current = true;
    setTimeout(() => {
      isAnimating.current = false;
    }, 500);

    setDir(d);
    setPrevI(i);
    setI((n + slides.length) % slides.length);
  };
  const next = () => go(i + 1, 1);
  const prev = () => go(i - 1, -1);

  useEffect(() => {
    if (paused.current || !slides || slides.length <= 1) return;
    timer.current = setTimeout(() => go(i + 1, 1), interval);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [i, interval, slides?.length]);

  useEffect(() => {
    if (!slides || slides.length === 0) return;
    setLoaded((prev) => {
      const next = new Set(prev);
      next.add(i);
      if (slides.length > 1) {
        next.add((i + 1) % slides.length);
        next.add((i - 1 + slides.length) % slides.length);
      }
      return next.size > prev.size ? next : prev;
    });
  }, [i, slides?.length]);

  const is1920x700 = size === "home";
  const aspectCls = is1920x700
    ? "aspect-square md:aspect-[192/70]"
    : "aspect-square md:aspect-[192/60]";

  if (!slides || slides.length === 0) {
    return (
      <section className="relative w-full max-w-[100vw] overflow-x-hidden bg-cream-deep/40">
        <div className={`relative w-full ${aspectCls} animate-pulse bg-cream-deep/60`} />
      </section>
    );
  }

  return (
    <section
      className="relative w-full max-w-[100vw] overflow-x-hidden bg-cream-deep/20"
      onMouseEnter={() => {
        paused.current = true;
        if (timer.current) clearTimeout(timer.current);
      }}
      onMouseLeave={() => {
        paused.current = false;
        setI((v) => v);
      }}
      onTouchStart={(e) => {
        touchX.current = e.touches[0].clientX;
      }}
      onTouchEnd={(e) => {
        if (touchX.current === null) return;
        const dx = e.changedTouches[0].clientX - touchX.current;
        if (Math.abs(dx) > 40) dx < 0 ? next() : prev();
        touchX.current = null;
      }}
      aria-roledescription="carousel"
    >
      <div className={`relative w-full overflow-hidden ${aspectCls}`}>
        {slides.map((s, idx) => {
          const isActive = idx === i;
          const isPrev = idx === prevI && i !== prevI;

          let offset = "";
          let zIndex = "z-0";
          let visibility = "invisible";

          if (isActive) {
            offset = "translate-x-0";
            zIndex = "z-10";
            visibility = "visible";
          } else if (isPrev) {
            offset = dir === 1 ? "-translate-x-full" : "translate-x-full";
            zIndex = "z-10";
            visibility = "visible";
          } else {
            offset = dir === 1 ? "translate-x-full" : "-translate-x-full";
            zIndex = "z-0";
            visibility = "invisible";
          }

          const transitionCls =
            isActive || isPrev
              ? "transition-transform duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]"
              : "transition-none";

          return (
            <div
              key={idx}
              aria-hidden={!isActive}
              className={`absolute inset-0 w-full h-full ${transitionCls} ${offset} ${zIndex} ${visibility}`}
            >
              {(() => {
                const targetHref = (s.ctaTo || "/").trim() || "/";
                const isExternal = /^https?:\/\//i.test(targetHref);
                const hasQueryOrHash = targetHref.includes("?") || targetHref.includes("#");
                const pictureEl = loaded.has(idx) ? (
                  <picture className="w-full h-full block">
                    <source
                      key={`mob-${s.updatedAt || s.mobileImage || s.image}`}
                      media="(max-width: 767px)"
                      srcSet={optimizeImage(s.mobileImage || s.image, {
                        width: 1080,
                        quality: 90,
                        format: "auto",
                      })}
                      // @ts-ignore: fetchpriority is valid in newer React versions
                      fetchpriority={idx === 0 ? "high" : "auto"}
                    />
                    <img
                      key={`desk-${s.updatedAt || s.image}`}
                      src={optimizeImage(s.image, { width: 1920, quality: 95, format: "auto" })}
                      srcSet={`${optimizeImage(s.image, { width: 1920, quality: 95, format: "auto" })} 1x, ${optimizeImage(s.image, { width: 2560, quality: 95, format: "auto" })} 2x`}
                      alt={s.title}
                      className="w-full h-full object-cover object-center"
                      loading={idx === 0 ? "eager" : "lazy"}
                      decoding="async"
                      // @ts-ignore: fetchpriority is valid in newer React versions
                      fetchpriority={idx === 0 ? "high" : "auto"}
                    />
                  </picture>
                ) : null;

                if (isExternal || hasQueryOrHash) {
                  return (
                    <a
                      href={targetHref}
                      target={isExternal ? "_blank" : undefined}
                      rel={isExternal ? "noopener noreferrer" : undefined}
                      tabIndex={isActive ? 0 : -1}
                      className="absolute inset-0 z-0 block cursor-pointer"
                      aria-label={`Go to ${targetHref}`}
                    >
                      {pictureEl}
                    </a>
                  );
                }

                return (
                  <Link
                    to={targetHref}
                    params={s.ctaParams as never}
                    tabIndex={isActive ? 0 : -1}
                    className="absolute inset-0 z-0 block cursor-pointer"
                    aria-label={`Go to ${targetHref}`}
                  >
                    {pictureEl}
                  </Link>
                );
              })()}
            </div>
          );
        })}

        {slides.length > 1 && (
          <>
            <button
              onClick={prev}
              aria-label="Previous slide"
              className="absolute left-3 md:left-4 top-1/2 -translate-y-1/2 z-20 size-[42px] md:size-10 rounded-full bg-cream/15 hover:bg-cream/35 text-cream backdrop-blur-sm flex items-center justify-center transition-colors"
            >
              <ChevronLeft className="size-5 md:size-5" />
            </button>
            <button
              onClick={next}
              aria-label="Next slide"
              className="absolute right-3 md:right-4 top-1/2 -translate-y-1/2 z-20 size-[42px] md:size-10 rounded-full bg-cream/15 hover:bg-cream/35 text-cream backdrop-blur-sm flex items-center justify-center transition-colors"
            >
              <ChevronRight className="size-5 md:size-5" />
            </button>
            <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 flex items-center gap-1">
              {slides.map((_, idx) => (
                <button
                  key={idx}
                  onClick={() => go(idx, idx > i ? 1 : -1)}
                  aria-label={`Go to slide ${idx + 1}`}
                  className="p-2 flex items-center justify-center min-w-[28px] min-h-[28px] focus:outline-none"
                >
                  <span
                    className={`block h-1.5 rounded-full transition-all duration-300 ${
                      idx === i ? "w-6 bg-burnt-orange" : "w-1.5 bg-cream/40 hover:bg-cream/70"
                    }`}
                  />
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
