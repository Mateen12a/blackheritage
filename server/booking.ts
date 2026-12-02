import { founderAllowance } from "@shared/founder";
import mongoose from "mongoose";
import { TicketModel, BookingModel, PromoCodeModel, PayoutModel, PlatformSettingModel, EventModel } from "./models";
import { generateTicketCode, buildTicketPdf } from "./tickets";
import { activeGateway } from "./payments";
import { buildEventIcs } from "./calendar";
import { feePolicy, buyerFeeLabel, salesCloseAt } from "@shared/schema";



// ── Fulfillment ──────────────────────────────────────────────────────────────
// One function owns the transition: mark the booking paid, mint single-use
// tickets, record commissions, and email the PDF. Called from the Paystack
// path, the dev simulation, and the manual-ticket route.

export interface FulfillmentResult {
  bookingId: string;
  tickets: { code: string; tierName: string; attendeeName: string; seat: number }[];
}

export async function fulfillBooking(bookingId: string): Promise<FulfillmentResult> {
  // Move status from pending to paid with a single atomic findOneAndUpdate.
  // Only the winning call proceeds to mint tickets and create payouts.
  const booking = (await BookingModel.findOneAndUpdate(
    { _id: bookingId, status: "pending" },
    { $set: { status: "paid", paidAt: new Date() } },
    { new: true }
  ).lean()) as any;

  if (!booking) {
    const existing = (await BookingModel.findById(bookingId).lean()) as any;
    if (!existing) throw new Error("Booking not found");
    if (existing.status === "paid") {
      const existingTickets = await TicketModel.find({ bookingId: existing._id }).sort({ seat: 1 }).lean();
      return {
        bookingId,
        tickets: existingTickets.map((t: any) => ({
          code: t.code,
          tierName: t.tierName,
          attendeeName: t.attendeeName,
          seat: t.seat,
        })),
      };
    }
    throw new Error(`Booking cannot be fulfilled in status: ${existing.status}`);
  }

  const event = await EventModel.findById(booking.eventId).lean();
  const eventTitle = (event as any)?.title || "Event";
  const tiers: any[] = JSON.parse((event as any)?.ticketTypes || "[]");

  // Mint one seat record per quantity: the main tier first, then each add-on
  // (an "Extra person" gets their own scannable ticket at the gate).
  const tickets: any[] = [];
  const mainQty = (booking as any).quantity || 1;
  const mainTier = tiers.find((t: any) => t.name === (booking as any).ticketType);
  const seatPlan: { tierName: string; unitKobo: number }[] = [];
  for (let i = 0; i < mainQty; i++) {
    seatPlan.push({ tierName: (booking as any).ticketType || "General", unitKobo: Number(mainTier?.price || 0) });
  }
  for (const a of ((booking as any).addons || []) as BookingAddon[]) {
    for (let i = 0; i < Number(a.quantity || 0); i++) seatPlan.push({ tierName: a.name, unitKobo: Number(a.unitKobo || 0) });
  }
  const qty = seatPlan.length;
  const listKobo = seatPlan.reduce((s, p) => s + p.unitKobo, 0);
  for (let i = 0; i < qty; i++) {
    let code = generateTicketCode();
    // Codes are unique-indexed; retry on the astronomically unlikely collision
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const doc = await TicketModel.create({
          code,
          eventId: booking.eventId,
          bookingId: booking._id,
          seat: i + 1,
          tierName: seatPlan[i].tierName,
          attendeeName: (booking as any).name,
          attendeeEmail: (booking as any).email,
          // Split what was paid by each seat's list price, so a ₦5,000 add-on
          // is not recorded as costing the same as a ₦25,000 family ticket.
          amountPaid: listKobo > 0
            ? Math.round(((booking as any).totalAmount || 0) * (seatPlan[i].unitKobo / listKobo))
            : Math.round(((booking as any).totalAmount || 0) / qty),
          status: "valid",
        });
        tickets.push(doc);
        break;
      } catch (err: any) {
        if (err?.code === 11000 && attempt < 4) {
          code = generateTicketCode();
          continue;
        }
        throw err;
      }
    }
  }

  // Commissions: platform fee on paid money; organizer-chosen promoter share.
  const settings = await PlatformSettingModel.findOne({ key: "platform" }).lean();
  // Commission is earned on ticket revenue; a buyer-paid service fee is the
  // platform's share itself, not part of what the fee is charged on.
  const serviceFee = Number((booking as any).serviceFeeKobo || 0);
  const total = Math.max(0, ((booking as any).totalAmount || 0) - serviceFee);
  const organizerId = (event as any)?.organizerId;
  let feeBps = settings?.ticketCommissionBps ?? 600;
  // An admin-set rate for this organizer replaces the platform rate.
  if (organizerId) {
    const { User } = await import("./models");
    const o: any = await User.findById(organizerId).select("commissionBps").lean();
    if (typeof o?.commissionBps === "number") feeBps = o.commissionBps;
  }
  let isFounderPerkApplied = false;
  let waivedForThisBooking = 0;
  let totalWaivedCount = 0;
  let founderLimit = 0;

  if (organizerId && total > 0) {
    try {
      const { User } = await import("./models");
      const organizer = await User.findById(organizerId);
      founderLimit = organizer ? founderAllowance(organizer.founderVoucher) : 0;
      if (organizer && founderLimit > 0) {
        const used = Number(organizer.waivedTicketCount || 0);
        if (used < founderLimit) {
          const remainingWaiver = founderLimit - used;
          waivedForThisBooking = Math.min(qty, remainingWaiver);
          totalWaivedCount = used + waivedForThisBooking;
          await User.updateOne(
            { _id: organizer._id },
            { $inc: { waivedTicketCount: waivedForThisBooking } }
          );
          isFounderPerkApplied = true;
        }
      }
    } catch (voucherErr) {
      console.warn("[booking] Founder voucher check failed:", voucherErr);
    }
  }

  // Calculate platform fee with prorated waiver if partially covered. On a
  // split booking Paystack already kept the flat charge sent at initiate, so
  // the ledger records that figure rather than recomputing it.
  // A buyer-paid service fee also covers Paystack's processing; only the
  // platform part (stored at initiate) is the platform's fee.
  // Bookings made before the fees were split carry no buyerPaidProcessing:
  // there, any service fee meant the buyer covered both.
  const buyerPlatformFee = (booking as any).buyerPlatformFeeKobo;
  const splitFlag = (booking as any).buyerPaidProcessing;
  const legacyFee = typeof splitFlag !== "boolean";
  const buyerPaidPlatform = legacyFee ? serviceFee > 0 : typeof buyerPlatformFee === "number";
  const buyerPaidProcessing = legacyFee ? serviceFee > 0 : splitFlag;
  let platformFeeKobo = buyerPaidPlatform
    ? (typeof buyerPlatformFee === "number" ? buyerPlatformFee : serviceFee)
    : platformFeeFor(total, qty, waivedForThisBooking, feeBps);
  if ((booking as any).subaccountSplit && typeof (booking as any).splitChargeKobo === "number") {
    platformFeeKobo = (booking as any).splitChargeKobo;
  }

  const feeNote = isFounderPerkApplied
    ? waivedForThisBooking >= qty
      ? `0% platform fee · Founder perk (${totalWaivedCount}/${founderLimit} tickets used)`
      : `${feeBps / 100}% platform fee on remaining ${qty - waivedForThisBooking} tickets · Founder perk (${totalWaivedCount}/${founderLimit} tickets used)`
    : `${feeBps / 100}% platform commission`;

  await PayoutModel.create({
    kind: "platform_fee",
    eventId: booking.eventId,
    organizerId: (event as any)?.organizerId || null,
    recipientName: "BlackHeritage",
    amount: platformFeeKobo,
    sourceBookingId: booking._id,
    status: "due",
    note: feeNote,
  }).catch(() => {});

    const promoterShareBps = (event as any)?.promoterCommissionBps || 0;
    const promoterName = (event as any)?.promoterName;
    let promoterCommissionKobo = 0;
    if (promoterShareBps > 0 && promoterName) {
      promoterCommissionKobo = Math.round((total * promoterShareBps) / 10000);
      await PayoutModel.create({
        kind: "promoter_commission",
        eventId: booking.eventId,
        organizerId: (event as any)?.organizerId || null,
        recipientName: promoterName,
        amount: promoterCommissionKobo,
        sourceBookingId: booking._id,
        status: "due",
        note: `${promoterShareBps / 100}% promoter share chosen by the organizer`,
      }).catch(() => {});
    }

    // Organizer net share tracking with verification protection
    // The buyer covered the fee on top, so the organizer keeps the full ticket revenue.
    // Money collected in the platform balance (no split) paid Paystack's fee
    // there. When the buyer did not cover it, it comes out of the organizer's
    // share, exactly as a split would have taken it. Cash and POS sales at
    // the gate never touched Paystack.
    const collectedOnline = !(booking as any).subaccountSplit && (booking as any).paymentGateway === "paystack";
    // A split with a zero platform charge makes the subaccount bear Paystack's
    // fee (Founder tickets), so the organizer's real payout is the price less
    // that fee; record what actually lands in their bank.
    const splitBoreFee = Boolean((booking as any).subaccountSplit) && Number((booking as any).splitChargeKobo || 0) === 0;
    // Paystack charges on everything the buyer paid, fee line included.
    const chargedKobo = Number((booking as any).totalAmount || 0);
    const processingKobo = (collectedOnline || splitBoreFee) && !buyerPaidProcessing && total > 0 ? paystackFeeKobo(chargedKobo) : 0;
    const orgNetKobo = Math.max(0, total - (buyerPaidPlatform ? 0 : platformFeeKobo) - promoterCommissionKobo - processingKobo);
    if (orgNetKobo > 0 && organizerId) {
      try {
        const { User } = await import("./models");
        const organizer = await User.findById(organizerId).lean();
        const orgName = (organizer as any)?.displayName || (organizer as any)?.username || (event as any)?.organizerName || "Organizer";
        const isVerified = Boolean((organizer as any)?.isVerified);
        const hasSubaccount = Boolean((organizer as any)?.bankDetails?.subaccountCode);
        const wasAutoSplit = Boolean((booking as any)?.subaccountSplit);
        const gateway = (booking as any)?.paymentGateway;
        const isAutoSplitSettled = isVerified && wasAutoSplit && gateway === "paystack";

        await PayoutModel.create({
          kind: "organizer_payout",
          eventId: booking.eventId,
          organizerId: String(organizerId),
          recipientName: orgName,
          recipientId: (organizer as any)?.bankDetails?.recipientCode || null,
          amount: orgNetKobo,
          sourceBookingId: booking._id,
          status: isAutoSplitSettled ? "settled" : isVerified ? "due" : "pending_verification",
          note: isAutoSplitSettled
            ? "Automatic split settlement via Paystack subaccount"
            : !isVerified
              ? "Pending verification: identity verification required before payout disbursement"
              : !hasSubaccount
                ? "Pending bank setup: link settlement bank account in Settings"
                : "Settlement due for payout transfer",
        }).catch((err: any) => {
          console.warn("Organizer payout note:", err?.message);
        });
      } catch (orgErr: any) {
        console.warn("Organizer lookup for payout notice:", orgErr?.message);
      }
    }

  // (Status and paidAt atomically set on winner above)

  // Branded confirmation email with the PDF attached. Never blocks the
  // response; failures are logged, not thrown.
  try {
    await sendBookingTicketsEmail(booking, event, tickets);
  } catch (emailErr) {
    console.error("Ticket email failed:", emailErr);
  }

  // Tell the organizer money moved on their event. Never blocks fulfillment.
  try {
    if (organizerId) {
      const { User } = await import("./models");
      const organizer = await User.findById(organizerId).lean();
      if (organizer?.email) {
        const { sendOrganizerSaleEmail } = await import("./emails");
        await sendOrganizerSaleEmail(
          { name: (organizer as any).name || (organizer as any).username || "Organizer", email: organizer.email },
          {
            eventTitle,
            eventDate: new Date((event as any).date),
            buyerName: (booking as any).name || "Guest",
            buyerEmail: (booking as any).email || "",
            // The email reads "Sold: 1× Per Family + 2× Extra person".
            tierName: [
              (booking as any).ticketType || "General",
              ...(((booking as any).addons || []) as BookingAddon[]).filter((a) => a.quantity > 0).map((a) => `${a.quantity}× ${a.name}`),
            ].join(" + "),
            quantity: mainQty,
            totalKobo: total,
            bookingRef: (booking as any).paymentReference || String(booking._id).slice(-8).toUpperCase(),
            branding: (event as any)?.branding || null,
          },
        );
      }
    }
  } catch (notifyErr) {
    console.error("Organizer sale notification failed:", notifyErr);
  }
  return {
    bookingId,
    tickets: tickets.map((t: any) => ({
      code: t.code,
      tierName: t.tierName,
      attendeeName: t.attendeeName,
      seat: t.seat,
    })),
  };
}

// ── Platform fee ─────────────────────────────────────────────────────────────
// The Founder perk waives the fee on an organizer's first paid tickets (see
// shared/founder.ts); a booking that straddles the limit pays on the remainder.

export function platformFeeFor(totalKobo: number, qty: number, waivedQty: number, feeBps: number): number {
  const chargeableQty = Math.max(0, qty - waivedQty);
  const chargeableRatio = qty > 0 ? chargeableQty / qty : 1;
  return Math.round((totalKobo * chargeableRatio * feeBps) / 10000);
}

/**
 * Paystack's local card fee on a charge of `amountKobo`: 1.5% plus ₦100, the
 * ₦100 waived under ₦2,500, the whole fee capped at ₦2,000.
 */
export function paystackFeeKobo(amountKobo: number): number {
  const flat = amountKobo >= 250000 ? 10000 : 0;
  return Math.min(200000, Math.ceil(amountKobo * 0.015) + flat);
}

/**
 * The smallest charge, rounded up to a whole naira, that leaves `netKobo`
 * after Paystack's fee. Used when the buyer covers processing, so the
 * organizer receives exactly the ticket price.
 */
export function grossUpForPaystack(netKobo: number): number {
  if (netKobo <= 0) return 0;
  let gross = Math.ceil((netKobo / 0.985) / 100) * 100;
  for (let i = 0; i < 400 && gross - paystackFeeKobo(gross) < netKobo; i++) gross += 100;
  // Above the cap the fee is flat; walk back down to the smallest gross that still covers it.
  while (gross - 100 - paystackFeeKobo(gross - 100) >= netKobo) gross -= 100;
  return gross;
}

/** Read-only preview used at checkout to set Paystack's transaction_charge. */
export async function previewPlatformFee(organizerId: string | null | undefined, qty: number, totalKobo: number): Promise<number> {
  const settings = await PlatformSettingModel.findOne({ key: "platform" }).lean();
  let feeBps = settings?.ticketCommissionBps ?? 600;
  let waivedQty = 0;
  if (organizerId) {
    const { User } = await import("./models");
    const organizer = await User.findById(organizerId).lean();
    if (typeof (organizer as any)?.commissionBps === "number") feeBps = (organizer as any).commissionBps;
    const founderLimit = founderAllowance((organizer as any)?.founderVoucher);
    if (founderLimit > 0) {
      waivedQty = Math.min(qty, Math.max(0, founderLimit - Number((organizer as any).waivedTicketCount || 0)));
    }
  }
  return platformFeeFor(totalKobo, qty, waivedQty, feeBps);
}

// ── Promo validation ─────────────────────────────────────────────────────────

export interface PromoResult {
  ok: boolean;
  message: string;
  discountKobo: number;
  promoId?: string;
}

export async function validatePromo(
  promoCode: string,
  event: any,
  subtotalKobo: number,
): Promise<PromoResult> {
  const code = promoCode.trim().toUpperCase();
  const promo = await PromoCodeModel.findOne({
    code,
    eventId: new mongoose.Types.ObjectId(String(event._id)),
  }).lean();

  if (!promo) return { ok: false, message: `Code ${code} is not valid for this event`, discountKobo: 0 };
  if (!promo.active) return { ok: false, message: `Code ${code} is no longer active`, discountKobo: 0 };
  if (promo.expiresAt && new Date(promo.expiresAt).getTime() < Date.now()) {
    return { ok: false, message: `Code ${code} expired on ${new Date(promo.expiresAt).toLocaleDateString("en-NG", { timeZone: "Africa/Lagos" })}`, discountKobo: 0 };
  }
  if (promo.maxUses != null && promo.usedCount >= promo.maxUses) {
    return { ok: false, message: `Code ${code} has reached its usage limit`, discountKobo: 0 };
  }

  const discount =
    promo.kind === "percent"
      ? Math.round((subtotalKobo * promo.value) / 100)
      : Math.min(promo.value, subtotalKobo);

  return { ok: true, message: `Code ${code} applied`, discountKobo: discount, promoId: String(promo._id) };
}

// ── Quote: server-computed pricing ───────────────────────────────────────────

export interface BookingQuote {
  unitPriceKobo: number;
  quantity: number;
  subtotalKobo: number;
  discountKobo: number;
  totalKobo: number;
  /**
   * Added on top when the organizer passes fees to the buyer: the platform
   * fee plus Paystack's processing fee, so the organizer receives exactly
   * the ticket price.
   */
  serviceFeeKobo: number;
  /** The platform's part of serviceFeeKobo (0 under the Founder perk). */
  platformFeeKobo: number;
  buyerPaysPlatform: boolean;
  buyerPaysProcessing: boolean;
  /** "Service fee", "Processing fee" or "Service & processing fee". */
  feeLabel: string;
  available: number;
  promoApplied: boolean;
  promoMessage: string;
  ticketType: string;
  promoId?: string;
  /** Add-ons priced into this order (only those with quantity > 0). */
  addons: BookingAddon[];
}

export interface BookingAddon {
  name: string;
  quantity: number;
  unitKobo: number;
}

/** Tiers sold only alongside `parentName` (their `addonFor` names it). */
export function addonTiersFor(tiers: any[], parentName: string): any[] {
  return tiers.filter((t) => t && t.addonFor && String(t.addonFor) === parentName);
}

/** Every tier a booking holds seats on: the main tier plus its add-ons. */
export function bookingSeatLines(booking: { ticketType?: string; quantity?: number; addons?: { name: string; quantity: number }[] | null }): { name: string; quantity: number }[] {
  const lines = [{ name: String(booking.ticketType || ""), quantity: Number(booking.quantity || 0) }];
  for (const a of booking.addons || []) {
    if (a && a.name && Number(a.quantity) > 0) lines.push({ name: String(a.name), quantity: Number(a.quantity) });
  }
  return lines;
}

/**
 * Hold (delta > 0) or release (delta < 0) seats for every line of an order
 * on the event's tier JSON and its capacity counter. A hold refuses, and
 * changes nothing, when any line no longer fits.
 */
export async function adjustTierSeats(
  eventId: string,
  lines: { name: string; quantity: number }[],
  direction: 1 | -1,
  opts: { touchCapacity?: boolean } = {},
): Promise<{ ok: true } | { ok: false; message: string }> {
  const fresh = await EventModel.findById(eventId).lean();
  if (!fresh) return { ok: false, message: "That event no longer exists, or the link is wrong." };
  const tiers: any[] = JSON.parse((fresh as any).ticketTypes || "[]");
  let total = 0;
  for (const line of lines) {
    if (line.quantity <= 0) continue;
    const tier = tiers.find((t) => t.name === line.name);
    if (!tier) {
      if (direction === 1) return { ok: false, message: `${line.name} is no longer on sale.` };
      continue;
    }
    const sold = Number(tier.sold || 0);
    if (direction === 1 && sold + line.quantity > Number(tier.capacity || 0)) {
      return { ok: false, message: `Only ${Math.max(0, Number(tier.capacity || 0) - sold)} left in ${line.name}. Someone was faster.` };
    }
    tier.sold = Math.max(0, sold + direction * line.quantity);
    total += line.quantity;
  }
  const set: any = { ticketTypes: JSON.stringify(tiers) };
  if (opts.touchCapacity !== false) {
    set.capacity = Math.max(0, Number((fresh as any).capacity || 0) - direction * total);
  }
  await EventModel.updateOne({ _id: (fresh as any)._id }, { $set: set });
  return { ok: true };
}

export async function quoteBooking(input: {
  eventId: string;
  tierName: string;
  quantity: number;
  promoCode?: string;
  addons?: { name: string; quantity: number }[];
}): Promise<{ ok: boolean; message?: string; quote?: BookingQuote }> {
  const event = await EventModel.findById(input.eventId).lean();
  if (!event) return { ok: false, message: "Event not found" };
  if ((event as any).status === "draft" || (event as any).status === "unpublished") {
    return { ok: false, message: "Ticket sales are closed for this event" };
  }
  // A finished event is over, whatever its publish status says. No charging
  // cards for a show that already happened. The organizer's end time wins.
  const closesAt = salesCloseAt(event as any);
  if (closesAt !== null && closesAt < Date.now()) {
    return { ok: false, message: "This event has ended. Tickets are no longer on sale." };
  }

  const tiers: any[] = JSON.parse((event as any).ticketTypes || "[]");
  const tier = tiers.find((t) => t.name === input.tierName);
  if (!tier) return { ok: false, message: "Choose a ticket tier" };
  // An add-on is never an order on its own.
  if (tier.addonFor) return { ok: false, message: `${tier.name} is added to a ${tier.addonFor} ticket. Choose ${tier.addonFor} first.` };
  const windowProblem = (t: any): string | null => {
    if (t.saleClose && new Date(t.saleClose).getTime() < Date.now()) {
      return `Sales for ${t.name} closed on ${new Date(t.saleClose).toLocaleDateString("en-NG", { timeZone: "Africa/Lagos" })}`;
    }
    if (t.saleOpen && new Date(t.saleOpen).getTime() > Date.now()) {
      return `Sales for ${t.name} open on ${new Date(t.saleOpen).toLocaleDateString("en-NG", { timeZone: "Africa/Lagos" })}`;
    }
    return null;
  };
  const tierProblem = windowProblem(tier);
  if (tierProblem) return { ok: false, message: tierProblem };

  const available = Math.max(0, Number(tier.capacity || 0) - Number(tier.sold || 0));
  if (input.quantity > available) {
    return { ok: false, message: `Only ${available} ticket${available === 1 ? "" : "s"} left for ${tier.name}` };
  }

  // Add-ons ride on this tier: same order, same payment.
  const allowed = addonTiersFor(tiers, tier.name);
  const addons: BookingAddon[] = [];
  for (const want of input.addons || []) {
    const qty = Math.floor(Number(want?.quantity || 0));
    if (qty <= 0) continue;
    const addon = allowed.find((t) => t.name === want.name);
    if (!addon) return { ok: false, message: `${want.name} can't be added to ${tier.name}.` };
    const problem = windowProblem(addon);
    if (problem) return { ok: false, message: problem };
    const left = Math.max(0, Number(addon.capacity || 0) - Number(addon.sold || 0));
    if (qty > left) return { ok: false, message: `Only ${left} ${addon.name} left` };
    if (addons.some((a) => a.name === addon.name)) continue;
    addons.push({ name: addon.name, quantity: qty, unitKobo: Math.round(Number(addon.price || 0)) });
  }
  const addonQty = addons.reduce((s, a) => s + a.quantity, 0);
  const addonKobo = addons.reduce((s, a) => s + a.unitKobo * a.quantity, 0);

  const subtotal = Math.round(Number(tier.price) * input.quantity) + addonKobo;
  let discount = 0;
  let promoApplied = false;
  let promoMessage = "";
  let promoId: string | undefined;

  if (input.promoCode && input.promoCode.trim()) {
    const promo = await validatePromo(input.promoCode, event, subtotal);
    if (!promo.ok) return { ok: false, message: promo.message };
    discount = promo.discountKobo;
    promoApplied = true;
    promoMessage = promo.message;
    promoId = promo.promoId;
  }

  // The organizer chooses, separately, whether the buyer covers the platform
  // fee (Founder waiver included) and whether the buyer covers Paystack's
  // processing fee. Processing is grossed up on whatever is charged, so the
  // organizer's side is exact. Both land on one fee line at checkout.
  const ticketsKobo = subtotal - discount;
  const policy = feePolicy(event as any);
  const platformFeeKobo = policy.platform && ticketsKobo > 0
    ? await previewPlatformFee((event as any).organizerId, input.quantity + addonQty, ticketsKobo)
    : 0;
  const beforeProcessing = ticketsKobo + platformFeeKobo;
  const charged = policy.processing && ticketsKobo > 0 ? grossUpForPaystack(beforeProcessing) : beforeProcessing;
  const serviceFeeKobo = ticketsKobo > 0 ? charged - ticketsKobo : 0;

  return {
    ok: true,
    quote: {
      unitPriceKobo: Math.round(Number(tier.price)),
      quantity: input.quantity,
      subtotalKobo: subtotal,
      discountKobo: discount,
      totalKobo: ticketsKobo + serviceFeeKobo,
      serviceFeeKobo,
      platformFeeKobo,
      buyerPaysPlatform: policy.platform,
      buyerPaysProcessing: policy.processing,
      feeLabel: buyerFeeLabel(policy),
      available,
      promoApplied,
      promoMessage,
      ticketType: tier.name,
      promoId,
      addons,
    },
  };
}

export async function getPlatformSettings() {
  let doc = await PlatformSettingModel.findOne({ key: "platform" }).lean();
  if (!doc) {
    doc = (await PlatformSettingModel.create({ key: "platform" })).toObject();
  }
  return doc;
}

// ── Gate sales ───────────────────────────────────────────────────────────
// A ticket sold at the door for cash, POS, or transfer is a real sale: it
// holds seats against the tier exactly like online checkout, becomes a paid
// booking in the ledger (paymentGateway "manual" marks it offline money), and
// mints scannable tickets via the same fulfillment engine. Comps stay on the
// complimentary route; this one is for money that changed hands.
export interface GateSaleInput {
  eventId: string;
  issuedById: string;
  tierName: string;
  quantity: number;
  unitPriceKobo: number;
  method: "cash" | "pos" | "transfer" | "free";
  buyerName: string;
  buyerEmail?: string;
  buyerPhone?: string;
}

const GATE_METHOD_LABEL: Record<GateSaleInput["method"], string> = {
  cash: "Cash",
  pos: "POS",
  transfer: "Bank transfer",
  free: "Free",
};

export async function createGateSale(input: GateSaleInput): Promise<{ ok: boolean; message?: string; booking?: any; tickets?: any[] }> {
  const event = await EventModel.findById(input.eventId).lean();
  if (!event) return { ok: false, message: "Event not found" };

  const tiers: any[] = JSON.parse((event as any).ticketTypes || "[]");
  const tier = tiers.find((t) => t.name === input.tierName);
  if (!tier) return { ok: false, message: "Choose a ticket tier" };

  // Same seat math as quoteBooking: the door competes with online buyers for
  // the same capacity, so a gate sale must never overshoot it.
  const available = Math.max(0, Number(tier.capacity || 0) - Number(tier.sold || 0));
  if (input.quantity > available) {
    return { ok: false, message: `Only ${available} ticket${available === 1 ? "" : "s"} left for ${tier.name}` };
  }

  const isFree = input.method === "free" || input.unitPriceKobo <= 0;
  const totalKobo = isFree ? 0 : Math.round(input.unitPriceKobo) * input.quantity;

  // Hold the seats, mirroring the initiate route (tier.sold, event capacity).
  const fresh = await EventModel.findById(input.eventId).lean();
  if (!fresh) return { ok: false, message: "Event not found" };
  const freshTiers = JSON.parse((fresh as any).ticketTypes || "[]");
  const freshTier = freshTiers.find((t: any) => t.name === input.tierName);
  if (!freshTier || Number(freshTier.sold || 0) + input.quantity > Number(freshTier.capacity || 0)) {
    return { ok: false, message: `Only ${freshTier ? Number(freshTier.capacity || 0) - Number(freshTier.sold || 0) : 0} left in ${input.tierName}. Someone was faster.` };
  }
  freshTier.sold = Number(freshTier.sold || 0) + input.quantity;
  await EventModel.updateOne(
    { _id: fresh._id },
    {
      $set: {
        ticketTypes: JSON.stringify(freshTiers),
        capacity: Math.max(0, Number((fresh as any).capacity || 0) - input.quantity),
      },
    },
  );

  try {
    const reference = `GATE-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const booking = await BookingModel.create({
      // Walk-in sales often have no email. The placeholder used to be a
      // plausible-looking address (gate@blackhevents.com) that silently
      // swallowed the CSV and any later receipt. This one is unmistakably
      // synthetic, so the attendee list stays honest and nothing real is
      // ever mailed by accident.
      email: input.buyerEmail || "walk-in+no-email@blackhevents.com",
      name: input.buyerName,
      eventId: new mongoose.Types.ObjectId(input.eventId),
      ticketType: input.tierName,
      quantity: input.quantity,
      totalAmount: totalKobo,
      status: "pending",
      paymentIntentId: null,
      paymentReference: reference,
      paymentGateway: "manual",
      gatewayTxnId: `gate:${input.method}`,
      phone: input.buyerPhone || null,
      isVerified: false,
      remindersDisabled: true, // they bought at the door; no pre-event drips
    });

    const fulfillment = await fulfillBooking(String(booking._id));
    return { ok: true, booking, tickets: fulfillment.tickets };
  } catch (err: any) {
    // Roll back the seat hold so a failed sale never leaks capacity.
    try {
      const rollback = await EventModel.findById(input.eventId).lean();
      if (rollback) {
        const rollbackTiers = JSON.parse((rollback as any).ticketTypes || "[]");
        const rollbackTier = rollbackTiers.find((t: any) => t.name === input.tierName);
        if (rollbackTier) {
          rollbackTier.sold = Math.max(0, Number(rollbackTier.sold || 0) - input.quantity);
          await EventModel.updateOne(
            { _id: rollback._id },
            {
              $set: {
                ticketTypes: JSON.stringify(rollbackTiers),
                capacity: Number((rollback as any).capacity || 0) + input.quantity,
              },
            },
          );
        }
      }
    } catch {
      // Best effort; the booking never landed, so the count is off by at most
      // one sale and the organizer can edit the tier.
    }
    console.error("Gate sale failed:", err);
    return { ok: false, message: "Could not record that sale. The seats were released; try again." };
  }
}

/**
 * The buyer's ticket email: branded body, PDF and calendar invite. Used at
 * fulfilment and again when a buyer asks for their tickets by email.
 */
export async function sendBookingTicketsEmail(booking: any, event: any, tickets: any[]): Promise<void> {
  const eventTitle = (event as any)?.title || "Event";
  const serviceFee = Number((booking as any).serviceFeeKobo || 0);
  const total = Math.max(0, ((booking as any).totalAmount || 0) - serviceFee);
  if (activeGateway() !== "simulated" || process.env.RESEND_API_KEY) {
    const { sendTicketEmail } = await import("./emails");
    const pdf = await buildTicketPdf(
      tickets.map((t: any) => ({
        code: t.code,
        tierName: t.tierName,
        attendeeName: t.attendeeName,
        seat: t.seat,
      })),
      {
        title: eventTitle,
        date: new Date((event as any).date),
        location: (event as any)?.location || "To be announced",
        branding: (event as any)?.branding || null,
      },
    );
    await sendTicketEmail(
      { name: (booking as any).name, email: (booking as any).email },
      {
        eventTitle,
        eventDate: new Date((event as any).date),
        eventLocation: (event as any)?.location || "To be announced",
        branding: (event as any)?.branding || null,
        imageUrl: (event as any)?.imageUrl || null,
        presenter: (event as any)?.partnerSettings?.presenter || null,
        tickets: tickets.map((t: any) => ({
          code: t.code,
          tierName: t.tierName,
          attendeeName: t.attendeeName,
          seat: t.seat,
        })),
        totalPaidKobo: total,
        serviceFeeKobo: serviceFee,
        bookingRef: (booking as any).paymentReference || String(booking._id ?? booking.id).slice(-8).toUpperCase(),
        pdfBase64: Buffer.from(pdf).toString("base64"),
        icsBase64: Buffer.from(
          buildEventIcs(
            {
              id: String((event as any)._id ?? (event as any).id),
              title: eventTitle,
              date: (event as any).date,
              location: (event as any)?.location || "To be announced",
              description: (event as any)?.description || "",
              slug: (event as any)?.slug,
            },
            process.env.PUBLIC_APP_URL || "https://blackhevents.com",
          ),
          "utf8",
        ).toString("base64"),
      },
    );
  }
}
