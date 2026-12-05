import type { StepConfig } from "./stepEngine";
import { state } from "../lib/state";
import { urlContext } from "../lib/urlParams";
import { isPhoneValid } from "../lib/phone";
import { initDatepicker, initBirthDatepicker } from "../lib/datepicker";
import {
  showError,
  hideError,
  EMAIL_REGEX,
  normalizeEmail,
  suggestEmailFix,
} from "../lib/validation";
import { saveStep } from "../lib/backup";
import { getLang, labels, onLangChange, t, tf } from "../lib/i18n";
import type { UiKey } from "../config/translations";
import {
  activeAddOn,
  addOnAmount,
  extrasOffered,
  isDownsell,
  orderKind,
  orderTotal,
  partnerActive,
  discountActive,
  selectedMeals,
} from "../lib/order";
import { MEAL_SLOTS, addOnPrice, addOnsFor, packageDays } from "../config/extras";
import { GOALS } from "../config/goals";
import { PLANS, getPlan, getMacros } from "../config/plans";
import { DIET_TYPES } from "../config/dietTypes";
import { getAllergensFor, isExcludeBlocked } from "../config/allergens";
import { PACKAGES, PACKAGE_GROUPS } from "../config/packages";
import { computePrice, formatPriceDisplay, isPartnerOrder, packageAvailable } from "../config/pricing";
import { NASELJA, NASELJA_PO_GRADU } from "../config/delivery";
import { PAYMENT_OPTIONS } from "../config/payments";
import type {
  AddOnCode,
  DietId,
  FirmaData,
  MealSlot,
  PackageId,
  PaymentMethod,
  PlanId,
  Sex,
} from "../types";

// ---------------------------------------------------------------------
// Helperi
// ---------------------------------------------------------------------

function reqEl<T extends HTMLElement>(root: ParentNode, sel: string): T {
  const el = root.querySelector<T>(sel);
  if (!el) throw new Error(`[nutribox] Nedostaje element: ${sel}`);
  return el;
}

function wireChoiceGrid(
  container: HTMLElement,
  onSelect: (value: string, card: HTMLElement) => void,
  autoNext = false,
): void {
  let timer: number | undefined;
  container.addEventListener("click", (e) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>("[data-choice]");
    if (!card || !container.contains(card)) return;
    container
      .querySelectorAll<HTMLElement>("[data-choice]")
      .forEach((c) => c.classList.toggle("card--selected", c === card));
    onSelect(card.dataset.choice ?? "", card);
    const step = container.closest<HTMLElement>(".step");
    if (step) hideError(step);

    // Auto-next: posle kratkog highlighta pređi na sledeći korak.
    if (autoNext && step) {
      const nextBtn = step.querySelector<HTMLElement>('[data-nav="next"]');
      if (nextBtn) {
        clearTimeout(timer);
        timer = window.setTimeout(() => nextBtn.click(), 280);
      }
    }
  });
}

/** Multi-select toggle (za izbacivanje namirnica) - svaka kartica se toggluje nezavisno. */
function wireMultiToggle(
  container: HTMLElement,
  onToggle: (value: string, selected: boolean) => void,
): void {
  container.addEventListener("click", (e) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>("[data-choice]");
    if (!card || !container.contains(card)) return;
    const nowSelected = !card.classList.contains("card--selected");
    card.classList.toggle("card--selected", nowSelected);
    onToggle(card.dataset.choice ?? "", nowSelected);
    const step = container.closest<HTMLElement>(".step");
    if (step) hideError(step);
  });
}

function bindInput(
  root: ParentNode,
  sel: string,
  onChange: (value: string) => void,
): void {
  const input = root.querySelector<HTMLInputElement>(sel);
  if (!input) return;
  input.addEventListener("input", () => onChange(input.value));
}

/** Programatski označi karticu u gridu (za inline izmenu sa summary-ja). */
function selectCardInGrid(grid: HTMLElement, value: string): void {
  grid
    .querySelectorAll<HTMLElement>("[data-choice]")
    .forEach((c) => c.classList.toggle("card--selected", c.dataset.choice === value));
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"]/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c,
  );
}

// ---------------------------------------------------------------------
// ---------------------------------------------------------------------
// Render kartica
// ---------------------------------------------------------------------

// Tekstovi kartica dolaze iz labels() (prevodi), a data-choice je uvek
// id ili srpska vrednost - to ide u payload.

function renderPlanCards(container: HTMLElement): void {
  const sex = state.pol;
  const L = labels();
  container.innerHTML = PLANS.map((p) => {
    const m = sex ? getMacros(p.id, sex) : null;
    const macroHtml =
      m && m.kcal != null
        ? `<span class="macros">
             <span class="macros__kcal">${m.kcal}<small>kcal</small></span>
             <span class="macros__grid">
               <span class="macro"><b>${m.proteini}g</b><i>${t("protein")}</i></span>
               <span class="macro"><b>${m.uh}g</b><i>${t("carbs")}</i></span>
               <span class="macro"><b>${m.masti}g</b><i>${t("fat")}</i></span>
             </span>
           </span>`
        : "";
    return `
    <button type="button" class="card card--choice card--plan" data-choice="${p.id}">
      <span class="card__icon"><img src="${p.icon}" alt="" /></span>
      <span class="card__title">${p.name}</span>
      <span class="card__desc">${L.planTagline[p.id]}</span>
      ${macroHtml}
    </button>`;
  }).join("");
}

function renderGoalCards(container: HTMLElement): void {
  const L = labels();
  container.innerHTML = GOALS.map(
    (g) => `
    <button type="button" class="card card--choice card--goal" data-choice="${escapeHtml(g)}">
      <span class="card__title">${escapeHtml(L.goals[g] ?? g)}</span>
    </button>`,
  ).join("");
}

/** Vrednost ostaje "Muški"/"Ženski" (makroi/Airtable/Nikola); prikaz je iz prevoda. */
function renderPolCards(container: HTMLElement): void {
  const opcije: Sex[] = ["Muški", "Ženski"];
  const L = labels();
  container.innerHTML = opcije
    .map(
      (s) => `
    <button type="button" class="card card--choice card--pol" data-choice="${s}">
      <span class="card__title">${L.sex[s]}</span>
    </button>`,
    )
    .join("");
}

function renderDietCards(container: HTMLElement): void {
  const L = labels();
  // 4 jelovnika u redu; sa posnim (5) raspored 3 + 2.
  container.classList.toggle("card-grid--4", DIET_TYPES.length !== 5);
  container.classList.toggle("card-grid--5", DIET_TYPES.length === 5);
  container.innerHTML = DIET_TYPES.map(
    (d) => `
    <button type="button" class="card card--choice" data-choice="${d.id}">
      <span class="card__icon"><img src="${d.icon}" alt="" /></span>
      <span class="card__title">${L.diets[d.id].label}</span>
      <span class="card__desc">${L.diets[d.id].description}</span>
    </button>`,
  ).join("");
}

function renderAllergenCards(
  container: HTMLElement,
  options: string[],
  selected: string[],
  blocked: (label: string) => boolean,
): void {
  const L = labels();
  container.innerHTML = options
    .map((label) => {
      const isSel = selected.includes(label);
      const disabled = blocked(label); // limit ili zabranjen par → zaključaj
      return `
    <button type="button"${disabled ? " disabled" : ""} class="card card--choice card--allergen${
      isSel ? " card--selected" : ""
    }${disabled ? " card--disabled" : ""}" data-choice="${escapeHtml(label)}">
      <span class="allergen-check" aria-hidden="true"></span>
      <span class="card__title">${escapeHtml(L.allergens[label] ?? label)}</span>
    </button>`;
    })
    .join("");
}

/** Izbor tačno 2 glavna obroka - kad su 2 izabrana, treći se zaključa. */
function renderMealCards(container: HTMLElement): void {
  const L = labels();
  const atLimit = state.obroci.length >= 2;
  container.innerHTML = MEAL_SLOTS.map((m) => {
    const isSel = state.obroci.includes(m.id);
    const disabled = atLimit && !isSel;
    return `
    <button type="button"${disabled ? " disabled" : ""} class="card card--choice card--allergen${
      isSel ? " card--selected" : ""
    }${disabled ? " card--disabled" : ""}" data-choice="${m.id}">
      <span class="allergen-check" aria-hidden="true"></span>
      <span class="card__title">${L.meals[m.id]}</span>
    </button>`;
  }).join("");
}

/** Dodaci uz izabrani paket; poslednja opcija je "Ne, hvala". */
function renderAddOnCards(container: HTMLElement): void {
  const L = labels();
  const codes = state.paket ? addOnsFor(state.paket) : [];
  const days = String((state.paket && packageDays(state.paket)) ?? "");
  const none = `
    <button type="button" class="card card--choice card--addon" data-choice="none">
      <span class="card__title">${t("addOnNoneTitle")}</span>
      <span class="card__desc">${t("addOnNoneSub")}</span>
    </button>`;
  container.innerHTML =
    codes
      .map((code) => {
        const price = state.paket ? addOnPrice(state.paket, code) : null;
        const desc: UiKey = code === "soup_snack" ? "addOnCombo" : "addOnDaily";
        return `
    <button type="button" class="card card--choice card--addon" data-choice="${code}">
      <span class="card__title">${L.addOns[code]}</span>
      <span class="card__desc">${tf(desc, { days })}</span>
      <span class="card__price">+ ${formatPriceDisplay(price, getLang())} <small>RSD</small></span>
    </button>`;
      })
      .join("") + none;
}

function renderPackageCards(container: HTMLElement): void {
  const L = labels();
  // Partner ili popust kod: precrtana puna cena iznad nove.
  const reduced = isPartnerOrder(urlContext) || discountActive() !== "";
  const kind = orderKind();
  const cardHtml = (p: (typeof PACKAGES)[number]): string => {
    const price = computePrice(p.id, urlContext, state.plan, state.pol, kind);
    // Partner link / popust kod: precrtana puna cena iznad nove, da se vidi popust.
    const full = reduced
      ? computePrice(p.id, { ...urlContext, partner: false, discountCode: "" }, state.plan, state.pol, kind)
      : null;
    const discounted = price != null && full != null && full !== price;
    const priceHtml =
      price != null
        ? `<span class="card__price${discounted ? " card__price--discounted" : ""}">${
            discounted
              ? `<s class="card__price-old">${formatPriceDisplay(full, getLang())}</s>`
              : ""
          }${formatPriceDisplay(price, getLang())} <small>RSD</small></span>`
        : "";
    const badge = p.badge ? `<span class="card__badge">${p.badge}</span>` : "";
    return `
    <button type="button" class="card card--pkg card--${p.tier}" data-choice="${p.id}">
      <span class="card__info">
        ${badge}
        <span class="card__title">${L.packages[p.id].name}</span>
        <span class="card__sub">${L.packages[p.id].subtitle}</span>
      </span>
      ${priceHtml}
    </button>`;
  };

  container.innerHTML = PACKAGE_GROUPS.map((g) => {
    const inGroup = PACKAGES.filter((p) => p.group === g.id && packageAvailable(p.id));
    if (!inGroup.length) return ""; // npr. "Dnevni" kad probnog nema (3.0)
    const cards = inGroup.map(cardHtml).join("");
    return `
    <div class="pkg-group">
      <span class="pkg-group__label">${L.packageGroups[g.id]}</span>
      <div class="pkg-group__cards">${cards}</div>
    </div>`;
  }).join("");
}

function renderPaymentCards(container: HTMLElement): void {
  // ?ns=year: samo pouzeće i kartica - plaćanje preko firme se ne nudi.
  const opcije = urlContext.agreedPrice
    ? PAYMENT_OPTIONS.filter((o) => o.value !== "Firma")
    : PAYMENT_OPTIONS;
  const L = labels();
  container.innerHTML = opcije.map(
    (o) => `
    <button type="button" class="card card--choice" data-choice="${o.value}">
      <span class="card__icon"><img src="${o.icon}" alt="" /></span>
      <span class="card__title">${L.payments[o.value].title}</span>
      <span class="card__desc">${L.payments[o.value].desc}</span>
    </button>`,
  ).join("");
}

// ---------------------------------------------------------------------
// Build svih koraka
// ---------------------------------------------------------------------

export function buildSteps(form: HTMLFormElement): StepConfig[] {
  // ?paket=... - paket je izabran na stranici tog paketa, ne u formi.
  if (urlContext.fixedPackage) state.paket = urlContext.fixedPackage;

  // ----- STEP: Cilj (uvodno pitanje - ne bira plan) -----
  const stepMotivacija = reqEl<HTMLElement>(form, '[data-step="motivacija"]');
  const motivacijaGrid = reqEl<HTMLElement>(stepMotivacija, '[data-grid="motivacija"]');
  renderGoalCards(motivacijaGrid);
  wireChoiceGrid(motivacijaGrid, (v) => (state.cilj = v), true);

  // ----- STEP: Paket (NutriSlim/Balance/Pump/Max) — sa makroima -----
  const stepPlan = reqEl<HTMLElement>(form, '[data-step="plan"]');
  const planGrid = reqEl<HTMLElement>(stepPlan, '[data-grid="plan"]');
  const renderPlan = () => {
    renderPlanCards(planGrid); // makroi zavise od izabranog pola
    if (state.plan) selectCardInGrid(planGrid, state.plan);
  };
  renderPlan();
  wireChoiceGrid(planGrid, (v) => (state.plan = v as PlanId), true);

  // ----- STEP: Pol -----
  const stepPol = reqEl<HTMLElement>(form, '[data-step="pol"]');
  const polGrid = reqEl<HTMLElement>(stepPol, '[data-grid="pol"]');
  renderPolCards(polGrid);
  wireChoiceGrid(polGrid, (v) => (state.pol = v as Sex), true);

  // ----- STEP: Tip jelovnika (+ isključivanje namirnica ispod) -----
  const stepDiet = reqEl<HTMLElement>(form, '[data-step="diet"]');
  const dietGrid = reqEl<HTMLElement>(stepDiet, '[data-grid="diet"]');
  const namirniceGrid = reqEl<HTMLElement>(stepDiet, '[data-grid="namirnice"]');
  renderDietCards(dietGrid);

  const allergenBlock = reqEl<HTMLElement>(stepDiet, "[data-allergen-block]");
  const allergenNone = reqEl<HTMLElement>(stepDiet, "[data-allergen-none]");

  // Prikaži namirnice za trenutni jelovnik; odbaci selekcije koje mu ne pripadaju.
  // Jelovnik bez izmena (veganski od 3.0) → umesto bloka "... nema izmena."
  const renderNamirnice = () => {
    const options = getAllergensFor(state.tipIshrane);
    state.izuzeteNamirnice = state.izuzeteNamirnice.filter((v) => options.includes(v));
    const none = state.tipIshrane !== null && options.length === 0;
    allergenBlock.hidden = options.length === 0;
    allergenNone.hidden = !none;
    allergenNone.textContent =
      none && state.tipIshrane
        ? tf("excludeNone", { diet: labels().diets[state.tipIshrane].label })
        : "";
    renderAllergenCards(namirniceGrid, options, state.izuzeteNamirnice, (label) =>
      isExcludeBlocked(state.tipIshrane, state.izuzeteNamirnice, label),
    );
  };

  // Izbor jelovnika: postavi tip + osveži namirnice ISPOD (bez auto-next).
  // Promena jelovnika RESETUJE izbačene namirnice (čistije).
  wireChoiceGrid(dietGrid, (v) => {
    if (v !== state.tipIshrane) state.izuzeteNamirnice = [];
    state.tipIshrane = v as DietId;
    renderNamirnice();
  });

  wireMultiToggle(namirniceGrid, (value, selected) => {
    if (selected) {
      // Preko limita ili zabranjen par (kartice su i disabled).
      if (isExcludeBlocked(state.tipIshrane, state.izuzeteNamirnice, value)) return;
      if (!state.izuzeteNamirnice.includes(value)) state.izuzeteNamirnice.push(value);
    } else {
      state.izuzeteNamirnice = state.izuzeteNamirnice.filter((v) => v !== value);
    }
    renderNamirnice(); // osveži disabled stanje ostalih
  });

  // Na ulazak: prvi jelovnik unapred izabran → odmah se vide namirnice za izbacivanje.
  const renderDiet = () => {
    if (!state.tipIshrane) state.tipIshrane = DIET_TYPES[0]?.id ?? null;
    if (state.tipIshrane) selectCardInGrid(dietGrid, state.tipIshrane);
    renderNamirnice();
  };

  // ----- STEP: Izbor 2 obroka (downsell) -----
  const stepObroci = reqEl<HTMLElement>(form, '[data-step="obroci"]');
  const mealGrid = reqEl<HTMLElement>(stepObroci, '[data-grid="obroci"]');
  const renderObroci = () => renderMealCards(mealGrid);
  wireMultiToggle(mealGrid, (value, selected) => {
    const id = value as MealSlot;
    if (selected) {
      if (state.obroci.length >= 2) return; // treći je i disabled
      if (!state.obroci.includes(id)) state.obroci.push(id);
    } else {
      state.obroci = state.obroci.filter((o) => o !== id);
    }
    renderMealCards(mealGrid); // osveži zaključavanje trećeg
  });

  // ----- STEP: Plan trajanja -----
  const stepPaket = reqEl<HTMLElement>(form, '[data-step="paket"]');
  const paketGrid = reqEl<HTMLElement>(stepPaket, '[data-grid="paket"]');
  const renderPaket = () => {
    renderPackageCards(paketGrid);
    if (state.paket) selectCardInGrid(paketGrid, state.paket);
  };
  renderPaket();
  wireChoiceGrid(paketGrid, (v) => (state.paket = v as PackageId), true);

  // ----- STEP: Dodatak uz plan (pre plaćanja) -----
  const stepDodatak = reqEl<HTMLElement>(form, '[data-step="dodatak"]');
  const dodatakGrid = reqEl<HTMLElement>(stepDodatak, '[data-grid="dodatak"]');
  // "Ne, hvala" se označi tek kad ga kupac izabere (kao u prototipu);
  // "Dalje" bez izbora = bez dodatka.
  let addOnChosen = false;
  const renderDodatak = () => {
    renderAddOnCards(dodatakGrid);
    selectCardInGrid(dodatakGrid, activeAddOn() ?? (addOnChosen ? "none" : ""));
  };
  wireChoiceGrid(
    dodatakGrid,
    (v) => {
      addOnChosen = true;
      state.dodatak = v === "none" ? null : (v as AddOnCode);
    },
    true,
  );

  // ----- STEP: Lične informacije -----
  const stepLicneInfo = reqEl<HTMLElement>(form, '[data-step="licneInformacije"]');
  bindInput(stepLicneInfo, "#ime", (v) => (state.ime = v));
  bindInput(stepLicneInfo, "#prezime", (v) => (state.prezime = v));
  // Mejl: uvek mala slova, i tiho upozorenje na česte greške u domenu.
  // Upozorenje NE blokira dalje - server nam ne može reći da li sanduče
  // postoji, pa se ispravna adresa nikad ne sme zaustaviti.
  const emailInput = reqEl<HTMLInputElement>(stepLicneInfo, "#email");
  const emailSuggest = reqEl<HTMLButtonElement>(
    stepLicneInfo,
    "[data-email-suggest]",
  );
  const emailError = reqEl<HTMLElement>(stepLicneInfo, "[data-email-error]");

  const refreshEmailSuggestion = () => {
    const fix = suggestEmailFix(state.email);
    emailSuggest.dataset.fix = fix;
    emailSuggest.textContent = fix ? tf("emailSuggest", { email: fix }) : "";
    emailSuggest.hidden = !fix;
    emailError.hidden = true; // kupac je promenio mejl → greška više ne važi
  };

  const syncEmail = () => {
    const lower = emailInput.value.toLowerCase();
    if (lower !== emailInput.value) {
      // Mala slova su iste dužine, pa kursor ostaje gde je bio. Na nekim
      // browserima selection ne radi za type="email" - tada pada na kraj.
      const start = emailInput.selectionStart;
      const end = emailInput.selectionEnd;
      emailInput.value = lower;
      try {
        if (start !== null && end !== null) emailInput.setSelectionRange(start, end);
      } catch {
        /* browser ne dozvoljava selection na ovom tipu polja */
      }
    }
    state.email = normalizeEmail(emailInput.value);
    refreshEmailSuggestion();
  };

  emailInput.addEventListener("input", syncEmail);
  emailInput.addEventListener("change", syncEmail); // autofill

  emailSuggest.addEventListener("click", () => {
    const fix = emailSuggest.dataset.fix ?? "";
    if (!fix) return;
    emailInput.value = fix;
    state.email = fix;
    refreshEmailSuggestion();
    emailInput.focus();
  });
  bindInput(stepLicneInfo, "#telefon", (v) => (state.telefon = v));
  const birthDateInput = reqEl<HTMLInputElement>(stepLicneInfo, "#datumRodjenja");
  initBirthDatepicker(birthDateInput, (v) => (state.datumRodjenja = v));

  // ----- STEP: Početni datum dostave -----
  const stepDatum = reqEl<HTMLElement>(form, '[data-step="datum"]');
  const futureDate = reqEl<HTMLInputElement>(stepDatum, "#futureDate");
  initDatepicker(futureDate, (v) => (state.datumDostave = v));

  // ----- STEP: Podaci za dostavu -----
  const stepAdresa = reqEl<HTMLElement>(form, '[data-step="adresa"]');
  const naseljeSelect = reqEl<HTMLSelectElement>(stepAdresa, "[data-dostava='naselje']");
  const adresaInput = reqEl<HTMLInputElement>(stepAdresa, "[data-dostava='adresa']");
  // Nazivi opština ostaju latinicom na svim jezicima - tako pišu na tablama
  // i u adresi, a vrednost ide Make-u i kuhinji. Prevodi se samo naslov
  // grupe (grad), koji se ne može izabrati i ne ide u payload.
  const renderZones = () => {
    const cities = labels().cities;
    naseljeSelect.innerHTML =
      `<option value="">${t("zonePh")}</option>` +
      NASELJA_PO_GRADU.map(
        (g) =>
          `<optgroup label="${escapeHtml(cities[g.grad] ?? g.grad)}">` +
          g.naselja.map((n) => `<option value="${n}">${n}</option>`).join("") +
          `</optgroup>`,
      ).join("");
    naseljeSelect.value = state.dostava.naselje;
  };
  renderZones();
  stepAdresa
    .querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      "[data-dostava]",
    )
    .forEach((el) => {
      const key = el.dataset.dostava as keyof typeof state.dostava;
      const handler = () => (state.dostava[key] = el.value);
      el.addEventListener("input", handler);
      el.addEventListener("change", handler);
    });

  // ----- STEP: Plaćanje -----
  const stepPay = reqEl<HTMLElement>(form, '[data-step="placanje"]');
  const payGrid = reqEl<HTMLElement>(stepPay, '[data-grid="placanje"]');
  const firmaWrap = reqEl<HTMLElement>(stepPay, "[data-firma-wrap]");
  renderPaymentCards(payGrid);
  wireChoiceGrid(payGrid, (v) => {
    state.nacinPlacanja = v as PaymentMethod;
    firmaWrap.style.display = v === "Firma" ? "block" : "none";
    // Posle ovog koraka nema "Dalje" nego "Poruči", pa se trag upisuje
    // odmah po izboru - inače način plaćanja ne bi bio zabeležen kod
    // onih koji ne završe porudžbinu.
    saveStep("placanje");
  });
  stepPay.querySelectorAll<HTMLInputElement>("[data-firma]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const key = inp.dataset.firma as keyof FirmaData;
      state.firma[key] = inp.value;
    });
  });

  // ---- Summary recap sa inline izmenom ("Izmeni" / "Sačuvaj") ----
  const summaryEl = reqEl<HTMLElement>(stepPay, "[data-summary]");

  // Labele i opcije su funkcije - čitaju se pri svakom iscrtavanju, pa
  // prate promenu jezika.
  interface SumField {
    /** Red za paket - jedini koji se izbacuje na ?ns=year. Labela se
     *  prevodi, pa se red ne može prepoznati po njoj. */
    isPackage?: boolean;
    /** Vidi se, ali bez "Izmeni" (paket iz ?paket=). */
    locked?: () => boolean;
    /** Red postoji samo kad vrati true (npr. dodatak). */
    visible?: () => boolean;
    label: () => string;
    kind: "select" | "text" | "date";
    options?: () => { value: string; label: string }[];
    stored: () => string;
    display: () => string;
    apply: (v: string) => void;
  }

  const SEXES: Sex[] = ["Muški", "Ženski"];

  const SVA_POLJA: SumField[] = [
    {
      // Downsell nema plan (NutriSlim...) ni pol.
      visible: () => !isDownsell(),
      label: () => t("sumPlan"),
      kind: "select",
      options: () => PLANS.map((p) => ({ value: p.id, label: p.name })),
      stored: () => state.plan ?? "",
      display: () => (state.plan ? (getPlan(state.plan)?.name ?? "") : ""),
      apply: (v) => {
        state.plan = v as PlanId;
        selectCardInGrid(planGrid, v);
      },
    },
    {
      visible: () => !isDownsell(),
      label: () => t("sumSex"),
      kind: "select",
      options: () => SEXES.map((s) => ({ value: s, label: labels().sex[s] })),
      stored: () => state.pol ?? "",
      display: () => (state.pol ? labels().sex[state.pol] : ""),
      apply: (v) => {
        state.pol = v as Sex;
        selectCardInGrid(polGrid, v);
      },
    },
    {
      label: () => t("sumDiet"),
      kind: "select",
      options: () =>
        DIET_TYPES.map((d) => ({ value: d.id, label: labels().diets[d.id].label })),
      stored: () => state.tipIshrane ?? "",
      display: () =>
        state.tipIshrane ? labels().diets[state.tipIshrane].label : "",
      apply: (v) => {
        state.tipIshrane = v as DietId;
        selectCardInGrid(dietGrid, v);
      },
    },
    {
      isPackage: true,
      // Link je za tačno taj paket - promena paketa bi ga obesmislila.
      locked: () => urlContext.fixedPackage !== null,
      label: () => t("sumPackage"),
      kind: "select",
      options: () =>
        PACKAGES.filter((p) => packageAvailable(p.id)).map((p) => ({
          value: p.id,
          label: labels().packages[p.id].name,
        })),
      stored: () => state.paket ?? "",
      display: () => {
        if (!state.paket) return "";
        const name = labels().packages[state.paket].name;
        // Paket sa 2 obroka: "28-dnevni plan · Ručak + Večera + užina".
        const meals = selectedMeals();
        if (orderKind() !== "partial") return name;
        return `${name} · ${[...meals.map((m) => labels().meals[m]), t("mealSnack")].join(" + ")}`;
      },
      apply: (v) => {
        state.paket = v as PackageId;
        selectCardInGrid(paketGrid, v);
      },
    },
    {
      // Dodatak postoji samo uz paket koji ga ima.
      visible: () =>
        extrasOffered() && state.paket !== null && addOnsFor(state.paket).length > 0,
      label: () => t("sumAddOn"),
      kind: "select",
      options: () => [
        { value: "none", label: t("addOnNone") },
        ...(state.paket ? addOnsFor(state.paket) : []).map((c) => ({
          value: c,
          label: labels().addOns[c],
        })),
      ],
      stored: () => activeAddOn() ?? "none",
      display: () => {
        const code = activeAddOn();
        if (!code) return t("addOnNone");
        return `${labels().addOns[code]} (+${formatPriceDisplay(addOnAmount(), getLang())} RSD)`;
      },
      apply: (v) => {
        state.dodatak = v === "none" ? null : (v as AddOnCode);
        selectCardInGrid(dodatakGrid, v);
      },
    },
    {
      label: () => t("sumDate"),
      kind: "date",
      stored: () => state.datumDostave,
      display: () => state.datumDostave,
      apply: (v) => {
        state.datumDostave = v;
        const fp = (futureDate as unknown as { _flatpickr?: { setDate: (d: string, t: boolean, f: string) => void } })._flatpickr;
        if (fp) fp.setDate(v, false, "d.m.Y");
        else futureDate.value = v;
      },
    },
    {
      label: () => t("sumZone"),
      kind: "select",
      options: () => NASELJA.map((n) => ({ value: n, label: n })),
      stored: () => state.dostava.naselje,
      display: () => state.dostava.naselje,
      apply: (v) => {
        state.dostava.naselje = v;
        naseljeSelect.value = v;
      },
    },
    {
      label: () => t("sumAddress"),
      kind: "text",
      stored: () => state.dostava.adresa,
      display: () => state.dostava.adresa,
      apply: (v) => {
        state.dostava.adresa = v;
        adresaInput.value = v;
      },
    },
    // ?ns=year: paket se ne bira u formi, pa ni red za njega ne postoji.
    // Filtrira se ovde, na jednom mestu, jer i crtanje i "Izmeni" koriste
    // redni broj reda iz istog niza.
  ];
  // Redovi koji se trenutno vide - bira se pri svakom iscrtavanju, jer
  // dodatak postoji samo uz neke pakete.
  let SUM_FIELDS: SumField[] = [];

  const renderSummary = () => {
    SUM_FIELDS = SVA_POLJA.filter(
      (f) => !(urlContext.agreedPrice && f.isPackage) && (f.visible?.() ?? true),
    );
    const price = orderTotal();
    summaryEl.innerHTML =
      SUM_FIELDS.map(
        (f, i) => `
        <div class="summary__row" data-srow="${i}">
          <span class="summary__label">${f.label()}</span>
          <span class="summary__value">${escapeHtml(f.display() || "-")}</span>
          ${f.locked?.() ? "" : `<button type="button" class="summary__edit" data-sedit="${i}">${t("sumEdit")}</button>`}
        </div>`,
      ).join("") +
      // ?ns=year: nigde se ne ispisuje iznos.
      (urlContext.agreedPrice
        ? ""
        : `<div class="summary__row summary__total"><span class="summary__label">${t("sumTotal")}${
            partnerActive()
              ? ` <small class="summary__partner">(${t("partnerPrice")})</small>`
              : discountActive()
                ? ` <small class="summary__partner">(${t("discountPrice")})</small>`
                : ""
          }</span><strong>${formatPriceDisplay(price, getLang())} RSD</strong></div>`);
  };

  // Osveži samo "Ukupno" (bez re-rendera celog summary-ja, da ne zatvori druge editore).
  // Uz njega i tekst ostalih zatvorenih redova: cena dodatka zavisi od paketa.
  const updateTotal = () => {
    const price = orderTotal();
    const totalEl = summaryEl.querySelector<HTMLElement>(".summary__total strong");
    if (totalEl) totalEl.textContent = `${formatPriceDisplay(price, getLang())} RSD`;
    SUM_FIELDS.forEach((f, i) => {
      const row = summaryEl.querySelector<HTMLElement>(`[data-srow="${i}"]`);
      if (!row || row.querySelector(".summary__editor")) return;
      const valueSpan = row.querySelector<HTMLElement>(".summary__value");
      if (valueSpan) valueSpan.textContent = f.display() || "-";
    });
  };

  summaryEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-sedit]");
    if (!btn) return;
    const field = SUM_FIELDS[Number(btn.dataset.sedit)];
    if (!field) return;
    const row = btn.closest<HTMLElement>(".summary__row");
    if (!row) return;

    const existing = row.querySelector<HTMLElement>(".summary__editor");
    if (!existing) {
      // uđi u edit mod
      const valueSpan = row.querySelector<HTMLElement>(".summary__value");
      if (valueSpan) valueSpan.style.display = "none";
      let editor: HTMLInputElement | HTMLSelectElement;
      if (field.kind === "select") {
        const sel = document.createElement("select");
        sel.innerHTML = (field.options?.() ?? [])
          .map(
            (o) =>
              `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`,
          )
          .join("");
        sel.value = field.stored();
        editor = sel;
      } else {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.value = field.stored();
        if (field.kind === "date") inp.readOnly = true;
        editor = inp;
      }
      editor.className = "summary__editor";
      btn.insertAdjacentElement("beforebegin", editor);
      if (field.kind === "date") initDatepicker(editor as HTMLInputElement, () => {});
      btn.textContent = t("sumSave");
    } else {
      // sačuvaj SAMO ovaj red — ostali otvoreni editori ostaju netaknuti
      field.apply((existing as HTMLInputElement | HTMLSelectElement).value);
      existing.remove();
      const valueSpan = row.querySelector<HTMLElement>(".summary__value");
      if (valueSpan) {
        valueSpan.textContent = field.display() || "-";
        valueSpan.style.display = "";
      }
      btn.textContent = t("sumEdit");
      updateTotal();
      saveStep("izmena-u-pregledu"); // izmena pred slanje ide u trag
    }
  });

  const allSteps = [
    stepMotivacija,
    stepPlan,
    stepPol,
    stepDiet,
    stepObroci,
    stepPaket,
    stepLicneInfo,
    stepDatum,
    stepAdresa,
    stepDodatak,
    stepPay,
  ];

  // Generičko skrivanje errora na promenu unutar koraka.
  allSteps.forEach((s) => {
    s.addEventListener("input", () => hideError(s));
    s.addEventListener("change", () => hideError(s));
  });

  // Promena jezika: ponovo iscrtaj kartice (izbor ostaje), listu zona i
  // pregled porudžbine. Poruka o grešci nestaje - bila je na starom jeziku.
  onLangChange(() => {
    renderGoalCards(motivacijaGrid);
    if (state.cilj) selectCardInGrid(motivacijaGrid, state.cilj);
    renderPolCards(polGrid);
    if (state.pol) selectCardInGrid(polGrid, state.pol);
    renderPlan();
    renderDietCards(dietGrid);
    if (state.tipIshrane) selectCardInGrid(dietGrid, state.tipIshrane);
    renderNamirnice();
    renderObroci();
    renderPaket();
    renderDodatak();
    renderZones();
    renderPaymentCards(payGrid);
    if (state.nacinPlacanja) selectCardInGrid(payGrid, state.nacinPlacanja);
    renderSummary();
    allSteps.forEach(hideError);
    // Predlog ispravke mejla se ispisuje na novom jeziku; greška uz polje
    // nestaje, kao i ostale poruke o grešci.
    refreshEmailSuggestion();
  });

  return [
    {
      id: "motivacija",
      el: stepMotivacija,
      // Downsell: bez cilja, pola i plana - prvi korak je jelovnik.
      skip: isDownsell,
      validate: () => {
        if (!state.cilj) {
          showError(stepMotivacija, t("errGoal"));
          return false;
        }
        return true;
      },
    },
    {
      id: "pol",
      el: stepPol,
      skip: isDownsell,
      validate: () => {
        if (!state.pol) {
          showError(stepPol, t("errSex"));
          return false;
        }
        return true;
      },
    },
    {
      id: "plan",
      el: stepPlan,
      onEnter: renderPlan,
      skip: isDownsell,
      validate: () => {
        if (!state.plan) {
          showError(stepPlan, t("errPlan"));
          return false;
        }
        return true;
      },
    },
    {
      id: "diet",
      el: stepDiet,
      onEnter: renderDiet,
      validate: () => {
        if (!state.tipIshrane) {
          showError(stepDiet, t("errDiet"));
          return false;
        }
        return true;
      },
    },
    {
      id: "obroci",
      el: stepObroci,
      onEnter: renderObroci,
      skip: () => orderKind() !== "partial",
      validate: () => {
        if (selectedMeals().length !== 2) {
          showError(stepObroci, t("errMeals"));
          return false;
        }
        return true;
      },
    },
    {
      id: "paket",
      el: stepPaket,
      onEnter: renderPaket,
      // ?ns=year: cena i paket se dogovaraju sa Vuksanom, korak se preskače.
      // ?paket=...: paket je izabran na stranici paketa, korak se preskače.
      skip: () => urlContext.agreedPrice || urlContext.fixedPackage !== null,
      validate: () => {
        if (!state.paket) {
          showError(stepPaket, t("errPackage"));
          return false;
        }
        return true;
      },
    },
    {
      id: "licneInformacije",
      el: stepLicneInfo,
      validate: () => {
        if (!state.ime.trim() || !state.prezime.trim()) {
          showError(stepLicneInfo, t("errName"));
          return false;
        }
        if (!state.datumRodjenja.trim()) {
          showError(stepLicneInfo, t("errBirthDate"));
          return false;
        }
        if (!EMAIL_REGEX.test(state.email.trim())) {
          showError(stepLicneInfo, t("errEmail"));
          return false;
        }
        // Domen sa spiska poznatih grešaka u kucanju - ne puštamo dalje dok se
        // ne ispravi. Poruka stoji uz polje, ispod predloga ispravke.
        const emailFix = suggestEmailFix(state.email);
        if (emailFix) {
          const domen = state.email.slice(state.email.lastIndexOf("@") + 1);
          emailError.textContent = tf("errEmailTypo", { domain: domen });
          emailError.hidden = false;
          emailInput.focus();
          return false;
        }
        const phone = stepLicneInfo.querySelector<HTMLInputElement>("#telefon");
        if (!phone || phone.value.trim() === "") {
          showError(stepLicneInfo, t("errPhoneEmpty"));
          return false;
        }
        if (!isPhoneValid()) {
          showError(stepLicneInfo, t("errPhoneInvalid"));
          return false;
        }
        hideError(stepLicneInfo);
        return true;
      },
    },
    {
      id: "datum",
      el: stepDatum,
      validate: () => {
        if (!state.datumDostave.trim()) {
          showError(stepDatum, t("errStartDate"));
          return false;
        }
        return true;
      },
    },
    {
      id: "adresa",
      el: stepAdresa,
      validate: () => {
        const d = state.dostava;
        if (!d.naselje.trim() || !d.adresa.trim()) {
          showError(stepAdresa, t("errAddress"));
          return false;
        }
        if (!d.kucniBroj.trim() || !d.brojStana.trim() || !d.brojSprata.trim()) {
          showError(stepAdresa, t("errAddressDetails"));
          return false;
        }
        return true;
      },
    },
    {
      id: "dodatak",
      el: stepDodatak,
      onEnter: renderDodatak,
      // Samo uz paket koji ima dodatke (ne uz ?ns=year, ?paket= i custom).
      // Dok paket nije izabran korak se broji, da progress ne skoči.
      skip: () =>
        !extrasOffered() || (state.paket !== null && addOnsFor(state.paket).length === 0),
    },
    {
      id: "placanje",
      el: stepPay,
      onEnter: renderSummary,
    },
  ];
}
