import { state } from "./state";
import { urlContext } from "./urlParams";
import { buildPayload } from "./payload";
import { bulletproofSubmit } from "./bulletproof";
import { cancelAbandoned } from "./abandoned";
import { backupOrder, getWorkingOrderId, markBackupConfirmed } from "./backup";
import { getPackage, packageCode, raiffeisenCode } from "../config/packages";
import { computePrice, formatPrice } from "../config/pricing";
import { activeAddOn, discountActive, orderKind, orderTotal, partnerActive, selectedMeals } from "./order";
import { isMaxPlan } from "../config/plans";
import { ENDPOINTS } from "../config/endpoints";
import { CARD_PAYMENT_ENABLED, CHECKOUT_FIRST, PRICING_V3, SEND_GENDER_GOAL, UPLATNICA_PATH } from "../config/flags";
import { POL_MAP, CILJ_MAP } from "./registration";
import { getPhoneNumber } from "./phone";
import { EMAIL_REGEX, showError, hideError } from "./validation";
import { localizedPath, t } from "./i18n";

// =====================================================================
// Glavni submit handler.
//   Kartica → checkout, pa Make (sa brojem plaćanja), pa redirect u banku
//   Pouzeće / Firma → Make webhook + redirect na thank-you stranicu
// Sve uz bulletproof slanje na Make i čekanje njegove potvrde.
// =====================================================================

/**
 * Navigacija na TOP prozor (Raiffeisen/thank-you izlaze iz iframe-a).
 * U iframe-u: parent navigira (preko postMessage) da se sačuvaju query
 * parametri — cross-origin `window.top.location` iz iframe-a ih gubi.
 * Fallback (direktno) ako parent ne sluša.
 */
function navigateTop(url: string): void {
  const inIframe = window.parent && window.parent !== window;
  if (inIframe) {
    window.parent.postMessage({ type: "nutribox-redirect", url }, "*");
    window.setTimeout(() => {
      try {
        (window.top ?? window).location.href = url;
      } catch {
        window.location.href = url;
      }
    }, 500);
    return;
  }
  window.location.href = url;
}

function setButtonLoading(btn: HTMLButtonElement, loading: boolean, original: string) {
  btn.disabled = loading;
  btn.textContent = loading ? t("loading") : original;
}

/**
 * Koliko najduže čekamo potvrdu od Make-a pre nego što javimo grešku.
 *
 * Slanje pokušava tri puta (odmah, pa posle 1s, pa posle 3s), pa prozor
 * mora da pokrije i njih i spor odgovor. Podignuto sa 6s na 10s posle
 * 28.09.2026: porudžbina iz Instagram pregledača na iPhone-u stizala je
 * 12 sekundi, sve je bilo uredno, a kupcu je izašla greška.
 *
 * Dugme tih 10s stoji na "Učitavanje...", pa kupac vidi da se nešto
 * dešava; bolje to nego lažna greška na kraju popunjavanja.
 */
const DELIVERY_WAIT_MS = 10000;

/**
 * "Hvala" stranice za ?ns=year (cena dogovorena sa Vuksanom). Pouzeće ide
 * na postojeću /hvala-pouzece (odluka klijenta, 28.09.2026) - ona bez
 * ?cena= prikazuje 78.400 upisano u tekstu. Kartica ima svoju stranicu.
 */
const AGREED_PRICE_TY: Partial<Record<string, string>> = {
  Pouzeće: "/hvala-pouzece",
  Kartica: "/hvala-kartica-dogovor",
};

/**
 * Isti order_id kroz sve pokušaje iste porudžbine.
 *
 * Bez ovoga bi svaki ponovni klik napravio novu porudžbinu, pa bi dedup u
 * Make-u (po order_id) prestao da radi i kupac bi ušao dvaput.
 */
let pendingOrderId = "";

// Poruka kad potvrda ne stigne je t("errDeliveryFailed") (translations.ts).
// Bez broja porudžbine: kad slanje ne prođe, ona nigde nije ni upisana, pa
// taj broj nema gde da se pronađe - kupcu bi bio samo zbunjujuć.

/**
 * Sačekaj potvrdu prijema, ali kupca ne drži duže od DELIVERY_WAIT_MS.
 *
 * Vraća false kad potvrda ne stigne na vreme - tada pozivalac prikazuje
 * grešku i NE vodi kupca dalje. Porudžbina ostaje u localStorage redu i
 * slanje se nastavlja u pozadini, ali na to se više ne oslanjamo.
 */
function waitForDelivery(delivered: Promise<boolean>): Promise<boolean> {
  return Promise.race([
    delivered,
    new Promise<boolean>((resolve) =>
      window.setTimeout(() => resolve(false), DELIVERY_WAIT_MS),
    ),
  ]);
}

export function attachSubmit(form: HTMLFormElement): void {
  const paymentStep = form.querySelector<HTMLElement>('[data-step="placanje"]');

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    e.stopPropagation();

    if (!paymentStep) return;

    // --- VALIDACIJA ---
    const nacin = state.nacinPlacanja;
    if (!nacin) {
      showError(paymentStep, t("errPayment"));
      return;
    }

    const checkboxes = paymentStep.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"].consent',
    );
    const allChecked = Array.from(checkboxes).every((c) => c.checked);
    if (!allChecked) {
      showError(paymentStep, t("errConsent"));
      return;
    }

    if (nacin === "Firma") {
      const f = state.firma;
      const prazno =
        !f.nazivFirme.trim() ||
        !f.adresaFirme.trim() ||
        !f.emailFirme.trim() ||
        !f.pibFirme.trim() ||
        !f.maticniBrojFirme.trim();
      if (prazno) {
        showError(paymentStep, t("errCompany"));
        return;
      }
      if (!EMAIL_REGEX.test(f.emailFirme.trim())) {
        showError(paymentStep, t("errCompanyEmail"));
        return;
      }
    }

    if (!state.email) {
      showError(paymentStep, t("errEmailRequired"));
      return;
    }

    hideError(paymentStep);
    // Abandoned se NE gasi ovde, nego tek kad Make potvrdi porudžbinu.
    // Ako slanje padne a kupac zatvori stranicu, abandoned je poslednje što
    // nam ostavlja njegov broj telefona - i tada nam najviše treba.

    const payload = buildPayload();
    // Isti broj koji nose i zapisi o koracima. Pri ponovnom pokušaju ostaje
    // onaj prvi, da dedup u Make-u i dalje prepozna istu porudžbinu.
    payload.order_id = pendingOrderId || getWorkingOrderId();
    const pkg = state.paket ? getPackage(state.paket) : undefined;

    const btn =
      form.querySelector<HTMLButtonElement>('[data-nav="submit"]') ??
      form.querySelector<HTMLButtonElement>('button[type="submit"]');
    const originalText = btn?.textContent ?? "Plati";

    // ---------------- POUZEĆE / FIRMA ----------------
    // (i kartica kad je cena dogovorena - ?ns=year: nema iznosa za banku,
    // pa kartica ide istim putem kao pouzeće, samo na svoju "hvala" stranicu)
    if (nacin !== "Kartica" || urlContext.agreedPrice) {
      const { orderId, delivered } = bulletproofSubmit(payload);
      backupOrder(payload); // rezervni trag, nezavisan od Make-a

      // Pouzeće → /hvala-pouzece (cena stiže kao ?cena=). Firma → /hvala-firma,
      // ista za sve pakete (do 30.09.2026 bile 4 identične /hvala-{dani}-firma).
      // ?ns=year → po načinu plaćanja (AGREED_PRICE_TY).
      const tyPath = urlContext.agreedPrice
        ? (AGREED_PRICE_TY[nacin] ?? AGREED_PRICE_TY["Pouzeće"] ?? "/hvala-pouzece")
        : nacin === "Pouzeće"
          ? "/hvala-pouzece"
          : "/hvala-firma";

      const tyParams = new URLSearchParams();
      if (urlContext.affiliate) tyParams.set("affiliate", urlContext.affiliate);
      if (urlContext.discountCode)
        tyParams.set("discountCode", urlContext.discountCode);
      if (state.paket) tyParams.set("paket", state.paket);
      if (urlContext.isCustomPlan) {
        tyParams.set("plan", "custom");
        tyParams.set("customPlanName", urlContext.customPlanName);
      }
      // Konačna cena (paket + popust + dodatak) → TY samo prikaže.
      const tyCena = orderTotal();
      if (tyCena != null) tyParams.set("cena", formatPrice(tyCena));
      // /hvala-pouzece na ?ns=year menja rečenicu sa iznosom u "prema dogovoru".
      if (urlContext.agreedPrice) tyParams.set("ns", urlContext.ns);
      tyParams.set("order_id", orderId);

      // Sačekaj da Make potvrdi prijem PRE odlaska na "hvala" stranicu.
      // Bez ovoga browser ume da prekine zahtev u letu, a beacon ne uskače
      // jer ga Make-ov CORS odbija (vidi bulletproof.ts). Dugme je u
      // međuvremenu na "Učitavanje...", da niko ne klikne dvaput.
      pendingOrderId = orderId;
      if (btn) setButtonLoading(btn, true, originalText);
      if (!(await waitForDelivery(delivered))) {
        // Bez potvrde NE vodimo kupca na "hvala" - to je bio tihi gubitak
        // porudžbine. Ponovni klik šalje isti order_id, pa dedup radi.
        if (btn) setButtonLoading(btn, false, originalText);
        showError(paymentStep, t("errDeliveryFailed"));
        return;
      }

      await markBackupConfirmed(orderId);
      cancelAbandoned(); // potvrđeno → nema više razloga za abandoned
      // Na jeziku kupca: /en/hvala-... (Webflow Localization).
      navigateTop(
        ENDPOINTS.thankYouBase + localizedPath(tyPath) + "?" + tyParams.toString(),
      );
      return;
    }

    // ---------------- KARTICA ----------------
    if (btn) setButtonLoading(btn, true, originalText);

    const cardOrderId = payload.order_id as string;
    pendingOrderId = cardOrderId;
    // Rezervni trag odmah na klik, pre banke i pre Make-a. Ako se dalje
    // išta zaglavi a kupac ode, nepotvrđen red pali alarm na Slack.
    backupOrder(payload);

    // PRIVREMENO (firma zatvorena): bez raifpay-a → uputstva za uplatu.
    // Sve ispod ovog bloka je raifpay kod - netaknut, samo nedostižan.
    if (!CARD_PAYMENT_ENABLED) {
      const { delivered } = bulletproofSubmit(payload);
      const kod = pkg ? raiffeisenCode(pkg, isMaxPlan(state.plan)) : "";
      const cena = state.paket
        ? computePrice(state.paket, urlContext, state.plan, state.pol)
        : null;
      const puna = state.paket
        ? computePrice(
            state.paket,
            { affiliate: "", discountCode: "", isCustomPlan: false, customPlanName: "" },
            state.plan,
            state.pol,
          )
        : null;

      const up = new URLSearchParams();
      if (state.paket) up.set("paket", state.paket);
      if (kod) up.set("kod", kod);
      if (cena != null) up.set("cena", formatPrice(cena));
      // TY stranica po ovome bira koji QR/uplatnicu da prikaže.
      if (cena != null && puna != null && cena !== puna) up.set("popust", "1");
      up.set("order_id", payload.order_id as string);

      if (!(await waitForDelivery(delivered))) {
        if (btn) setButtonLoading(btn, false, originalText);
        showError(paymentStep, t("errDeliveryFailed"));
        return;
      }
      await markBackupConfirmed(cardOrderId);
      cancelAbandoned();
      navigateTop(
        ENDPOINTS.thankYouBase + localizedPath(UPLATNICA_PATH) + "?" + up.toString(),
      );
      return;
    }

    let finalPlan: string;
    if (urlContext.isCustomPlan) finalPlan = "custom";
    // ?testiranje-placanja=true → poseban raifpay kod "test" (100 RSD).
    // NE "probni" - to je pravi probni paket (3.500).
    else if (urlContext.isTest) finalPlan = "test";
    else finalPlan = pkg ? packageCode(pkg, isMaxPlan(state.plan), orderKind()) : "";

    const phoneNumber = getPhoneNumber() || state.telefon;

    const checkoutPayload: Record<string, unknown> = {
      plan: finalPlan,
      email: state.email,
      name: state.ime,
      lastname: state.prezime,
      phoneNumber,
      // Raiffeisen stranica ostaje na srpskom dok Nikola ne potvrdi da
      // checkout prima i "en"/"ru".
      locale: "sr",
      affiliate: urlContext.affiliate,
      discountCode: urlContext.discountCode,
      order_id: payload.order_id,
    };
    if (urlContext.isCustomPlan) {
      checkoutPayload.customPlanName = urlContext.customPlanName;
    }
    // Nutribox 3.0: backend nepoznat kod odbija (INVALID_DISCOUNT_CODE) - kod
    // iz starog linka ne sme da obori plaćanje. Ide samo važeći kod (NUTRI20).
    if (PRICING_V3) {
      const code = discountActive();
      if (code) checkoutPayload.discountCode = code;
      else delete checkoutPayload.discountCode;
      delete checkoutPayload.affiliate;
    }
    // Partner: iznos računa backend iz paketa, veličine i ove oznake.
    if (partnerActive()) checkoutPayload.partner = true;
    // Isti obroci i dodatak kao u registraciji - inače ručna provera.
    const mealSlots = selectedMeals();
    if (mealSlots.length > 0) checkoutPayload.mealSlots = mealSlots;
    const addOn = activeAddOn();
    if (addOn) checkoutPayload.addOn = addOn;
    // Nutribox 3.0: veličinu i iznos Nikolin backend računa iz pola i cilja.
    if (SEND_GENDER_GOAL) {
      if (state.pol && POL_MAP[state.pol]) checkoutPayload.gender = POL_MAP[state.pol];
      if (state.plan) checkoutPayload.goal = CILJ_MAP[state.plan];
    }

    // Redosled (Nikolin zahtev, 03.10.2026): prvo plaćanje u banci, pa
    // porudžbina u Make sa brojem tog plaćanja, pa potvrda, pa banka.
    // Nikola tim brojem (raifpayOrderId) vezuje uplatu za registrovanog
    // kupca. Stari redosled (porudžbina u Make odmah, istovremeno sa
    // checkout-om, bez broja) ostaje gde CHECKOUT_FIRST nije uključen.
    let delivered: Promise<boolean> | null = null;
    if (!CHECKOUT_FIRST) ({ delivered } = bulletproofSubmit(payload));

    let checkout: Checkout;
    try {
      checkout = await getCheckout(checkoutPayload);
    } catch (err) {
      // Po novom redosledu porudžbina namerno NE ide u Make: kupac će
      // kliknuti ponovo ili izabrati pouzeće, sa ISTIM order_id-jem, a Make
      // bi taj drugi pokušaj odbacio kao duplikat i ostala bi prva, pogrešna
      // verzija. Ako kupac odustane, ostaje rezervni red iz backupOrder-a i
      // alarm na Slack-u.
      if (btn) setButtonLoading(btn, false, originalText);
      showError(paymentStep, t("errCheckout"));
      // Detalji (endpoint/origin/plan) ostaju u konzoli za dijagnostiku.
      console.error("[nutribox] checkout error:", err, {
        endpoint: ENDPOINTS.raiffeisenCheckout,
        origin: location.origin,
        plan: finalPlan,
      });
      return;
    }

    if (!delivered) {
      attachRaifpayOrderId(payload, checkout.orderId);
      ({ delivered } = bulletproofSubmit(payload));
    }

    // Raiffeisen odvodi kupca sa stranice - i ovde prvo potvrda od Make-a.
    // Ako potvrde nema, NE puštamo kupca na plaćanje: gore je naplatiti
    // porudžbinu koju nemamo nego tražiti da klikne ponovo. Ponovni klik
    // dobija ISTO plaćanje (getCheckout), pa se broj ne menja.
    if (!(await waitForDelivery(delivered))) {
      if (btn) setButtonLoading(btn, false, originalText);
      showError(paymentStep, t("errDeliveryFailed"));
      return;
    }
    await markBackupConfirmed(cardOrderId);
    cancelAbandoned();
    navigateTop(checkout.redirectUrl);
  });
}

// =====================================================================
// Checkout (plaćanje u banci preko Nikolinog raifpay-a).
// =====================================================================

interface Checkout {
  /** Broj plaćanja, npr. "ORD196FAE711AF0D463". "" ako ga odgovor nema. */
  orderId: string;
  redirectUrl: string;
}

/** Koliko najduže čekamo raifpay pre nego što javimo da kartica ne radi. */
const CHECKOUT_WAIT_MS = 10000;

/** Ponovno korišćenje plaćanja ako nemamo `expiresAt` iz odgovora. */
const CHECKOUT_REUSE_MS = 15 * 60 * 1000;

/**
 * Poslednje napravljeno plaćanje za ovu porudžbinu.
 *
 * Kad Make ne potvrdi na vreme, kupac klikne ponovo. Novo plaćanje bi
 * imalo NOV broj, a Make bi drugi pokušaj (isti order_id) odbacio kao
 * duplikat - Nikola bi dobio prvi broj, a kupac platio drugi. Zato isti
 * zahtev dobija isto plaćanje dok ono ne istekne.
 */
let lastCheckout: { key: string; until: number; result: Checkout } | null = null;

async function getCheckout(body: Record<string, unknown>): Promise<Checkout> {
  const key = JSON.stringify(body);
  if (lastCheckout && lastCheckout.key === key && Date.now() < lastCheckout.until) {
    return lastCheckout.result;
  }

  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), CHECKOUT_WAIT_MS);
  try {
    const response = await fetch(ENDPOINTS.raiffeisenCheckout, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: key,
      signal: ctrl.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error("HTTP " + response.status + " - " + text);
    }
    const data = (await response.json()) as {
      orderId?: string;
      redirectUrl?: string;
      expiresAt?: string;
    };
    if (!data.redirectUrl) throw new Error("Nema redirectUrl u odgovoru");

    // Isti broj stoji i na kraju redirectUrl-a - rezerva ako polje fali.
    const orderId =
      data.orderId || (data.redirectUrl.match(/ORD[0-9A-Za-z]+/) ?? [""])[0];
    const expires = data.expiresAt ? Date.parse(data.expiresAt) : NaN;
    const result: Checkout = { orderId, redirectUrl: data.redirectUrl };
    lastCheckout = {
      key,
      // Minut rezerve: kupac ne sme da stigne u banku na plaćanje koje je
      // upravo isteklo.
      until: Number.isFinite(expires) ? expires - 60_000 : Date.now() + CHECKOUT_REUSE_MS,
      result,
    };
    return result;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Broj plaćanja u Nikolinu registraciju (na prvom nivou, pored
 * nacinPlacanja: "card") i, radi traga u Make-u, u sam payload.
 */
function attachRaifpayOrderId(payload: Record<string, unknown>, orderId: string): void {
  if (!orderId) return;
  payload.raifpayOrderId = orderId;
  const raw = payload.registrationJson;
  if (typeof raw !== "string" || !raw) return;
  try {
    const reg = JSON.parse(raw) as Record<string, unknown>;
    reg.raifpayOrderId = orderId;
    payload.registrationJson = JSON.stringify(reg);
  } catch {
    /* registracija ostaje kakva jeste - bolje bez broja nego bez porudžbine */
  }
}
