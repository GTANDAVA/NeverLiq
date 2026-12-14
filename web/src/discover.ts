// "Discover": one night in the life of a loan. The character is fictional; the rates are the live ones.

/** Rates used by the story, replaced by the on-chain values once read. */
const rates = { penalty: 0.14, pledge: 0.01, rescuer: 0.02, protocol: 0.0025, cap: 0.05 };
/** The story's loan: $1,000 borrowed at health 1.40, XLM −24 %, about $350 of debt repaid by the rescue. */
const REPAID = 350;
const HEALTH = { start: 1.4, low: 1.064, target: 1.25 };

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const usd = (n: number) => `$${n.toFixed(2)}`;
const pc = (n: number) => `${(n * 100).toFixed(2)} %`;
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Every element with data-story shows one figure of the story. */
function paintRates() {
  const v: Record<string, string> = {
    penalty: `${Math.round(rates.penalty * 100)} %`,
    penaltyUsd: `−$${Math.round(REPAID * rates.penalty)}`,
    rescue: pc(rates.rescuer + rates.protocol),
    rescueUsd: `−${usd(REPAID * (rates.rescuer + rates.protocol))}`,
    rescuer: `${+(rates.rescuer * 100).toFixed(2)} %`,
    protocol: pc(rates.protocol),
    cap: `${+(rates.cap * 100).toFixed(2)} %`,
  };
  document.querySelectorAll<HTMLElement>("[data-story]").forEach((e) => (e.textContent = v[e.dataset.story!] ?? ""));
}

export function setStoryRates(r: Partial<typeof rates>) {
  for (const [k, x] of Object.entries(r)) if (Number.isFinite(x) && x! > 0) rates[k as keyof typeof rates] = x!;
  paintRates();
}

// ---------------------------------------------------------------- 03:12, the fall

let falling = 0;
function showFall(t: number) {
  const h = HEALTH.start + (HEALTH.low - HEALTH.start) * t;
  el("fall-line").style.clipPath = `inset(0 ${(1 - t) * 100}% 0 0)`;
  el("fall-health").textContent = h.toFixed(2);
  el("fall-health").className = h < 1.1 ? "s-danger" : h < 1.25 ? "s-watch" : "s-safe";
  el("fall-drop").textContent = `−${Math.round(24 * t)} %`;
  el("fall-mark").style.left = `${((h - 0.95) / 0.6) * 100}%`;
}
function playFall() {
  cancelAnimationFrame(falling);
  if (calm()) return showFall(1);
  const t0 = performance.now();
  const frame = (now: number) => {
    const x = Math.min(1, (now - t0) / 2600);
    showFall(x * x * (3 - 2 * x));
    if (x < 1) falling = requestAnimationFrame(frame);
  };
  falling = requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- 03:14, two endings

function choose(end: "alone" | "rescued") {
  document.querySelectorAll<HTMLElement>("[data-end]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.end === end)));
  el("end-none").hidden = true;
  el("end-alone").hidden = end !== "alone";
  el("end-rescued").hidden = end !== "rescued";
}

// ---------------------------------------------------------------- the auction, played by the visitor

let timer = 0;
let fee = 0;
const most = () => rates.cap - rates.protocol;
function showFee() {
  el("bid-fee").textContent = pc(fee);
  el("bid-bar").style.width = `${(fee / most()) * 100}%`;
}
function startAuction() {
  clearInterval(timer);
  fee = 0;
  showFee();
  el("bid-start").hidden = true;
  el("bid-take").hidden = false;
  el("bid-out").textContent = "The reward grows while you wait. Someone else may take it first.";
  // On-chain: +0.10 % per ledger, about 5 s. Here 20 times faster.
  timer = window.setInterval(() => {
    fee = Math.min(most(), fee + 0.001);
    showFee();
    if (fee >= most()) clearInterval(timer);
  }, 250);
}
function takeAuction() {
  clearInterval(timer);
  el("bid-take").hidden = true;
  el("bid-start").hidden = false;
  el("bid-start").textContent = "Play again";
  const cost = REPAID * (fee + rates.protocol);
  const late = fee > rates.rescuer + 1e-9 ? " In real life the Vault would have stepped in before you." : fee >= rates.pledge ? " In real life a pledge could have been faster." : "";
  el("bid-out").textContent = `You repay $${REPAID} and earn ${usd(REPAID * fee)}. The rescue costs Elif ${usd(cost)} in all. Health: 1.25.${late}`;
}

// ---------------------------------------------------------------- setup

export function setupDiscover() {
  paintRates();
  el("bid-pledge").style.left = `${(rates.pledge / most()) * 100}%`;
  el("bid-vault").style.left = `${(rates.rescuer / most()) * 100}%`;
  showFall(0);
  showFee();
  el("fall-again").onclick = playFall;
  document.querySelectorAll<HTMLElement>("[data-end]").forEach((b) => (b.onclick = () => choose(b.dataset.end as "alone" | "rescued")));
  el("bid-start").onclick = startAuction;
  el("bid-take").onclick = takeAuction;
  // The fall plays the first time its scene is on screen.
  const seen = new IntersectionObserver((list) => {
    if (!list.some((e) => e.isIntersecting)) return;
    seen.disconnect();
    playFall();
  }, { threshold: 0.5 });
  seen.observe(el("fall"));
}
