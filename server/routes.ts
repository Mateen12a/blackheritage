import type { Express, Response } from "express";
import type { Server } from "http";
import express from "express";
import path from "path";
import fs from "fs";
import multer from "multer";
import { storage, mapEventLean, mapVendor } from "./storage";
import { buildEventIcs } from "./calendar";
import { api } from "@shared/routes";
import { EMAIL_HINT, EMAIL_PATTERN, isValidEmail } from "@shared/email";
import {
  insertDraftEventSchema, missingEventPublishFields, insertMessageSchema, bookingInitiateSchema, bookingFinalizeSchema,
  promoCreateSchema, manualTicketSchema, gateSaleSchema, scanRequestSchema, scanOverrideSchema,
  scanSyncSchema, teamCreateSchema, platformSettingsSchema,
  eventSettingsSchema, brandingSchema, waitlistJoinSchema,
  type InsertEvent,
} from "@shared/schema";
import { z } from "zod";
import Stripe from "stripe";
import bcrypt from "bcryptjs";
import { User, TicketModel, ScanEventModel, PlatformSettingModel, BookingModel, WaitlistModel, NativeSponsorModel, OrganizerLeadModel } from "./models";
import mongoose from "mongoose";
import { fulfillBooking, quoteBooking, validatePromo, getPlatformSettings, createGateSale, previewPlatformFee } from "./booking";
import { initializePayment, verifyPayment, refundPayment, activeGateway, isPaystackConfigured, isPaystackSignatureValid } from "./payments";
import { buildTicketPdf, generateTicketCode } from "./tickets";
import { seedPlatform } from "./seed";
import { sendManualTicketEmail, sendRefundEmail, sendFollowerDropEmail } from "./emails";
import { extractEventFromFile, isAIConfigured, aiUploadLimiter, suggestEventCopy, generateFlyerArt, FLYER_ART_STYLES } from "./ai";
import { rateLimit } from "./auth";
import { saveUpload, optimizeImage, MAX_UPLOAD_BYTES } from "./media-storage";
import { publishToUser, subscribeToStream } from "./realtime";
import { playbookPdf, PLAYBOOK_FILENAME } from "./playbook";
import { isEmailConfigured, sendPlaybookEmail } from "./emails";
import { registerChallengeRoutes } from "./challenges";
import { registerBroadcastRoutes, recordCheckoutOptIn } from "./broadcasts";
import { TALENT_HUNT } from "@shared/challenge";
import { isTierOnSale } from "@shared/tiers";
import crypto from "crypto";
import { format } from "date-fns";

const uploadRoot = process.cwd();

/** URL-safe slug from a title: "Easter Sunday Gala!" -> "easter-sunday-gala" */
function slugify(title: string): string {
  return String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/**
 * Mongoose validation failures (an empty required field, a bad enum) arrive
 * here as ValidationErrors. Express 4 does not forward rejections from async
 * handlers, so letting one escape leaves the request unanswered forever - the
 * browser keeps spinning and the submit button stays disabled. Answer with the
 * offending field so the form can point at it.
 * Returns true when the response has been sent.
 */
function respondMongooseValidation(err: any, res: Response): boolean {
  if (err?.name !== "ValidationError") return false;
  const first = Object.values((err.errors || {}) as Record<string, any>)[0] as any;
  res.status(400).json({
    message: first?.message || "Some required details are missing.",
    field: first?.path,
  });
  return true;
}

/**
 * Normalizes a human display name into hub-link shape: "Sip & Paint .NG" →
 * "sip-paint-ng". Same rule the client uses when it has no slug to work with.
 */
function hubSlugGuess(name: string): string {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Resolves an organizer from a hub link.
 *
 * This has to be tolerant. The client can render a working-looking hub for any
 * link it can build: including one derived from a display name when an event
 * payload carried no slug, so a strict lookup here produced the worst kind of
 * bug: a page that looks fine and a Follow button that says the account "no
 * longer exists". Every /api/organizers/:slug route uses this one lookup so a
 * link the app can show is a link the app can act on.
 */
async function resolveOrganizerBySlug(rawSlug: string): Promise<any | null> {
  const slug = String(rawSlug || "").trim().toLowerCase();
  if (!slug) return null;

  const direct = await User.findOne({
    $or: [{ organizerSlug: slug }, { username: slug }],
  }).lean();
  if (direct) return direct;

  if (mongoose.Types.ObjectId.isValid(slug)) {
    const byId = await User.findById(slug).lean();
    if (byId) return byId;
  }

  // Display-name approximation, e.g. the exact link the event page fallback
  // builds. Only accepted when it identifies one account: two organizers can
  // share a display name, and opening the wrong hub would be worse than 404.
  //
  // No projection here on purpose: callers read the whole organizer (bio,
  // logo, followersCount, theme). Trimming the fields to just the ones this
  // lookup needs turned a working hub into a blank one.
  const candidates = await User.find({ role: { $in: ["organizer", "admin"] } }).lean();
  const matches = candidates.filter(
    (u: any) => hubSlugGuess(u.displayName) === slug || hubSlugGuess(u.username) === slug,
  );
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Events store the organizer's name but not their hub slug, so event pages
 * used to guess a slug from the display name. Attaching the real one keeps
 * share links, follows and notifications pointing at the same page.
 */
async function withOrganizerSlug<T extends { organizerId?: string | null }>(
  events: T[],
): Promise<(T & { organizerSlug: string | null; organizerName: string | null })[]> {
  const ids = Array.from(
    new Set(
      events
        .map((e) => e?.organizerId)
        .filter((id): id is string => !!id && mongoose.Types.ObjectId.isValid(id)),
    ),
  );
  if (ids.length === 0) {
    return events.map((e) => ({
      ...e,
      organizerSlug: (e as any).organizerSlug ?? null,
      organizerName: (e as any).organizerName ?? null,
    }));
  }

  // One lookup carries both the public hub slug and the name shown on cards:
  // the host line is the entry point to following an organizer, so it belongs
  // on the same payload as the slug rather than a second round trip.
  const orgs = await User.find({ _id: { $in: ids } })
    .select("organizerSlug username displayName")
    .lean();
  const slugById = new Map<string, string | null>();
  const nameById = new Map<string, string | null>();
  orgs.forEach((o: any) => {
    const id = String(o._id);
    slugById.set(id, o.organizerSlug || o.username || null);
    nameById.set(id, o.displayName || o.username || null);
  });

  return events.map((e) => ({
    ...e,
    organizerSlug: (e as any).organizerSlug ?? slugById.get(String(e.organizerId)) ?? null,
    organizerName: (e as any).organizerName ?? nameById.get(String(e.organizerId)) ?? null,
  }));
}

// ── Media uploads ──
// Content goes to Cloudflare R2 when it is configured, and to
// uploads/portfolio on disk otherwise (dev and tests). See media-storage.ts.
const UPLOAD_DIR = path.resolve(process.cwd(), "uploads", "portfolio");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const portfolioUpload = multer({
  // Buffered, then handed to media-storage: that module picks R2 or the disk.
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (_req, file, cb) => {
    const okType = file.mimetype.startsWith("image/") || file.mimetype === "video/mp4" || file.mimetype === "video/quicktime" || file.mimetype === "video/webm";
    if (!okType) return cb(new Error("Only images, MP4, WebM or MOV files are allowed"));
    cb(null, true);
  },
});


// An event with tiers has no independent price or capacity: the page header,
// share cards and OG tags read event.price, so it is derived here from the
// cheapest paid tier (0 only when every tier is free), and capacity is the
// seats still open across tiers. Without this, a ₦6,000 event read "Free".
function priceAndCapacityFromTiers(ticketTypes: unknown): { price: number; capacity: number } | null {
  let tiers: any[] = [];
  try { tiers = JSON.parse(String(ticketTypes || "[]")); } catch { return null; }
  if (!Array.isArray(tiers) || tiers.length === 0) return null;
  const paid = tiers.map((t) => Number(t.price || 0)).filter((n) => n > 0);
  const capacity = tiers.reduce((sum, t) => sum + Math.max(0, Number(t.capacity || 0) - Number(t.sold || 0)), 0);
  return { price: paid.length ? Math.min(...paid) : 0, capacity };
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // Health check for Render wake up
  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  // BH Talent Hunt: online contest entries and judging.
  registerChallengeRoutes(app);
  registerBroadcastRoutes(app);

  // ── Launch Video & Stills Export Endpoints ──
  app.post("/api/export-launch-video", express.raw({ type: "*/*", limit: "150mb" }), async (req, res) => {
    try {
      const outDir = path.resolve(process.cwd(), "out");
      fs.mkdirSync(outDir, { recursive: true });
      const targetPath = path.join(outDir, "blackheritage_launch_silent.mp4");
      const buffer = req.body;
      if (!buffer || !buffer.length) {
        return res.status(400).json({ error: "Empty video body" });
      }
      fs.writeFileSync(targetPath, buffer);
      console.log(`[Launch Video] Successfully wrote ${buffer.length} bytes to ${targetPath}`);
      return res.json({ success: true, path: targetPath, size: buffer.length });
    } catch (err: any) {
      console.error("[Launch Video] Export error:", err);
      return res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/export-launch-still", express.json({ limit: "50mb" }), async (req, res) => {
    try {
      const { filename, imageBase64 } = req.body;
      if (!filename || !imageBase64) {
        return res.status(400).json({ error: "Missing filename or imageBase64" });
      }
      const stillsDir = path.resolve(process.cwd(), "out", "stills");
      fs.mkdirSync(stillsDir, { recursive: true });
      const targetPath = path.join(stillsDir, filename);
      const cleanBase64 = imageBase64.replace(/^data:image\/\w+;base64,/, "");
      fs.writeFileSync(targetPath, Buffer.from(cleanBase64, "base64"));
      console.log(`[Launch Still] Successfully wrote ${filename} to ${targetPath}`);
      return res.json({ success: true, path: targetPath });
    } catch (err: any) {
      console.error("[Launch Still] Export error:", err);
      return res.status(500).json({ error: err.message });
    }
  });

  // Serve uploaded portfolio files and event flyers
  app.use("/uploads/portfolio", express.static(UPLOAD_DIR, { maxAge: "30d" }));
  const EVENTS_DIR = path.resolve(process.cwd(), "client", "public", "events");
  app.use("/events", express.static(EVENTS_DIR, { maxAge: "30d" }));

  // ── Organizer onboarding checklist ──
  // One read, honest conditions, no gamification: what is actually left
  // before the organizer's first clean launch.
  app.get("/api/setup-checklist", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    if (user.role === "user" && !user.teamOwnerId) {
      return res.status(403).json({ message: "This page is for organizer accounts. Sign in as an organizer, or create one." });
    }
    try {
      const uid = (user.teamOwnerId || user._id).toString();
      const fresh = await User.findById(uid).select("displayName bio logoUrl accentHex socials bankDetails isVerified").lean();
      const myEvents = await storage.getAllEvents();
      const own = myEvents.filter((e: any) => e.organizerId === uid);
      const { BookingModel } = await import("./models");
      const sold = own.length
        ? await BookingModel.countDocuments({ eventId: { $in: own.map((e: any) => e.id) }, status: "paid" }).catch(() => 0)
        : 0;
      const socials: any = (fresh as any)?.socials || {};
      const hasSocial = Boolean(socials.instagram || socials.twitter || socials.whatsapp || socials.website);
      const steps = [
        { key: "profile", label: "Complete your profile", done: Boolean((fresh as any)?.displayName && (fresh as any)?.bio), href: "/settings", cta: "Settings" },
        { key: "logo", label: "Upload your logo", done: Boolean((fresh as any)?.logoUrl), href: "/settings", cta: "Settings" },
        { key: "brand", label: "Pick your brand color", done: Boolean((fresh as any)?.accentHex), href: "/admin?tab=brand", cta: "Brand" },
        { key: "bank", label: "Link bank for payouts", done: Boolean((fresh as any)?.bankDetails?.accountNumber), href: "/settings#bank", cta: "Payouts" },
        { key: "verify", label: "Verify your identity", done: Boolean((fresh as any)?.isVerified), href: "/settings#verification", cta: "Verify" },
        { key: "event", label: "Create your first event", done: own.length > 0, href: "/admin/events/new", cta: "Create" },
        { key: "socials", label: "Add a social link", done: hasSocial, href: "/settings", cta: "Settings" },
        { key: "sold", label: "Sell your first ticket", done: sold > 0, href: "/admin/events/new", cta: "Events" },
      ];
      return res.json({
        steps,
        complete: steps.filter((s) => s.done).length,
        total: steps.length,
      });
    } catch (err) {
      console.error("Setup checklist error:", err);
      return res.status(500).json({ message: "Could not load your setup progress" });
    }
  });

  // ── Social preview cards for event pages ──
  // WhatsApp, X, and iMessage read OG tags from the raw HTML. A pure SPA
  // shell shows a generic card, so /e/:slug and /events/:id serve index.html
  // with the event's title, date, venue, and cover image injected. Crawlers
  // get real tags; browsers get the same app as before.
  const escapeHtml = (s: string) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
  const sendEventPageWithMeta = async (param: string, res: any) => {
    try {
      const indexPath = path.resolve(process.cwd(), "client", "dist", "index.html");
      const devPath = path.resolve(process.cwd(), "client", "index.html");
      const filePath = fs.existsSync(indexPath) ? indexPath : devPath;
      if (!fs.existsSync(filePath)) return res.status(404).send("Not found");
      let html = fs.readFileSync(filePath, "utf8");

      let event: any = null;
      const isId = /^[0-9a-fA-F]{24}$/.test(param);
      if (isId) {
        event = await storage.getEvent(param);
      } else {
        const { EventModel } = await import("./models");
        const doc = await EventModel.findOne({ slug: param.toLowerCase() }).lean()
          || await EventModel.findOne({ slugAliases: param.toLowerCase() }).lean();
        if (doc) event = mapEventLean(doc);
      }

      if (event && (event as any).visibility !== "invite_only" && (event as any).status === "published") {
        const base = process.env.PUBLIC_APP_URL || "https://blackhevents.com";
        const dateStr = new Date(event.date).toLocaleString("en-NG", { timeZone: "Africa/Lagos", hour12: true,
          weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
        });
        const title = event.title || "Black Heritage Entertainment & Events";
        const desc = `${dateStr} · ${event.location || "Nigeria"}`;
        const image = /^https?:\/\//.test(event.imageUrl || "") ? event.imageUrl : `${base}${event.imageUrl || "/favicon.png"}`;
        const url = (event as any).slug ? `${base}/e/${(event as any).slug}` : `${base}/events/${event.id}`;

        // Crawlers take the first og: tag they meet, so the shell's generic
        // tags must go before the event's tags are injected. WhatsApp and
        // Instagram previews then resolve to exactly one clean set instead
        // of competing with the favicon.
        html = html
          .replace(/<meta\s[^>]*property="(?:og|twitter):[^"]*"[^>]*>/gi, "")
          .replace(/<meta\s[^>]*name="(?:og|twitter):[^"]*"[^>]*>/gi, "")
          .replace(/<meta\s[^>]*name="description"[^>]*>/gi, "")
          .replace(/<link\s[^>]*rel="canonical"[^>]*>/gi, "")
          .replace(/<title>[^<]*<\/title>/i, () => `<title>${escapeHtml(title)} · Black Heritage Entertainment & Events</title>`);

        // Cheapest live tier in naira for the search-engine offer block;
        // malformed tiers fall back to the legacy price field.
        let minPrice = Math.round((event.price || 0) / 100);
        try {
          const tiers = JSON.parse((event as any).ticketTypes || "[]");
          const tierPrices = tiers
            .filter((t: any) => t && isTierOnSale(t) && Number(t.price) > 0)
            .map((t: any) => Math.round(Number(t.price) / 100));
          if (tierPrices.length) minPrice = Math.min(minPrice === 0 ? Infinity : minPrice, ...tierPrices);
        } catch { /* keep legacy price */ }

        const ld = {
          "@context": "https://schema.org",
          "@type": "Event",
          name: title,
          startDate: new Date(event.date).toISOString(),
          eventStatus: "https://schema.org/EventScheduled",
          image: [image],
          description: `${desc}. ${String(event.description || "").slice(0, 160)}`.trim(),
          location: { "@type": "Place", name: event.location || "Nigeria", address: event.location || "Nigeria" },
          offers: {
            "@type": "Offer",
            url,
            priceCurrency: "NGN",
            price: String(minPrice),
            availability: "https://schema.org/InStock",
          },
        };
        const ldScript = `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>`;

        // Previews and search results carry the price; the search snippet adds
        // the organizer's own summary after the date and venue.
        const priceLine = minPrice > 0 ? `Tickets from ₦${minPrice.toLocaleString("en-NG")}` : "Free entry";
        const shareDesc = `${desc} · ${priceLine}`;
        const searchDesc = `${shareDesc}. ${String(event.description || "").replace(/\s+/g, " ").slice(0, 140)}`.trim();

        const tags =
          `<meta name="description" content="${escapeHtml(searchDesc)}" />\n` +
          `<link rel="canonical" href="${escapeHtml(url)}" />\n` +
          `<meta property="og:title" content="${escapeHtml(title)}" />\n` +
          `<meta property="og:description" content="${escapeHtml(shareDesc)}" />\n` +
          `<meta property="og:image" content="${escapeHtml(image)}" />\n` +
          `<meta property="og:url" content="${escapeHtml(url)}" />\n` +
          `<meta property="og:type" content="website" />\n` +
          `<meta property="og:site_name" content="Black Heritage Entertainment & Events" />\n` +
          `<meta name="twitter:card" content="summary_large_image" />\n` +
          `<meta name="twitter:title" content="${escapeHtml(title)}" />\n` +
          `<meta name="twitter:description" content="${escapeHtml(shareDesc)}" />\n` +
          `<meta name="twitter:image" content="${escapeHtml(image)}" />\n` +
          ldScript;
        // Slow-network help: start the flyer download alongside the JS, and
        // ship the event itself so the page renders without a second round
        // trip. Only public, published events reach this branch.
        const [withSlug] = await withOrganizerSlug([event as any]);
        const bootstrap = JSON.stringify({ key: (event as any).slug || String(event.id), event: withSlug })
          .replace(/</g, "\\u003c")
          .replace(new RegExp(String.fromCharCode(0x2028), "g"), "\\u2028")
          .replace(new RegExp(String.fromCharCode(0x2029), "g"), "\\u2029");
        const speed =
          `<link rel="preload" as="image" href="${escapeHtml(image)}" fetchpriority="high" />\n` +
          `<script>window.__BH_EVENT__=${bootstrap}</script>`;
        html = html.replace("</head>", () => `${tags}\n${speed}\n  </head>`);
      }

      res.set("Cache-Control", "public, max-age=300");
      return res.send(html);
    } catch (err) {
      console.error("Event page meta error:", err);
      return res.status(500).send("Server error");
    }
  };
  // ── Social preview cards for organizer hubs and talent profiles ──
  // Same idea as events: the shell's generic tags are swapped for the
  // profile's name, summary, and image, so a shared /o/ or /t/ link previews
  // as that organizer or that talent instead of the homepage.
  const sendProfilePageWithMeta = async (
    res: any,
    load: () => Promise<{ title: string; desc: string; image: string | null; url: string; ld: Record<string, any>; ogType?: string } | null>,
  ) => {
    try {
      const indexPath = path.resolve(process.cwd(), "client", "dist", "index.html");
      const devPath = path.resolve(process.cwd(), "client", "index.html");
      const filePath = fs.existsSync(indexPath) ? indexPath : devPath;
      if (!fs.existsSync(filePath)) return res.status(404).send("Not found");
      let html = fs.readFileSync(filePath, "utf8");

      const meta = await load();
      if (meta) {
        const base = process.env.PUBLIC_APP_URL || "https://blackhevents.com";
        const image = meta.image
          ? /^https?:\/\//.test(meta.image) ? meta.image : `${base}${meta.image}`
          : `${base}/og-home-v2.jpg`;
        html = html
          .replace(/<meta\s[^>]*property="(?:og|twitter):[^"]*"[^>]*>/gi, "")
          .replace(/<meta\s[^>]*name="(?:og|twitter):[^"]*"[^>]*>/gi, "")
          .replace(/<meta\s[^>]*name="description"[^>]*>/gi, "")
          .replace(/<link\s[^>]*rel="canonical"[^>]*>/gi, "")
          .replace(/<title>[^<]*<\/title>/i, () => `<title>${escapeHtml(meta.title)} · Black Heritage Entertainment & Events</title>`);
        const ldScript = `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", ...meta.ld, image: [image], url: meta.url }).replace(/</g, "\\u003c")}</script>`;
        const tags =
          `<meta name="description" content="${escapeHtml(meta.desc)}" />\n` +
          `<link rel="canonical" href="${escapeHtml(meta.url)}" />\n` +
          `<meta property="og:title" content="${escapeHtml(meta.title)}" />\n` +
          `<meta property="og:description" content="${escapeHtml(meta.desc)}" />\n` +
          `<meta property="og:image" content="${escapeHtml(image)}" />\n` +
          `<meta property="og:url" content="${escapeHtml(meta.url)}" />\n` +
          `<meta property="og:type" content="${escapeHtml(meta.ogType || "profile")}" />\n` +
          `<meta property="og:site_name" content="Black Heritage Entertainment & Events" />\n` +
          `<meta name="twitter:card" content="summary_large_image" />\n` +
          `<meta name="twitter:title" content="${escapeHtml(meta.title)}" />\n` +
          `<meta name="twitter:description" content="${escapeHtml(meta.desc)}" />\n` +
          `<meta name="twitter:image" content="${escapeHtml(image)}" />\n` +
          ldScript;
        html = html.replace("</head>", () => `${tags}\n  </head>`);
      }
      res.set("Cache-Control", "public, max-age=300");
      return res.send(html);
    } catch (err) {
      console.error("Profile page meta error:", err);
      return res.status(500).send("Server error");
    }
  };

  const oneLine = (s: unknown, max: number) => {
    const t = String(s || "").replace(/\s+/g, " ").trim();
    return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
  };

  const organizerMeta = async (slug: string) => {
    const org = await resolveOrganizerBySlug(slug);
    if (!org) return null;
    const base = process.env.PUBLIC_APP_URL || "https://blackhevents.com";
    const name = org.displayName || org.username;
    const orgId = String(org._id);
    const { EventModel } = await import("./models");
    const upcoming = await EventModel.countDocuments({
      organizerId: orgId,
      status: "published",
      visibility: { $ne: "invite_only" },
      archivedAt: null,
      date: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    });
    const lead = upcoming > 0
      ? `${upcoming} upcoming event${upcoming === 1 ? "" : "s"} · Tickets on Black Heritage`
      : "Events and tickets on Black Heritage";
    const bio = oneLine(org.bio, 140);
    const url = `${base}/o/${org.organizerSlug || org.username}`;
    return {
      title: name,
      desc: bio ? `${lead}. ${bio}` : lead,
      image: org.coverUrl || org.logoUrl || null,
      url,
      ld: { "@type": "Organization", name, description: bio || lead, ...(org.logoUrl ? { logo: org.logoUrl } : {}) },
    };
  };

  const talentMeta = async (key: string) => {
    const { VendorModel } = await import("./models");
    const k = String(key).toLowerCase();
    const doc: any = mongoose.Types.ObjectId.isValid(k)
      ? await VendorModel.findById(k).lean()
      : await VendorModel.findOne({ slug: k }).lean() || await VendorModel.findOne({ slugAliases: k }).lean();
    if (!doc || doc.status !== "published") return null;
    const base = process.env.PUBLIC_APP_URL || "https://blackhevents.com";
    const name = doc.businessName || "Talent on Black Heritage";
    const category = doc.category === "Other" && doc.categoryLabel ? doc.categoryLabel : doc.category;
    const area = doc.city || doc.serviceArea || "Nigeria";
    let cover: string | null = null;
    try {
      const g = JSON.parse(doc.gallery || "[]");
      cover = (Array.isArray(g) && g.find((u: any) => typeof u === "string" && !/\.(mp4|webm|mov)(\?|$)/i.test(u))) || null;
    } catch { /* no gallery */ }
    const lead = [category, area].filter(Boolean).join(" · ") + " · Book on Black Heritage";
    const about = oneLine(doc.description, 140);
    const url = doc.slug ? `${base}/t/${doc.slug}` : `${base}/talent/${doc._id}`;
    return {
      title: name,
      desc: about ? `${lead}. ${about}` : lead,
      image: cover || doc.branding?.logoUrl || null,
      url,
      ld: { "@type": "LocalBusiness", name, description: about || lead, areaServed: area },
    };
  };

  app.get("/o/:slug", (req, res) => { void sendProfilePageWithMeta(res, () => organizerMeta(String(req.params.slug))); });
  for (const p of ["/t/:key", "/v/:key", "/talent/:key", "/vendors/:key"]) {
    app.get(p, (req, res) => { void sendProfilePageWithMeta(res, () => talentMeta(String(req.params.key))); });
  }

  // The Talent Hunt page gets its own search listing and link preview, so a
  // shared /challenges link shows the contest and not the homepage card.
  app.get("/challenges", (_req, res) => {
    void sendProfilePageWithMeta(res, async () => {
      const base = process.env.PUBLIC_APP_URL || "https://blackhevents.com";
      const pool = `₦${(TALENT_HUNT.prizeNaira * 3).toLocaleString("en-NG")}`;
      const title = `${TALENT_HUNT.title}: ${pool} in prizes up for grabs`;
      const desc = `Sing, dance or make people laugh. Three winners share ${pool} and perform at the ${TALENT_HUNT.stage.title}, OAU Ile-Ife, ${TALENT_HUNT.stage.date}. Free to enter. Entries close ${TALENT_HUNT.closesOn}.`;
      return {
        title, desc, image: "/og-challenges.png", url: `${base}/challenges`, ogType: "website",
        ld: { "@type": "WebPage", name: title, description: desc },
      };
    });
  });
  app.get("/e/:slug", (req, res) => { void sendEventPageWithMeta(String(req.params.slug), res); });
  app.get("/events/:id", (req, res) => { void sendEventPageWithMeta(String(req.params.id), res); });

  // Reminder opt-out: one click from any reminder email, no login needed.
  // The token is the booking id, which is unguessable enough for a per-
  // booking, low-stakes preference. Marks only this booking, never the
  // buyer's account-wide email preferences.
  app.get("/api/bookings/:id/reminders/unsubscribe", async (req, res) => {
    try {
      const b = await BookingModel.findByIdAndUpdate(String(req.params.id), { remindersDisabled: true });
      if (!b) return res.status(404).send("This booking no longer exists.");
      res.set("Content-Type", "text/html");
      return res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reminders stopped</title></head><body style="font-family:Arial,Helvetica,sans-serif;background:#f4f2ee;margin:0;padding:48px 16px;text-align:center;"><div style="max-width:420px;margin:0 auto;background:#fff;border:1px solid #e5e2dc;border-radius:12px;padding:32px 24px;"><div style="font-size:22px;font-weight:bold;">Reminders stopped</div><p style="color:#555;font-size:14px;line-height:1.5;">You will not get any more reminder emails for this event. Your tickets stay valid and download any time on the My Tickets page.</p></div></body></html>`);
    } catch (err: any) {
      console.error("Reminder unsubscribe error:", err?.message);
      return res.status(500).send("Something went wrong. Try again.");
    }
  });

  // ── Universal calendar file: /api/events/:id/calendar.ics ──
  // One .ics covers Apple Calendar, Outlook, Google, and Samsung. Public
  // route (no auth): ticket emails and guest devices must fetch it without
  // a session. Draft and unpublished events 404 so private links stay private.
  app.get("/api/events/:id/calendar.ics", async (req, res) => {
    try {
      const event = await storage.getEvent(String(req.params.id));
      if (!event || (event as any).status === "draft" || (event as any).status === "unpublished") {
        return res.status(404).send("Not found");
      }
      const base = process.env.PUBLIC_APP_URL || "https://blackhevents.com";
      const ics = buildEventIcs(
        {
          id: event.id,
          title: event.title,
          date: event.date,
          location: event.location,
          description: event.description,
          slug: (event as any).slug,
        },
        base,
      );
      res.set("Content-Type", "text/calendar; charset=utf-8");
      res.set("Content-Disposition", `attachment; filename="event-${event.id}.ics"`);
      res.set("Cache-Control", "public, max-age=600");
      return res.send(ics);
    } catch (err: any) {
      console.error("ICS route error:", err?.message);
      return res.status(500).send("Server error");
    }
  });

  // ── AI event extraction: flyer/document upload → form prefill JSON ──
  // Organizer-only, rate limited, files stay in memory and go to the model,
  // never to disk. The response is a suggestion for the form; nothing is
  // created or published by the model.
  const aiUpload = multer({ storage: multer.memoryStorage(), limits: aiUploadLimiter.limits });
  // Rate limit sits INSIDE the handler, applied only once auth passed: gate
  // rejections must not consume the organizer's extraction budget.
  const aiRateLimit = rateLimit(10, 10 * 60 * 1000);
  app.post("/api/ai/extract-event", (req: any, res: any) => {
    if (!req.isAuthenticated() || (req.user as any).role === "user") {
      return res.status(403).json({ message: "Only organizer accounts can use extraction" });
    }
    if (!isAIConfigured()) {
      return res.status(503).json({ message: "The flyer reader is switched off right now. Ask the platform admin to enable AI tools." });
    }
    aiRateLimit(req, res, () => {
    aiUpload.single("file")(req, res, (err: any) => {
      if (err) return res.status(400).json({ message: err.message || "Upload failed" });
      if (!req.file) return res.status(400).json({ message: "Choose a flyer image, PDF, or document" });
      if (!aiUploadLimiter.okMime(req.file.mimetype)) {
        return res.status(400).json({ message: "Upload a flyer image, PDF, or text document" });
      }
      extractEventFromFile(req.file)
        .then((details) => res.json({ details }))
        .catch((e: any) => {
          console.error("AI extraction failed:", e.message);
          res.status(422).json({ message: e.message || "The flyer reader hit a snag. Try again in a moment." });
        });
    });
    });
  });

  // AI copy suggestion: description variants, announcement lines, hub bio.
  // Same trust pattern as extraction: the model proposes, the organizer
  // reviews and edits, nothing saves itself.
  app.post("/api/ai/copy", (req: any, res: any) => {
    if (!req.isAuthenticated() || (req.user as any).role === "user") {
      return res.status(403).json({ message: "Only organizer accounts can use copy suggestions" });
    }
    if (!isAIConfigured()) {
      return res.status(503).json({ message: "The writing helper is switched off right now. Ask the platform admin to enable AI tools." });
    }
    aiRateLimit(req, res, () => {
      const kind = req.body?.kind;
      if (kind !== "description" && kind !== "announcement" && kind !== "bio") {
        return res.status(400).json({ message: "Unknown copy kind" });
      }
      suggestEventCopy({ kind, facts: req.body?.facts || {} })
        .then((result) => res.json(result))
        .catch((e: any) => {
          console.error("AI copy failed:", e.message);
          res.status(422).json({ message: e.message || "The writing helper hit a snag. Try again in a moment." });
        });
    });
  });

  // Flyer Studio artwork: background art only (no words, no faces); the
  // studio typesets the real details on top. Images cost more than text, so
  // this has its own, tighter budget.
  const aiArtRateLimit = rateLimit(8, 10 * 60 * 1000);
  app.post("/api/ai/flyer-art", (req: any, res: any) => {
    if (!req.isAuthenticated() || (req.user as any).role === "user") {
      return res.status(403).json({ message: "Only organizer accounts can make flyer artwork" });
    }
    if (!isAIConfigured()) {
      return res.status(503).json({ message: "The artwork maker is switched off right now. Use your event photo or a colour background." });
    }
    aiArtRateLimit(req, res, () => {
      const { vibe, style, format, calm, colours } = req.body || {};
      if (!(style in FLYER_ART_STYLES)) return res.status(400).json({ message: "Pick an art style" });
      if (!["post", "story", "square"].includes(format)) return res.status(400).json({ message: "Unknown flyer size" });
      generateFlyerArt({ vibe: String(vibe || ""), style, format, calm, colours: Array.isArray(colours) ? colours : [] })
        .then((img) => res.json({ image: `data:${img.mimeType};base64,${img.data}` }))
        .catch((e: any) => {
          console.error("AI art failed:", e.message);
          res.status(422).json({ message: e.message || "The artwork maker hit a snag. Try again in a moment." });
        });
    });
  });

  // Legacy Stripe intent, kept for older clients. Paystack owns ticket checkout.
  const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

  // Events API
  app.get(api.events.list.path, async (req, res) => {
    try {
      const user = req.user as any;
      let events;
      
      if (req.isAuthenticated() && req.query.manage === 'true') {
        if (user.role === 'admin') {
          events = await (storage as any).getAllEvents();
        } else {
          events = await (storage as any).getAllEvents();
          events = events.filter((e: any) => e.organizerId === user._id.toString());
        }
        // Archived means "deleted, records kept": it leaves every list, the
        // owner's and admin's included. Bookings and payouts still find it.
        const { EventModel } = await import("./models");
        const archived = new Set(
          (await EventModel.find({ archivedAt: { $ne: null } }).select("_id").lean()).map((d: any) => String(d._id)),
        );
        events = events.filter((e: any) => !archived.has(String(e.id)));
      } else {
        events = await storage.getEvents();
      }

      // Public payloads carry the real hub slug so /o/:slug links are never a
      // display-name guess. (Manage views get it too: harmless and consistent.)
      res.json(await withOrganizerSlug(events as any[]));
    } catch (err) {
      console.error("Events error:", err);
      res.status(500).json({ message: "We could not load events just now. Try again in a moment." });
    }
  });

  // Verify context must register before /api/events/:id or "verify-context"
  // would be swallowed as an event id.
  app.get("/api/events/verify-context", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    const organizerId = user.teamOwnerId || user._id.toString();
    try {
      const events = await storage.getAllEvents();
      const now = Date.now();
      const upcoming = events
        .filter((e: any) => e.organizerId === organizerId && new Date(e.date).getTime() >= now - 24 * 60 * 60 * 1000)
        .sort((a: any, b: any) => new Date(a.date).getTime() - new Date(b.date).getTime());
      const target = upcoming[0];
      if (!target) return res.json({ eventId: null, tickets: [] });
      const tickets = await TicketModel.find({
        eventId: new mongoose.Types.ObjectId(String(target.id)),
        status: "valid",
      }).lean();
      res.json({
        eventId: String(target.id),
        eventTitle: target.title,
        tickets: tickets.map((t: any) => ({ code: t.code, tierName: t.tierName, attendeeName: t.attendeeName })),
      });
    } catch (err) {
      console.error("Verify context error:", err);
      res.status(500).json({ message: "Could not load the gate list" });
    }
  });

  // ── Business applications (sponsor / vendor spots on an event) ──
  // Public POST from the event page's Partner modal. Stored as a pending
  // business_booking; the organizer gets an email and sees it in Manage Event.
  app.post("/api/events/:id/business-applications", async (req, res) => {
    try {
      const { EventModel, BusinessBookingModel } = await import("./models");
      const event = await EventModel.findById(req.params.id).lean();
      if (!event) return res.status(404).json({ message: "That event no longer exists." });

      const body = req.body || {};
      // The organizer decides who can apply and on what terms. The card only
      // exists when they switched it on, for the types they chose, until
      // their closing date; package and price come from their list, never
      // from the request body.
      const partner: any = (event as any).partnerSettings || {};
      const allowed: string[] = Array.isArray(partner.types) ? partner.types : [];
      if ((event as any).businessApplicationsEnabled !== true || allowed.length === 0) {
        return res.status(400).json({ message: "This event is not taking partner applications." });
      }
      if (partner.closesAt && new Date(partner.closesAt).getTime() < Date.now()) {
        return res.status(400).json({ message: "Applications for this event have closed." });
      }
      const type = ["sponsor", "vendor", "talent"].includes(body.type) && allowed.includes(body.type) ? body.type : null;
      const businessName = String(body.businessName || "").trim();
      const contactPerson = String(body.contactPerson || "").trim();
      const phoneNumber = String(body.phoneNumber || "").trim();
      const email = String(body.email || "").trim();
      const description = String(body.description || "").trim();
      const offered: any[] = (Array.isArray(partner.packages) ? partner.packages : []).filter((pk: any) => pk.type === type);
      const chosen = offered.find((pk: any) => pk.name === String(body.packageName || "").trim());
      // No packages for this type means an open enquiry: they describe what
      // they offer and the organizer quotes.
      const packageName = offered.length === 0 ? "Open enquiry" : chosen ? String(chosen.name) : "";
      const priceKobo = chosen && typeof chosen.priceKobo === "number" ? chosen.priceKobo : 0;

      const problems: string[] = [];
      if (!type) problems.push("Choose how you want to work with this event");
      if (businessName.length < 2) problems.push("Add your business name");
      if (contactPerson.length < 2) problems.push("Add a contact person");
      if (phoneNumber.replace(/\D/g, "").length < 7) problems.push("Add a valid phone number");
      if (description.length < 3) problems.push("Tell the organizer what you sell or promote");
      if (!packageName) problems.push("Pick one of the organizer's options");
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) problems.push("That email address looks wrong");
      if (problems.length) return res.status(400).json({ message: problems[0] });

      const doc = await BusinessBookingModel.create({
        eventId: new mongoose.Types.ObjectId(String(event._id)),
        type,
        packageName,
        price: priceKobo,
        businessName,
        contactPerson,
        phoneNumber,
        email: email || undefined,
        description,
        status: "pending",
      });

      // Notify the organizer (fire-and-forget; the row is already saved).
      try {
        const { User } = await import("./models");
        const organizer = await User.findById((event as any).organizerId).lean();
        if (organizer?.email) {
          const { sendBusinessApplicationEmail } = await import("./emails");
          await sendBusinessApplicationEmail(
            { name: (organizer as any).name || (organizer as any).username || "Organizer", email: organizer.email },
            {
              eventTitle: (event as any).title,
              businessType: type as "sponsor" | "vendor" | "talent",
              packageName,
              packagePriceKobo: priceKobo,
              businessName,
              contactPerson,
              phoneNumber,
              email: email || undefined,
              description,
              branding: (event as any).branding || null,
            },
          );
        }
      } catch (notifyErr) {
        console.error("Business application notification failed:", notifyErr);
      }

      res.status(201).json({ id: String(doc._id), status: "pending" });
    } catch (err) {
      console.error("Business application error:", err);
      res.status(500).json({ message: "Could not send that application. Try again." });
    }
  });

  // Organizer view: all applications across their events, newest first.
  app.get("/api/business-applications", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    const organizerId = user.teamOwnerId || user._id.toString();
    try {
      const { EventModel, BusinessBookingModel } = await import("./models");
      const own = await EventModel.find({ organizerId }).select("_id title").lean();
      const ids = own.map((e: any) => String(e._id));
      if (!ids.length) return res.json([]);
      const apps = await BusinessBookingModel.find({ eventId: { $in: ids.map((i: string) => new mongoose.Types.ObjectId(i)) } })
        .sort({ createdAt: -1 })
        .limit(200)
        .lean();
      const titleOf = new Map(own.map((e: any) => [String(e._id), e.title]));
      res.json(apps.map((a: any) => ({
        id: String(a._id),
        eventId: String(a.eventId),
        eventTitle: titleOf.get(String(a.eventId)) || "Event",
        type: a.type,
        packageName: a.packageName,
        price: a.price,
        businessName: a.businessName,
        contactPerson: a.contactPerson,
        phoneNumber: a.phoneNumber,
        email: a.email,
        description: a.description,
        status: a.status,
        createdAt: a.createdAt,
      })));
    } catch (err) {
      console.error("List business applications failed:", err);
      res.status(500).json({ message: "Could not load applications" });
    }
  });

  app.patch("/api/business-applications/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    const organizerId = user.teamOwnerId || user._id.toString();
    const status = req.body?.status;
    if (!"pending|paid|cancelled".split("|").includes(status)) {
      return res.status(400).json({ message: "Unknown status" });
    }
    try {
      const { EventModel, BusinessBookingModel } = await import("./models");
      const app2 = await BusinessBookingModel.findById(req.params.id).lean();
      if (!app2) return res.status(404).json({ message: "Application not found" });
      const ev = await EventModel.findOne({ _id: app2.eventId, organizerId }).select("_id").lean();
      if (!ev) return res.status(403).json({ message: "This application is not on your event" });
      await BusinessBookingModel.findByIdAndUpdate(app2._id, { $set: { status } });
      res.json({ ok: true, status });
    } catch (err) {
      console.error("Update business application failed:", err);
      res.status(500).json({ message: "Could not update that application" });
    }
  });

  // Slug lookup. Registered before /api/events/:id so "by-slug" is not
  // swallowed as an id. 301s raw ids to the pretty link when a slug exists.
  app.get("/api/events/by-slug/:slug", async (req, res) => {
    try {
      const { EventModel } = await import("./models");
      const key = String(req.params.slug).toLowerCase();
      const doc = await EventModel.findOne({ slug: key }).lean()
        || await EventModel.findOne({ slugAliases: key }).lean();
      if (!doc) return res.status(404).json({ message: "That event no longer exists, or the link is wrong." });
      // Drafts are workshop-only: invisible to everyone but the owner until
      // they are published, same answer a missing event would give.
      if ((doc as any).status === "draft") {
        const viewer = req.user as any;
        const isOwner = viewer && ((doc as any).organizerId === viewer._id?.toString() || viewer.role === "admin");
        if (!isOwner) return res.status(404).json({ message: "That event no longer exists, or the link is wrong." });
      }
      // Same invite-only gate as the id route: code, invite token, or the
      // organizer themself. Everything else gets the requiresCode marker.
      if ((doc as any).visibility === "invite_only") {
        const supplied = String(req.query.code || "").trim().toUpperCase();
        const stored = String((doc as any).accessCode || "").trim().toUpperCase();
        const inviteToken = String(req.query.invite || "").trim();
        let inviteOk = false;
        if (inviteToken) {
          const { EventInviteModel } = await import("./models");
          const inv: any = await EventInviteModel.findOne({ eventId: String(doc._id), token: inviteToken }).lean();
          inviteOk = !!inv;
          if (inv && inv.status === "pending") {
            await EventInviteModel.updateOne({ _id: inv._id }, { $set: { status: "viewed", viewedAt: new Date() } }).catch(() => {});
          }
        }
        const user = req.user as any;
        const organizer = user && (String(doc.organizerId) === user._id?.toString() || user.role === "admin");
        if (!inviteOk && !organizer && (!supplied || supplied !== stored)) {
          return res.status(403).json({ requiresCode: true, title: doc.title });
        }
      }
      // Attach the organizer's real hub slug, as the id route does. Without
      // it the page guessed one from the event's brand name, so an event
      // branded "AfterDark x Tranquil" linked to a second, look-alike hub.
      const [payload] = await withOrganizerSlug([mapEventLean(doc) as any]);
      res.json(payload);
    } catch (err) {
      console.error("Slug lookup error:", err);
      res.status(500).json({ message: "We could not load that event just now. Try again in a moment." });
    }
  });

  // ── Guest invites for private events ──
  // Bulk send: one row per guest, one token per guest, one email each.
  app.post("/api/events/:id/invites", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    if (!ctx.canEdit) return res.status(403).json({ message: "Only main organizers and managers can send invites" });
    try {
      const guests = z.array(z.object({
        name: z.string().min(1).max(80),
        email: z.string().email().optional(),
        phone: z.string().max(24).optional(),
      })).min(1).max(200).parse(req.body.guests);
      const { EventInviteModel } = await import("./models");
      const { sendEventInvite } = await import("./emails");
      const base = process.env.PUBLIC_APP_URL || `${req.protocol}://${req.get("host")}`;
      const created: any[] = [];
      const errors: string[] = [];
      for (const g of guests) {
        try {
          const token = crypto.randomBytes(16).toString("base64url");
          const doc = await EventInviteModel.create({
            eventId: ctx.event.id,
            name: g.name,
            email: g.email?.toLowerCase() || null,
            phone: g.phone || null,
            token,
          });
          created.push(doc);
          if (g.email && process.env.RESEND_API_KEY) {
            await sendEventInvite(
              { name: g.name, email: g.email },
              {
                eventTitle: ctx.event.title,
                eventDate: new Date(ctx.event.date),
                eventLocation: ctx.event.location,
                inviteUrl: `${base}/e/${(ctx.event as any).slug || ctx.event.id}?invite=${token}`,
                organizerName: (ctx.event as any).organizerName || "The organizer",
                branding: (ctx.event as any).branding || null,
              },
            ).catch(() => {});
            await EventInviteModel.updateOne({ _id: doc._id }, { $set: { sentAt: new Date() } });
          }
        } catch (e: any) {
          errors.push(`${g.name}: ${e?.message || "failed"}`);
        }
      }
      return res.status(201).json({ sent: created.length, failed: errors.length, errors: errors.slice(0, 10) });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("Invite send error:", err);
      return res.status(500).json({ message: "Could not send those invites" });
    }
  });

  app.get("/api/events/:id/invites", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    const { EventInviteModel } = await import("./models");
    const docs = await EventInviteModel.find({ eventId: ctx.event.id }).sort({ createdAt: -1 }).limit(500).lean();
    res.json(docs.map((d: any) => ({
      id: String(d._id), name: d.name, email: d.email, phone: d.phone,
      status: d.status, sentAt: d.sentAt, viewedAt: d.viewedAt, createdAt: d.createdAt,
    })));
  });

  // Access-code check for invite-only events. Used by the gate screen so a
  // wrong code never fetches event details. Returns the slug to navigate to
  // on success; the real fetch then carries ?code=.
  app.get("/api/events/:id/access", async (req, res) => {
    try {
      // Route param is an id on /events/:id and a slug on /e/:slug; the gate
      // screen posts from either, so resolve both shapes.
      const param = String(req.params.id);
      let event: any = /^[0-9a-fA-F]{24}$/.test(param)
        ? await storage.getEvent(param)
        : null;
      if (!event) {
        const { EventModel } = await import("./models");
        const doc = await EventModel.findOne({ slug: param.toLowerCase() }).lean()
          || await EventModel.findOne({ slugAliases: param.toLowerCase() }).lean();
        if (doc) event = mapEventLean(doc);
      }
      if (!event) return res.status(404).json({ message: "That event no longer exists, or the link is wrong." });
      if ((event as any).visibility !== "invite_only") return res.json({ ok: true });
      const supplied = String(req.query.code || "").trim().toUpperCase();
      const stored = String((event as any).accessCode || "").trim().toUpperCase();
      if (supplied && supplied === stored) {
        return res.json({ ok: true, slug: (event as any).slug || event.id });
      }
      return res.status(403).json({ ok: false, requiresCode: true });
    } catch (err) {
      console.error("Access check error:", err);
      res.status(500).json({ message: "Could not check that code" });
    }
  });

  app.get(api.events.get.path, async (req, res) => {
    try {
      const event = await storage.getEvent(req.params.id);
      if (!event) {
        return res.status(404).json({ message: "That event no longer exists, or the link is wrong." });
      }
      // Pretty-link promotion: only a real address-bar navigation (or a
      // tool like curl with no Sec-Fetch-Mode at all) 301s to /e/:slug so
      // the shareable form is canonical. Every fetch-based client marks
      // itself with Sec-Fetch-Mode (browsers: cors; Node's undici: cors;
      // navigations: navigate) and must keep receiving JSON.
      const fetchMode = req.headers["sec-fetch-mode"] as string | undefined;
      const isNavigation = fetchMode === "navigate" || fetchMode === undefined;
      if (isNavigation && (event as any).slug) {
        return res.redirect(301, `/e/${(event as any).slug}`);
      }
      // Drafts are workshop-only: invisible to everyone but the owner (and
      // admins), same answer a missing event would give.
      if ((event as any).status === "draft") {
        const viewer = req.user as any;
        const isOwner = viewer && (event.organizerId === viewer._id?.toString() || viewer.role === "admin");
        if (!isOwner) return res.status(404).json({ message: "That event no longer exists, or the link is wrong." });
      }
      // Invite-only gate: the page stays invisible until the right access
      // code arrives (?code= on this request, a prior /access check, or an
      // invite token the client holds). Unlisted and public serve normally.
      const vis = (event as any).visibility || "public";
      if (vis === "invite_only") {
        const supplied = String(req.query.code || "").trim().toUpperCase();
        const stored = String((event as any).accessCode || "").trim().toUpperCase();
        const inviteToken = String(req.query.invite || "").trim();
        let inviteOk = false;
        if (inviteToken) {
          const { EventInviteModel } = await import("./models");
          const inv: any = await EventInviteModel.findOne({ eventId: event.id, token: inviteToken }).lean();
          inviteOk = !!inv;
          if (inv && inv.status === "pending") {
            await EventInviteModel.updateOne({ _id: inv._id }, { $set: { status: "viewed", viewedAt: new Date() } }).catch(() => {});
          }
        }
        const user = req.user as any;
        const organizer = user && (event.organizerId === user._id?.toString() || user.role === "admin");
        if (!inviteOk && !organizer && (!supplied || supplied !== stored)) {
          return res.status(403).json({ requiresCode: true, title: event.title });
        }
      }
      // The real hub slug, so "organized by" links resolve instead of being
      // guessed from the display name (see withOrganizerSlug).
      const [withSlug] = await withOrganizerSlug([event as any]);
      res.json(withSlug ?? event);
    } catch (err) {
      console.error("Event error:", err);
      res.status(500).json({ message: "We could not load that event just now. Try again in a moment." });
    }
  });

  app.post(api.events.create.path, async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role === 'user') {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }
    try {
      // Drafts may omit description, date, location, and image. The publish
      // path validates completeness separately, so nothing incomplete goes
      // public.
      const draftFirst = insertDraftEventSchema.safeParse(req.body);
      const input = (draftFirst.success && draftFirst.data.status === "draft")
        ? draftFirst.data
        : api.events.create.input.parse(req.body);
      // Publishing is the same completeness gate on create as it is on update.
      // Without it, hitting Save on a half-filled form put a listing with no
      // description and no image straight into the public directory.
      if (input.status === "published") {
        const missing = missingEventPublishFields(input as Partial<InsertEvent>);
        if (missing.length > 0) {
          return res.status(400).json({
            message: `Complete these before publishing: ${missing.join(", ")}`,
            field: missing[0],
            missing,
          });
        }
        // Same-day events are fine; a start time that already passed is not
        // (an hour of slack, matching the duplicate route).
        if (input.date && new Date(input.date as any).getTime() < Date.now() - 60 * 60 * 1000) {
          return res.status(400).json({ message: "That start time has passed. Pick a later time.", field: "date" });
        }
      }
      // Slug: organizer-provided wins; otherwise derived from the title.
      // Collisions get a numeric suffix; the unique index is the backstop.
      let slug = input.slug?.toLowerCase() || slugify(input.title);
      if (slug) {
        const { EventModel } = await import("./models");
        const base = slug;
        for (let n = 2; n < 50; n++) {
          const clash = await EventModel.findOne({ slug }).lean();
          if (!clash) break;
          slug = `${base}-${n}`;
        }
      }
      const event = await storage.createEvent({
        ...input,
        ...(priceAndCapacityFromTiers(input.ticketTypes) || {}),
        slug,
        organizerId: (req.user as any)._id.toString(),
        // Drafts legitimately omit date; the publish gate owns completeness.
        date: input.date as Date | undefined,
      } as Parameters<typeof storage.createEvent>[0]);
      res.status(201).json(event);
      // An event saved straight to published is a drop too: followers heard
      // about every draft that went live later, never about this path.
      if ((event as any).status === "published") {
        void notifyFollowersOfDrop(event).catch((err) =>
          console.error("Follower drop blast failed:", err),
        );
      }
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      if (respondMongooseValidation(err, res)) return;
      throw err;
    }
  });

  // Duplicate: re-launch an event on new dates (one, or a weekly/monthly run
  // of up to 12). Copies the listing, tiers and settings; never sales, scans,
  // featured placement or the slug. Copies land as drafts unless the organizer
  // asks to publish and the source passes the publish gate.
  app.post("/api/events/:id/duplicate", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role === 'user') {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }
    const { EventModel } = await import("./models");
    const source: any = await EventModel.findById(req.params.id).lean().catch(() => null);
    if (!source) return res.status(404).json({ message: "We could not find that." });
    const me = req.user as any;
    if (me.role !== 'admin' && source.organizerId !== me._id.toString()) {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }

    const raw: unknown[] = Array.isArray(req.body?.dates) ? req.body.dates : [];
    const dates = raw.map((d) => new Date(String(d))).filter((d) => !isNaN(d.getTime()));
    if (dates.length === 0) return res.status(400).json({ message: "Pick at least one new date.", field: "dates" });
    if (dates.length > 12) return res.status(400).json({ message: "Up to 12 dates at a time.", field: "dates" });
    if (dates.some((d) => d.getTime() < Date.now() - 60 * 60 * 1000)) {
      return res.status(400).json({ message: "New dates need to be in the future.", field: "dates" });
    }
    dates.sort((a, b) => a.getTime() - b.getTime());

    let tiers: any[] = [];
    try { tiers = JSON.parse(String(source.ticketTypes || "[]")); } catch { tiers = []; }
    // Tier sale windows move with the event, or a copy would inherit a
    // close date that has already passed. Sold counts start from zero.
    const srcTime = source.date ? new Date(source.date).getTime() : null;
    const tiersFor = (date: Date) => {
      const delta = srcTime == null ? 0 : date.getTime() - srcTime;
      const shift = (v: any) => (v && srcTime != null ? new Date(new Date(v).getTime() + delta).toISOString() : v ?? null);
      return JSON.stringify(Array.isArray(tiers)
        ? tiers.map((t) => ({ ...t, sold: 0, saleOpen: shift(t.saleOpen), saleClose: shift(t.saleClose) }))
        : []);
    };

    const publish = req.body?.publish === true;
    if (publish) {
      const missing = missingEventPublishFields({ ...source, date: dates[0] } as Partial<InsertEvent>);
      if (missing.length > 0) {
        return res.status(400).json({ message: `Complete these on the original before publishing copies: ${missing.join(", ")}`, missing });
      }
    }

    const {
      _id, __v, slug: _s, slugAliases: _a, archivedAt: _ar, isFeatured: _f, isDemo: _d,
      createdAt: _c, updatedAt: _u, date: _dt, ...rest
    } = source;

    const created: any[] = [];
    for (const date of dates) {
      const base = slugify(`${source.title} ${format(date, "d MMM yyyy")}`);
      let slug = base;
      for (let n = 2; n < 50; n++) {
        if (!(await EventModel.findOne({ slug }).lean())) break;
        slug = `${base}-${n}`;
      }
      const freshTiers = tiersFor(date);
      const event = await storage.createEvent({
        ...rest,
        ticketTypes: freshTiers,
        ...(priceAndCapacityFromTiers(freshTiers) || {}),
        date,
        slug,
        status: publish ? "published" : "draft",
        isFeatured: false,
        organizerId: source.organizerId,
      } as Parameters<typeof storage.createEvent>[0]);
      created.push(event);
    }

    // One drop email for the run, about the soonest date, not one per copy.
    if (publish && created[0]) {
      void notifyFollowersOfDrop(created[0]).catch((err) => console.error("Follower drop blast failed:", err));
    }
    res.status(201).json({ events: created });
  });

  app.patch(api.events.update.path, async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role === 'user') {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }
    const event = await storage.getEvent(req.params.id);
    if (!event) return res.status(404).json({ message: "We could not find that." });
    
    if ((req.user as any).role !== 'admin' && event.organizerId !== (req.user as any)._id.toString()) {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }      const wasPublished = event.status === "published";
    try {
      const input = api.events.update.input.parse(req.body);
      // Publishing is the completeness gate: a draft with missing fields
      // cannot leave the workshop. Direct saves that keep the current status
      // (including "unpublished") skip this check.
      if (input.status === "published" && !wasPublished) {
        const merged = { ...event, ...input } as Partial<InsertEvent>;
        const missing = missingEventPublishFields(merged);
        if (missing.length > 0) {
          return res.status(400).json({
            message: `Complete these before publishing: ${missing.join(", ")}`,
            field: missing[0],
            missing,
          });
        }
      }
      // Sold-ticket guard: people have already paid, so capacity and price
      // changes cannot go below what has been sold. Everything else is free
      // to edit, including dates and locations on live events.
      if (input.capacity !== undefined || input.ticketTypes !== undefined) {
        const { BookingModel } = await import("./models");
        const soldRows = await BookingModel.find({ eventId: event.id, status: "paid" }).lean();
        const totalSold = soldRows.reduce((a: number, b: any) => a + Number(b.quantity || 0), 0);
        if (input.capacity !== undefined && Number(input.capacity) < totalSold) {
          return res.status(400).json({
            message: `${totalSold} tickets have already been sold. Capacity cannot go below that.`,
            field: "capacity",
          });
        }
        if (input.ticketTypes !== undefined) {
          let newTiers: any[] = [];
          try { newTiers = JSON.parse(String(input.ticketTypes)); } catch {}
          // Per-tier sold counts, matched by tier name.
          const soldByTier = new Map<string, number>();
          for (const b of soldRows as any[]) {
            const key = String(b.ticketType || "");
            soldByTier.set(key, (soldByTier.get(key) || 0) + Number(b.quantity || 0));
          }
          const keptNames = new Set(newTiers.map((t) => String(t.name || "").trim()));
          for (const tierName of Array.from(soldByTier.keys())) {
            const sold = soldByTier.get(tierName) || 0;
            if (sold <= 0) continue;
            if (!keptNames.has(tierName)) {
              return res.status(400).json({
                message: `The "${tierName}" tier has ${sold} ticket${sold === 1 ? "" : "s"} sold and cannot be removed. You can rename or hide it instead.`,
                field: "ticketTypes",
              });
            }
            const tier = newTiers.find((t) => String(t.name || "").trim() === tierName);
            if (tier && Number(tier.capacity) < sold) {
              return res.status(400).json({
                message: `"${tierName}" has ${sold} ticket${sold === 1 ? "" : "s"} sold. Its capacity cannot go below that.`,
                field: "ticketTypes",
              });
            }
          }
        }
      }
      const derived = input.ticketTypes !== undefined ? priceAndCapacityFromTiers(input.ticketTypes) : null;
      const updated = await storage.updateEvent(event.id, derived ? { ...input, ...derived } : input);
      // Ticket-drop blast: the first transition into published emails every
      // follower. Fire-and-forget so a Resend hiccup never blocks the save;
      // per-event dedupe keeps a retry from double-sending.
      if (!wasPublished && updated.status === "published") {
        void notifyFollowersOfDrop(updated).catch((err) =>
          console.error("Follower drop blast failed:", err),
        );
      }
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      if (respondMongooseValidation(err, res)) return;
      throw err;
    }
  });

  // ── Publish readiness: what a draft event is still missing ──
  // Lets the dashboard badge incomplete drafts and disable publish without
  // duplicating the completeness rules on the client.
  app.get("/api/events/:id/publish-readiness", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role === "user") {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }
    const event = await storage.getEvent(req.params.id);
    if (!event) return res.status(404).json({ message: "We could not find that." });
    if ((req.user as any).role !== "admin" && event.organizerId !== (req.user as any)._id.toString()) {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }
    const missing = missingEventPublishFields(event as any);
    res.json({ ready: missing.length === 0, missing });
  });

  // ── Selling preferences + branding ──
  // Narrow PATCH endpoints so the organizer toggles never ride through the
  // full event form: one concern, one owner.
  app.patch("/api/events/:id/settings", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    if (!ctx.canEdit) return res.status(403).json({ message: "Only main organizers and managers can change selling settings" });
    try {
      // Partial merge: a PATCH of one key must not reset the others to
      // defaults. checkoutFields accepts either the full object or flat
      // single keys ({"checkoutFields": {...}} or {"dietaryNote": true}),
      // merging over whatever is currently stored.
      const body = (req.body || {}) as Record<string, unknown>;
      const rawFields = (
        body.checkoutFields && typeof body.checkoutFields === "object"
          ? body.checkoutFields
          : { phone: body.phone, tableNote: body.tableNote, dietaryNote: body.dietaryNote }
      ) as Record<string, unknown> | Record<string, unknown>;
      const hasFieldPatch = Object.values(rawFields).some((v) => typeof v === "boolean");
      const { checkoutFields: _drop, phone: _p, tableNote: _t, dietaryNote: _d, ...rest } = body;
      // Theme rides the settings PATCH too; validate against the preset keys.
      const rawTheme = rest.theme;
      delete (rest as any).theme;
      const input = eventSettingsSchema.partial().omit({ checkoutFields: true }).parse(rest);
      if (typeof rawTheme === "string") {
        const { eventThemeKeys } = await import("@shared/schema");
        if (!(eventThemeKeys as readonly string[]).includes(rawTheme)) {
          return res.status(400).json({ message: "Unknown theme" });
        }
        (input as any).theme = rawTheme;
      }
      const update: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(input)) {
        if (v !== undefined) update[k] = v;
      }
      if (hasFieldPatch) {
        const current = (ctx.event as any).checkoutFields || { phone: false, tableNote: true, dietaryNote: false };
        const merged: Record<string, boolean> = {};
        for (const key of ["phone", "tableNote", "dietaryNote"] as const) {
          merged[key] = typeof rawFields[key] === "boolean" ? rawFields[key] : Boolean(current[key]);
        }
        update.checkoutFields = merged;
      }
      if (Object.keys(update).length === 0) return res.status(400).json({ message: "Nothing to update" });
      const updated = await storage.updateEvent(String(ctx.event.id), update as any);
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("Settings update error:", err);
      res.status(500).json({ message: "Could not save the selling settings" });
    }
  });

  app.patch("/api/events/:id/branding", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    if (!ctx.canEdit) return res.status(403).json({ message: "Only main organizers and managers can change branding" });
    try {
      const input = brandingSchema.parse(req.body);
      const cleaned = {
        displayName: input.displayName || undefined,
        logoUrl: input.logoUrl || undefined,
        accentHex: input.accentHex || undefined,
      };
      // An entirely empty branding object clears the override.
      const branding = cleaned.displayName || cleaned.logoUrl || cleaned.accentHex ? cleaned : null;
      const updated = await storage.updateEvent(String(ctx.event.id), { branding } as any);
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("Branding update error:", err);
      res.status(500).json({ message: "Could not save the branding" });
    }
  });

  // ── Booking link: the organizer's share address ──
  // Slug changes suffix on collision instead of failing, so an organizer is
  // never blocked by a name they cannot have. Empty slug returns to the
  // auto slug from the title.
  app.patch("/api/events/:id/link", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    if (!ctx.canEdit) return res.status(403).json({ message: "Only main organizers and managers can change the booking link" });
    try {
      const raw = typeof req.body?.slug === "string" ? req.body.slug.toLowerCase().trim() : "";
      if (raw && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(raw)) {
        return res.status(400).json({ message: "Lowercase letters, numbers, and dashes only" });
      }
      const next = raw || slugify(String(ctx.event.title || "event"));
      const { EventModel } = await import("./models");
      let final = next;
      for (let n = 2; n < 50; n++) {
        const clash = await EventModel.findOne({ slug: final, _id: { $ne: ctx.event._id } }).lean();
        if (!clash) break;
        final = `${next}-${n}`;
      }
      // Retire the old address as an alias so previously shared links, QR
      // codes, and flyers keep resolving forever. Aliases never shadow a
      // live owner: the by-slug lookup checks canonical slugs first, so a
      // released name claimed by a later event still resolves to that one.
      const oldSlug = (ctx.event as any).slug;
      const aliases = new Set<string>(((ctx.event as any).slugAliases || []).map((s: string) => String(s).toLowerCase()));
      if (oldSlug && oldSlug !== final) {
        aliases.add(oldSlug);
        aliases.delete(final);
        await EventModel.updateOne({ _id: ctx.event._id }, { $set: { slugAliases: Array.from(aliases) } });
      }
      const updated = await storage.updateEvent(String(ctx.event.id), { slug: final } as any);
      res.json(updated);
    } catch (err) {
      console.error("Link update error:", err);
      res.status(500).json({ message: "Could not save the booking link" });
    }
  });

  // ── Organizer public profile and hub: /o/:slug ──
  app.get("/api/organizers/:slug", async (req, res) => {
    try {
      const organizer = await resolveOrganizerBySlug(req.params.slug);

      if (!organizer) {
        return res.status(404).json({
          message: "We could not find that organizer. Open their page from one of their events.",
        });
      }

      const orgId = (organizer as any)._id.toString();

      // Published, public events owned by this organizer. The name match only
      // adopts legacy events that never had an owner: matching every event
      // that shares a display name pulled other accounts' events (and
      // archived ones) onto this hub.
      const { EventModel } = await import("./models");
      const events = await EventModel.find({
        $or: [
          { organizerId: orgId },
          {
            organizerName: (organizer as any).displayName || (organizer as any).username,
            $or: [{ organizerId: null }, { organizerId: "" }, { organizerId: { $exists: false } }],
          },
        ],
        status: "published",
        archivedAt: null,
        visibility: { $ne: "invite_only" },
        // Same demo rule as the public directory.
        ...(process.env.DEMO_MODE === "true" ? {} : { isDemo: { $ne: true } }),
      }).lean();

      const now = Date.now();
      const upcomingEvents: any[] = [];
      const pastEvents: any[] = [];
      const allPhotos = new Set<string>();
      const allVideos = new Set<string>();

      for (const ev of events) {
        const evDate = new Date(ev.date).getTime();
        try {
          const gallery = JSON.parse(ev.gallery || "[]");
          if (Array.isArray(gallery)) {
            gallery.forEach((url: string) => { if (url) allPhotos.add(url); });
          }
        } catch {}

        try {
          const videos = JSON.parse(ev.pastEventVideos || "[]");
          if (Array.isArray(videos)) {
            videos.forEach((url: string) => { if (url) allVideos.add(url); });
          }
        } catch {}

        if (evDate >= now - 24 * 60 * 60 * 1000) {
          upcomingEvents.push(ev);
        } else {
          pastEvents.push(ev);
        }
      }

      upcomingEvents.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
      pastEvents.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

      let isFollowing = false;
      let isOwner = false;
      if (req.isAuthenticated()) {
        const { OrganizerFollowerModel } = await import("./models");
        const user = req.user as any;
        const follow = await OrganizerFollowerModel.findOne({
          organizerId: orgId,
          $or: [{ userId: user._id.toString() }, { email: user.email }],
        }).lean();
        if (follow) isFollowing = true;
        // The profile owner gets the studio tools on their own hub; other
        // viewers get share-only surfaces.
        isOwner = user._id?.toString() === orgId || user.role === "admin";
      }

      res.json({
        organizer: {
          id: orgId,
          username: (organizer as any).username,
          displayName: (organizer as any).displayName || (organizer as any).username,
          slug: (organizer as any).organizerSlug || (organizer as any).username,
          bio: (organizer as any).bio || null,
          logoUrl: (organizer as any).logoUrl || null,
          coverUrl: (organizer as any).coverUrl || null,
          socials: (organizer as any).socials || null,
          theme: (organizer as any).theme || null,
          accentHex: (organizer as any).accentHex || null,
          customDomain: (organizer as any).customDomain || null,
          customDomainStatus: (organizer as any).customDomainStatus || null,
          announcement: (organizer as any).announcement || null,
          followersCount: (organizer as any).followersCount || 0,
          videoLoopUrl: (organizer as any).videoLoopUrl || null,
          spotifyPlaylistUrl: (organizer as any).spotifyPlaylistUrl || null,
          tourCities: (organizer as any).tourCities || [],
          isVerified: Boolean((organizer as any).isVerified),
          verificationStatus: (organizer as any).verificationStatus || "unverified",
          isFollowing,
          isOwner,
        },
        upcomingEvents: upcomingEvents.map((e) => ({
          ...e,
          id: String(e._id),
        })),
        pastEvents: pastEvents.map((e) => ({
          ...e,
          id: String(e._id),
        })),
        archiveMedia: {
          photos: Array.from(allPhotos),
          videos: Array.from(allVideos),
        },
        stats: {
          totalShows: events.length,
          upcomingShows: upcomingEvents.length,
          pastShows: pastEvents.length,
        },
      });
    } catch (err: any) {
      console.error("Organizer lookup error:", err);
      res.status(500).json({ message: "Could not load organizer profile" });
    }
  });

  // Follow organizer for drop alerts
  app.post("/api/organizers/:slug/follow", async (req, res) => {
    try {
      const { OrganizerFollowerModel } = await import("./models");
      const found = await resolveOrganizerBySlug(req.params.slug);
      if (!found) {
        return res.status(404).json({ message: "We could not find that organizer's page. Try the link on one of their events." });
      }
      // A fresh doc: the follower counter below needs a live model instance.
      const organizer = await User.findById(found._id);
      if (!organizer) return res.status(404).json({ message: "We could not find that organizer's page. Try the link on one of their events." });

      const orgId = organizer._id.toString();
      let email = "";
      let userId = null;

      if (req.isAuthenticated()) {
        const user = req.user as any;
        email = user.email;
        userId = user._id.toString();
      } else {
        email = (req.body.email || "").trim().toLowerCase();
        if (!email || !email.includes("@")) {
          return res.status(400).json({ message: "A valid email address is required" });
        }
      }

      const existing = await OrganizerFollowerModel.findOne({ organizerId: orgId, email });
      if (!existing) {
        await OrganizerFollowerModel.create({ organizerId: orgId, email, userId });
        await User.findByIdAndUpdate(orgId, { $inc: { followersCount: 1 } });
      }

      const updatedOrg = await User.findById(orgId).lean();
      res.json({
        success: true,
        isFollowing: true,
        followersCount: (updatedOrg as any)?.followersCount || 1,
        message: "Following organizer. You will be notified of new ticket drops.",
      });
    } catch (err: any) {
      console.error("Follow error:", err);
      res.status(500).json({ message: "Could not follow organizer" });
    }
  });

  // Unfollow organizer
  app.delete("/api/organizers/:slug/follow", async (req, res) => {
    try {
      const { OrganizerFollowerModel } = await import("./models");
      const found = await resolveOrganizerBySlug(req.params.slug);
      if (!found) {
        return res.status(404).json({ message: "We could not find that organizer's page. Try the link on one of their events." });
      }
      const organizer = await User.findById(found._id);
      if (!organizer) return res.status(404).json({ message: "We could not find that organizer's page. Try the link on one of their events." });

      const orgId = organizer._id.toString();
      let email = "";
      if (req.isAuthenticated()) {
        email = (req.user as any).email;
      } else {
        email = (req.body.email || "").trim().toLowerCase();
      }

      if (email) {
        const deleted = await OrganizerFollowerModel.findOneAndDelete({ organizerId: orgId, email });
        if (deleted) {
          await User.findByIdAndUpdate(orgId, { $inc: { followersCount: -1 } });
        }
      }

      const updatedOrg = await User.findById(orgId).lean();
      res.json({
        success: true,
        isFollowing: false,
        followersCount: Math.max(0, (updatedOrg as any)?.followersCount || 0),
      });
    } catch (err: any) {
      console.error("Unfollow error:", err);
      res.status(500).json({ message: "Could not unfollow organizer" });
    }
  });

  // Organizer audience: view followers list
  app.get("/api/organizers/me/followers", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    const orgId = user.teamOwnerId || user._id.toString();
    const { OrganizerFollowerModel } = await import("./models");

    const followers = await OrganizerFollowerModel.find({ organizerId: orgId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    const org = await User.findById(orgId).lean();

    res.json({
      totalCount: (org as any)?.followersCount || followers.length,
      followers: followers.map((f: any) => ({
        id: String(f._id),
        email: f.email,
        createdAt: f.createdAt,
      })),
    });
  });

  // ── Organizer profile management ──
  app.get("/api/organizers/me/profile", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    const orgId = user.teamOwnerId || user._id.toString();
    const organizer = await User.findById(orgId).lean();
    if (!organizer) return res.status(404).json({ message: "That organizer account no longer exists." });

    res.json({
      id: String((organizer as any)._id),
      username: (organizer as any).username,
      displayName: (organizer as any).displayName || (organizer as any).username,
      slug: (organizer as any).organizerSlug || (organizer as any).username,
      bio: (organizer as any).bio || "",
      logoUrl: (organizer as any).logoUrl || "",
      coverUrl: (organizer as any).coverUrl || "",
      socials: (organizer as any).socials || { instagram: "", twitter: "", whatsapp: "", website: "" },
      theme: (organizer as any).theme || null,
      accentHex: (organizer as any).accentHex || null,
      customDomain: (organizer as any).customDomain || "",
      customDomainStatus: (organizer as any).customDomainStatus || null,
      announcement: (organizer as any).announcement || { message: "", linkUrl: "", active: false },
      videoLoopUrl: (organizer as any).videoLoopUrl || null,
      spotifyPlaylistUrl: (organizer as any).spotifyPlaylistUrl || null,
      tourCities: (organizer as any).tourCities || [],
      followersCount: (organizer as any).followersCount || 0,
      isVerified: Boolean((organizer as any).isVerified),
      verificationStatus: (organizer as any).verificationStatus || "unverified",
      bankDetails: (organizer as any).bankDetails || null,
      dnsTarget: process.env.DOMAIN_CNAME_TARGET || "cname.blackhevents.com",
    });
  });

  app.patch("/api/organizers/me/profile", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    if (user.staffRole && user.staffRole !== "manager") {
      return res.status(403).json({ message: "Only main organizers and managers can update brand profile" });
    }
    const orgId = user.teamOwnerId || user._id.toString();

    try {
      const {
        slug,
        displayName,
        bio,
        logoUrl,
        coverUrl,
        socials,
        theme,
        accentHex,
        customDomain,
        announcement,
        videoLoopUrl,
        spotifyPlaylistUrl,
        tourCities,
      } = req.body;

      const currentOrganizer = await User.findById(orgId).lean();
      if (!currentOrganizer) return res.status(404).json({ message: "That organizer account no longer exists." });

      let cleanSlug = typeof slug === "string" ? slug.toLowerCase().trim() : undefined;
      if (cleanSlug) {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleanSlug)) {
          return res.status(400).json({ message: "Lowercase letters, numbers, and hyphens only" });
        }
        const existing = await User.findOne({
          organizerSlug: cleanSlug,
          _id: { $ne: orgId },
        }).lean();
        if (existing) {
          return res.status(409).json({ message: "This custom link is already claimed" });
        }
      }

      let cleanDomain = typeof customDomain === "string" ? customDomain.toLowerCase().trim() : undefined;
      if (cleanDomain) {
        cleanDomain = cleanDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "");
        const domainMatch = await User.findOne({
          customDomain: cleanDomain,
          _id: { $ne: orgId },
        }).lean();
        if (domainMatch) {
          return res.status(409).json({ message: "This domain is already mapped to another organizer" });
        }
      }

      const updateData: any = {};
      if (cleanSlug !== undefined) updateData.organizerSlug = cleanSlug;
      if (displayName !== undefined) updateData.displayName = displayName;
      if (bio !== undefined) updateData.bio = bio;
      if (logoUrl !== undefined) updateData.logoUrl = logoUrl;
      if (coverUrl !== undefined) updateData.coverUrl = coverUrl;
      if (socials !== undefined) updateData.socials = socials;
      if (theme !== undefined) updateData.theme = theme;
      if (accentHex !== undefined) updateData.accentHex = accentHex;
      // No domain = REMOVE the field, never store null: the unique index is
      // sparse, which skips missing fields but still counts nulls, so a second
      // organizer saving "no domain" as null hit E11000 on customDomain_1.
      const unsetData: Record<string, ""> = {};
      if (cleanDomain !== undefined) {
        if (cleanDomain) updateData.customDomain = cleanDomain;
        else unsetData.customDomain = "";
        // A domain only becomes "active" through the DNS verify endpoint;
        // saving it alone proves nothing. Re-saving an unchanged domain keeps
        // its existing status so verify results survive profile edits.
        updateData.customDomainStatus = !cleanDomain
          ? null
          : currentOrganizer.customDomain === cleanDomain
            ? currentOrganizer.customDomainStatus || "pending"
            : "pending";
      }
      if (announcement !== undefined) {
        updateData.announcement = announcement;
      }
      if (videoLoopUrl !== undefined) updateData.videoLoopUrl = videoLoopUrl;
      if (spotifyPlaylistUrl !== undefined) updateData.spotifyPlaylistUrl = spotifyPlaylistUrl;
      if (tourCities !== undefined) updateData.tourCities = Array.isArray(tourCities) ? tourCities : [];

      const updated = await User.findByIdAndUpdate(
        orgId,
        Object.keys(unsetData).length ? { $set: updateData, $unset: unsetData } : { $set: updateData },
        { new: true }
      ).lean();

      res.json({
        id: String((updated as any)._id),
        username: (updated as any).username,
        displayName: (updated as any).displayName,
        slug: (updated as any).organizerSlug,
        bio: (updated as any).bio,
        logoUrl: (updated as any).logoUrl,
        coverUrl: (updated as any).coverUrl,
        socials: (updated as any).socials,
        theme: (updated as any).theme,
        accentHex: (updated as any).accentHex,
        customDomain: (updated as any).customDomain,
        customDomainStatus: (updated as any).customDomainStatus,
        announcement: (updated as any).announcement,
        videoLoopUrl: (updated as any).videoLoopUrl || null,
        spotifyPlaylistUrl: (updated as any).spotifyPlaylistUrl || null,
        tourCities: (updated as any).tourCities || [],
        followersCount: (updated as any).followersCount || 0,
        dnsTarget: process.env.DOMAIN_CNAME_TARGET || "cname.blackhevents.com",
      });
    } catch (err: any) {
      console.error("Update organizer profile error:", err);
      res.status(500).json({ message: "Could not save organizer profile" });
    }
  });

  // ── Custom-domain DNS verification ──
  // Resolves the domain's CNAME chain and only flips customDomainStatus to
  // "active" when it actually points at our cname target. No fake timeouts.
  app.post("/api/organizers/me/domain/verify", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    if (user.staffRole && user.staffRole !== "manager") {
      return res.status(403).json({ message: "Only main organizers and managers can manage domains" });
    }
    const orgId = user.teamOwnerId || user._id.toString();

    try {
      const organizer = await User.findById(orgId).lean();
      if (!organizer) return res.status(404).json({ message: "That organizer account no longer exists." });

      const requested = String(req.body?.domain || "").toLowerCase().trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
      const domain = requested || (organizer as any).customDomain;
      if (!domain) {
        return res.status(400).json({ message: "Save a domain first, then test the connection." });
      }

      const target = process.env.DOMAIN_CNAME_TARGET || "cname.blackhevents.com";
      const dns = await import("dns/promises");

      // Resolve the CNAME chain; fall back to A/AAAA so apex domains with
      // ALIAS/ANAME flattening still verify.
      let points: string[] = [];
      let resolved = false;
      try {
        const cname = await dns.resolveCname(domain);
        points = cname;
      } catch {}
      if (points.length === 0) {
        try { points = await dns.resolve4(domain); } catch {}
      }
      if (points.length === 0) {
        try { points = await dns.resolve6(domain); } catch {}
      }

      resolved = points.some(
        (p) => p === target || p.endsWith("." + target) || p === domain + "." + target,
      );

      // A record pointing at our server IP is equally valid (apex domains).
      if (!resolved && process.env.SERVER_PUBLIC_IP) {
        resolved = points.includes(process.env.SERVER_PUBLIC_IP);
      }

      if (resolved) {
        await User.updateOne(
          { _id: orgId, customDomain: domain },
          { $set: { customDomainStatus: "active" } },
        );
        return res.json({
          verified: true,
          domain,
          target,
          status: "active",
          message: `${domain} is correctly pointed at ${target}. SSL will be issued automatically.`,
        });
      }

      await User.updateOne(
        { _id: orgId, customDomain: domain },
        { $set: { customDomainStatus: "pending" } },
      ).catch(() => {});

      return res.json({
        verified: false,
        domain,
        target,
        status: "pending",
        found: points.slice(0, 5),
        message: points.length === 0
          ? `No DNS records found for ${domain} yet. Add the CNAME record below and try again in a few minutes.`
          : `${domain} currently points at ${points[0]}. It needs to point at ${target}. DNS changes can take up to an hour to spread.`,
      });
    } catch (err: any) {
      console.error("Domain verify error:", err);
      res.status(500).json({ message: "Could not run the DNS check. Try again in a moment." });
    }
  });

  // ── Waitlist: organizer view ──
  app.get("/api/events/:id/waitlist", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    const entries = await WaitlistModel.find({ eventId: ctx.event.id }).sort({ createdAt: 1 }).lean();
    res.json(entries.map((e: any) => ({
      id: String(e._id),
      name: e.name,
      email: e.email,
      tierName: e.tierName || null,
      createdAt: e.createdAt,
      notifiedAt: e.notifiedAt || null,
    })));
  });

  /**
   * Ticket and revenue totals. Admins get the platform; organizers and their
   * team staff get the same shape scoped to their own events, so the dashboard
   * shows real numbers instead of hiding the panel.
   */
  app.get(api.events.stats.path, async (req, res) => {
    if (!req.isAuthenticated()) {
      return res.status(401).json({ message: "Sign in to continue." });
    }
    const user = req.user as any;
    const isAdmin = user.role === 'admin' || !!user.isAdmin;
    if (!isAdmin && user.role !== 'organizer' && !user.teamOwnerId) {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }
    try {
      const organizerId = isAdmin ? undefined : String(user.teamOwnerId || user._id);
      const stats = await storage.getAdminStats(organizerId);
      res.json(stats);
    } catch (err) {
      console.error("Stats error:", err);
      res.status(500).json({ message: "Failed to fetch stats" });
    }
  });

  // Bookings API
  app.get(api.bookings.listByEvent.path, async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role === 'user') {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }
    const event = await storage.getEvent(req.params.id);
    if (!event) return res.status(404).json({ message: "We could not find that." });

    if ((req.user as any).role !== 'admin' && event.organizerId !== (req.user as any)._id.toString()) {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }

    const bookings = (await storage.getBookingsByEvent(event.id)) as any[];
    // Door scans mark tickets, the list's Verify marks bookings. Merge them so
    // a guest scanned at the gate shows as checked in here too.
    const { TicketModel } = await import("./models");
    const perBooking = await TicketModel.aggregate([
      { $match: { eventId: new mongoose.Types.ObjectId(String(event.id)), bookingId: { $ne: null } } },
      { $group: { _id: "$bookingId", total: { $sum: 1 }, used: { $sum: { $cond: [{ $eq: ["$status", "used"] }, 1, 0] } } } },
    ]);
    const byId = new Map(perBooking.map((r: any) => [String(r._id), r]));
    res.json(bookings.map((b) => {
      const t: any = byId.get(String(b.id));
      const checkedIn = t ? t.used : (b.isVerified ? Number(b.quantity || 1) : 0);
      const total = t ? t.total : Number(b.quantity || 1);
      return { ...b, checkedIn, ticketsTotal: total, isVerified: Boolean(b.isVerified) || (total > 0 && checkedIn >= total) };
    }));
  });

  // Ticket lookup. For signed-in users the session is the query: every
  // booking made with their account email, no email field needed. Guests keep
  // the email path, and anyone can paste a ticket reference straight in.
  //
  // A guest typing an email used to get that inbox's bookings straight back,
  // so anyone could read anyone's orders. Guests now get their tickets sent
  // TO that inbox: the owner receives them, a stranger learns nothing. The
  // limiter stops reference guessing and inbox flooding.
  const bookingLookupLimit = rateLimit(20, 15 * 60 * 1000);
  const ticketResendAt = new Map<string, number>();
  // Only anonymous lookups are limited: signed-in dashboards call this on
  // several screens and must never be throttled.
  const limitAnonymous = (req: any, res: any, next: any) =>
    req.isAuthenticated() ? next() : bookingLookupLimit(req, res, next);
  app.get("/api/bookings/search", limitAnonymous, async (req, res) => {
    try {
      const code = typeof req.query.code === "string" ? req.query.code.trim() : "";
      if (code) {
        const booking = await storage.getBookingByReference(code);
        if (!booking) return res.json([]);
        const event = await storage.getEvent(String((booking as any).eventId));
        return res.json([{ ...booking, event }]);
      }

      if (req.isAuthenticated()) {
        const email = (req.user as any).email;
        const bookings = await storage.getBookingsByEmail(email);
        return res.json(bookings);
      }

      const email = String(req.query.email || "").trim().toLowerCase();
      if (!email) return res.status(400).json({ message: "Sign in, or enter the email or ticket code you booked with" });
      if (!EMAIL_PATTERN.test(email)) return res.status(400).json({ message: "Check that email address." });

      // Same answer whether or not the inbox has bookings, so the lookup can't
      // be used to find out who bought what.
      res.json({ emailed: true });

      const last = ticketResendAt.get(email) || 0;
      if (Date.now() - last < 10 * 60 * 1000) return; // one resend per inbox per 10 minutes
      ticketResendAt.set(email, Date.now());
      if (ticketResendAt.size > 5000) ticketResendAt.clear();

      const { sendBookingTicketsEmail } = await import("./booking");
      const { EventModel } = await import("./models");
      // Case-insensitive exact match: buyers type their email however they like.
      const paid: any[] = await BookingModel.find({ email, status: "paid" })
        .collation({ locale: "en", strength: 2 })
        .sort({ createdAt: -1 })
        .limit(5)
        .lean();
      for (const b of paid) {
        const event: any = await EventModel.findById(b.eventId).lean();
        if (!event || (event.date && new Date(event.date).getTime() < Date.now() - 2 * 864e5)) continue;
        const tickets = await TicketModel.find({ bookingId: b._id }).sort({ seat: 1 }).lean();
        if (tickets.length === 0) continue;
        await sendBookingTicketsEmail(b, event, tickets).catch((err: any) =>
          console.error("Ticket resend failed:", err?.message),
        );
      }
    } catch (err) {
      if (!res.headersSent) res.status(500).json({ message: "Failed to search bookings" });
      else console.error("Ticket resend error:", err);
    }
  });

  // ── Quote: server-computed pricing for the booking modal ──
  app.post("/api/bookings/quote", async (req, res) => {
    try {
      const { eventId, tierName, quantity, promoCode } = req.body;
      const result = await quoteBooking({ eventId, tierName, quantity: Number(quantity), promoCode });
      if (!result.ok) return res.status(400).json({ message: result.message });
      res.json(result.quote);
    } catch (err: any) {
      console.error("Quote error:", err);
      res.status(500).json({ message: "Could not price that selection" });
    }
  });

  // ── Initiate: create a pending booking and open the gateway ──
  // The client sends NO money figures. The server prices the order, and with
  // Paystack configured, hands back a hosted payment URL.
  app.post("/api/bookings/initiate", async (req, res) => {
    if (!req.isAuthenticated() && !req.body.guest) {
      return res.status(401).json({ message: "Sign in or continue as guest" });
    }
    try {
      const input = bookingInitiateSchema.parse(req.body);
      const event = await storage.getEvent(input.eventId);
      if (!event) return res.status(404).json({ message: "That event no longer exists, or the link is wrong." });

      // Guest checkout is a per-event choice. Signed-in buyers are unaffected.
      if (!req.isAuthenticated() && event.guestCheckout === false) {
        return res.status(401).json({ message: "This event requires an account to book. Sign in first, it takes a minute." });
      }

      const result = await quoteBooking({
        eventId: input.eventId,
        tierName: input.tierName,
        quantity: input.quantity,
        promoCode: input.promoCode,
      });
      if (!result.ok || !result.quote) {
        return res.status(400).json({ message: result.message });
      }
      const quote = result.quote;

      // Atomically hold seats: re-check then increment. ticketTypes is a JSON
      // string column, so Mongo array filters don't apply; the re-read closes
      // most of the race window and finalize re-validates against availability.
      const fresh = await storage.getEvent(String(event.id));
      if (!fresh) return res.status(404).json({ message: "That event no longer exists, or the link is wrong." });
      const freshTiers = JSON.parse(fresh.ticketTypes || "[]");
      const freshTier = freshTiers.find((t: any) => t.name === input.tierName);
      if (!freshTier || freshTier.sold + input.quantity > freshTier.capacity) {
        return res.status(409).json({ message: `Only ${freshTier ? freshTier.capacity - freshTier.sold : 0} left in ${input.tierName}. Someone was faster.` });
      }
      freshTier.sold = Number(freshTier.sold || 0) + input.quantity;
      await storage.updateEvent(String(event.id), {
        ticketTypes: JSON.stringify(freshTiers),
        capacity: Math.max(0, Number(fresh.capacity) - input.quantity),
      });

      const reference = `BH-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      const user = req.user as any;
      const booking: any = await storage.createBooking({
        eventId: String(event.id),
        quantity: input.quantity,
        totalAmount: quote.totalKobo,
        serviceFeeKobo: quote.serviceFeeKobo,
        buyerPlatformFeeKobo: quote.buyerPaysPlatform ? quote.platformFeeKobo : null,
        buyerPaidProcessing: quote.buyerPaysProcessing && quote.serviceFeeKobo > 0,
        userId: user?._id?.toString() || "guest",
        name: input.name,
        email: input.email,
        status: "pending",
        paymentReference: reference,
        ticketType: quote.ticketType,
        promoCode: input.promoCode || null,
        tableNote: input.tableNote || null,
        phone: input.phone || null,
        dietaryNote: input.dietaryNote || null,
        source: input.via ? String(input.via).toLowerCase().replace(/[^a-z0-9_.-]/g, "").slice(0, 40) || null : null,
        paymentGateway: activeGateway(),
        paymentProvider: activeGateway(),
      });

      // Opt-in is explicit and per email. Ticking it again after unsubscribing
      // is fresh consent, so it resubscribes. Never blocks the purchase.
      if (input.marketingOptIn) {
        const { MarketingContactModel } = await import("./models");
        MarketingContactModel.updateOne(
          { email: input.email.trim().toLowerCase() },
          { $set: { name: input.name, source: "checkout", eventId: String(event.id), consentAt: new Date(), unsubscribed: false, unsubscribedAt: null }, $addToSet: { topics: "drops" } },
          { upsert: true },
        ).catch((err: any) => console.error("Marketing opt-in save failed:", err?.message));
        // Same tick lets this event's organizer email them about their next show.
        recordCheckoutOptIn((event as any).organizerId, input.email, input.name || null)
          .catch((err: any) => console.error("Organizer opt-in save failed:", err?.message));
      }

      // Increment promo usage only when it actually applied
      if (quote.promoApplied && quote.promoId) {
        const { PromoCodeModel } = await import("./models");
        await PromoCodeModel.updateOne({ _id: quote.promoId }, { $inc: { usedCount: 1 } });
      }

      // Free tickets / 100% off promo: zero-amount bookings bypass payment gateways completely.
      // Fulfill atomically: issue scannable tickets, QR codes, PDF receipt, and confirm immediately.
      if (quote.totalKobo === 0) {
        const fulfillment = await fulfillBooking(String(booking._id ?? booking.id));
        return res.status(201).json({
          bookingId: String(booking._id ?? booking.id),
          reference,
          totalKobo: 0,
          isFree: true,
          status: "paid",
          tickets: fulfillment.tickets,
        });
      }

      if (isPaystackConfigured()) {
        const gateway = activeGateway();
        try {
          // Automatic split payouts: pass organizer's Paystack subaccount ONLY IF organizer is verified.
          // Unverified organizers require verification before payouts can be disbursed.
          let subaccountCode: string | undefined = undefined;
          // Instant payouts: every sale collects in the platform balance and
          // the organizer withdraws from their wallet, so no split.
          const { instantPayoutsOn } = await import("./wallet");
          const instant = await instantPayoutsOn();
          if (event.organizerId && !instant) {
            const organizerUser = await User.findById(event.organizerId).lean();
            // Manual payouts (admin-set): no split, the sale waits in the
            // platform balance until the team approves a payout request.
            if (organizerUser?.isVerified && organizerUser?.bankDetails?.subaccountCode && !(organizerUser as any).manualPayouts) {
              const rawSub = organizerUser.bankDetails.subaccountCode;
              const { isTestMode } = await import("./paystack");
              const isSynthetic = rawSub.startsWith("ACCT_DEMO_") || rawSub.startsWith("ACCT_SIM_");
              if (!isSynthetic || isTestMode()) {
                subaccountCode = rawSub;
              }
            }
          }

          let init: any;
          let subaccountUsed = false;
          // Paystack shows only the total; these labelled lines appear on its
          // receipt and dashboard so a buyer sees what the extra was for.
          const nairaStr = (k: number) => `₦${(k / 100).toLocaleString("en-NG")}`;
          const priceBreakdown = [
            { display_name: "Ticket price", variable_name: "ticket_price", value: nairaStr(quote.totalKobo - quote.serviceFeeKobo) },
            ...(quote.serviceFeeKobo > 0
              ? [{ display_name: quote.feeLabel, variable_name: "service_fee", value: nairaStr(quote.serviceFeeKobo) }]
              : []),
            { display_name: "Event", variable_name: "event", value: String(event.title || "") },
          ];

          // A flat transaction_charge overrides the subaccount's stored 6%, so
          // Founder-waived tickets really keep 0% and admin rate changes apply.
          // Paystack verified: a charge of 0 makes the subaccount bear the
          // gateway fee and the platform keeps nothing.
          const splitChargeKobo = !subaccountCode
            ? null
            : quote.buyerPaysPlatform
              ? quote.platformFeeKobo
              : await previewPlatformFee(event.organizerId, input.quantity, quote.totalKobo - quote.serviceFeeKobo);

          if (subaccountCode) {
            try {
              init = await initializePayment({
                transactionChargeKobo: splitChargeKobo ?? undefined,
                // Buyer covered processing: the subaccount bears Paystack's fee
                // out of that extra and lands on exactly the ticket price.
                bearer: quote.buyerPaysProcessing ? "subaccount" : undefined,
                email: input.email,
                amountKobo: quote.totalKobo,
                reference,
                name: input.name,
                phone: input.phone || undefined,
                redirectUrl: `${process.env.PUBLIC_APP_URL || `${req.protocol}://${req.get("host")}`}/events/${event.slug || event.id}?ref=${reference}`,
                metadata: {
                  bookingId: String(booking._id ?? booking.id),
                  eventId: String(event.id),
                  eventTitle: event.title,
                  tier: quote.ticketType,
                  quantity: input.quantity,
                  subaccountUsed: true,
                  custom_fields: priceBreakdown,
                },
                subaccountCode,
              });
              subaccountUsed = true;
            } catch (subErr: any) {
              console.warn("[checkout] Paystack split initialization with subaccount failed, retrying via platform escrow:", subErr?.message);
              // Fallback: Retry without subaccount so ticket buyers are never blocked, funds captured in platform account
              init = await initializePayment({
                email: input.email,
                amountKobo: quote.totalKobo,
                reference,
                name: input.name,
                phone: input.phone || undefined,
                redirectUrl: `${process.env.PUBLIC_APP_URL || `${req.protocol}://${req.get("host")}`}/events/${event.slug || event.id}?ref=${reference}`,
                metadata: {
                  bookingId: String(booking._id ?? booking.id),
                  eventId: String(event.id),
                  eventTitle: event.title,
                  tier: quote.ticketType,
                  quantity: input.quantity,
                  subaccountUsed: false,
                  custom_fields: priceBreakdown,
                },
              });
              subaccountUsed = false;
            }
          } else {
            init = await initializePayment({
              email: input.email,
              amountKobo: quote.totalKobo,
              reference,
              name: input.name,
              phone: input.phone || undefined,
              redirectUrl: `${process.env.PUBLIC_APP_URL || `${req.protocol}://${req.get("host")}`}/events/${event.slug || event.id}?ref=${reference}`,
              metadata: {
                bookingId: String(booking._id ?? booking.id),
                eventId: String(event.id),
                eventTitle: event.title,
                tier: quote.ticketType,
                quantity: input.quantity,
                subaccountUsed: false,
                custom_fields: priceBreakdown,
              },
            });
            subaccountUsed = false;
          }

          // Persist whether automated subaccount split was activated for this booking
          await BookingModel.updateOne(
            { _id: booking._id },
            {
              $set: {
                subaccountSplit: subaccountUsed,
                subaccountCode: subaccountUsed ? subaccountCode : null,
                splitChargeKobo: subaccountUsed ? splitChargeKobo : null,
              },
            }
          );

          return res.status(201).json({
            bookingId: String(booking._id ?? booking.id),
            reference,
            totalKobo: quote.totalKobo,
            paymentUrl: init.authorizationUrl,
            accessCode: init.accessCode,
            publicKey: init.publicKey,
            gateway: init.gateway,
          });
        } catch (psErr: any) {
          // Release held seats so the event is not left with phantom holds
          await releaseHeldSeats(String(event.id), quote.ticketType, input.quantity);
          await BookingModel.deleteOne({ _id: booking._id }).catch(() => {});
          console.error("Payment init failed:", psErr);
          return res.status(502).json({ message: "Payment gateway is not responding. Try again in a moment." });
        }
      }

      // Dev simulation: no Paystack keys, so "payment" completes instantly.
      return res.status(201).json({
        bookingId: String(booking._id ?? booking.id),
        reference,
        totalKobo: quote.totalKobo,
        paymentUrl: null,
        simulated: true,
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message, field: err.errors[0].path.join(".") });
      }
      console.error("Booking initiate error:", err);
      res.status(500).json({ message: "Could not start that booking" });
    }
  });

  async function releaseHeldSeats(eventId: string, tierName: string, quantity: number) {
    try {
      const event = await storage.getEvent(eventId);
      if (!event) return;
      const tiers = JSON.parse(event.ticketTypes || "[]");
      const tier = tiers.find((t: any) => t.name === tierName);
      if (tier) tier.sold = Math.max(0, Number(tier.sold || 0) - quantity);
      await storage.updateEvent(eventId, {
        ticketTypes: JSON.stringify(tiers),
        capacity: Number(event.capacity) + quantity,
      });
    } catch (err) {
      console.error("Seat release failed:", err);
    }
  }

  async function sweepAbandonedPendingBookings(): Promise<{ released: number }> {
    try {
      const cutoff = new Date(Date.now() - 30 * 60 * 1000);
      const staleBookings = await BookingModel.find({
        status: "pending",
        createdAt: { $lt: cutoff },
      }).lean();

      let released = 0;
      for (const b of staleBookings) {
        const updated = await BookingModel.findOneAndUpdate(
          { _id: b._id, status: "pending" },
          { $set: { status: "abandoned" } },
          { new: true }
        );
        if (updated) {
          await releaseHeldSeats(String(b.eventId), (b as any).ticketType, b.quantity);
          released++;
        }
      }
      if (released > 0) {
        console.log(`[abandoned-sweeper] Released ${released} abandoned bookings (>30m).`);
      }
      return { released };
    } catch (err: any) {
      console.error("[abandoned-sweeper] Sweep error:", err?.message);
      return { released: 0 };
    }
  }

  // Scheduled job: check every 5 minutes and release pending bookings and held seats after 30 minutes
  setTimeout(() => {
    sweepAbandonedPendingBookings().catch(() => {});
  }, 15 * 1000);
  setInterval(() => {
    sweepAbandonedPendingBookings().catch(() => {});
  }, 5 * 60 * 1000);
  console.log("[abandoned-sweeper] scheduler on (checks pending bookings > 30m every 5 min)");

  // ── Finalize: verify with Paystack and fulfill ──
  app.post("/api/bookings/finalize", async (req, res) => {
    try {
      const { reference } = bookingFinalizeSchema.parse(req.body);
      const booking: any = await BookingModel.findOne({ paymentReference: reference }).lean();
      if (!booking) return res.status(404).json({ message: "Booking not found for that reference" });
      if (booking.status === "paid") {
        // Already fulfilled; return existing tickets (idempotent)
        const { TicketModel } = await import("./models");
        const existing = await TicketModel.find({ bookingId: booking._id ?? booking.id }).sort({ seat: 1 }).lean();
        return res.json({
          bookingId: String(booking._id ?? booking.id),
          status: "paid",
          totalKobo: Number(booking.totalAmount) || 0,
          tickets: existing.map((t: any) => ({ code: t.code, tierName: t.tierName, attendeeName: t.attendeeName, seat: t.seat })),
        });
      }

      const expected = Number(booking.totalAmount);
      if (expected > 0 && activeGateway() !== "simulated") {
        const verification = await verifyPayment(reference);
        if (verification.status !== "success") {
          return res.status(402).json({ message: "Payment did not go through. You have not been charged for a completed order." });
        }
        if (verification.currency && verification.currency.toUpperCase() !== "NGN") {
          console.error(`Finalize currency mismatch for ${reference}: expected NGN, got ${verification.currency}`);
          return res.status(400).json({ message: "Payment currency is not NGN" });
        }
        if (verification.amount !== expected) {
          console.error(`Amount mismatch for ${reference}: expected ${expected}, got ${verification.amount}`);
          return res.status(400).json({ message: "Payment amount does not match this order. Contact support." });
        }
        if (verification.paidAt) {
          await BookingModel.findByIdAndUpdate(booking._id ?? booking.id, { paidAt: new Date(verification.paidAt) });
        }
        if (verification.transactionId) {
          await BookingModel.findByIdAndUpdate(booking._id ?? booking.id, { gatewayTxnId: verification.transactionId }).catch(() => {});
        }
      }
      // Without Paystack keys the dev simulation fulfills directly.

      const fulfillment = await fulfillBooking(String(booking._id ?? booking.id));
      res.json({
        bookingId: fulfillment.bookingId,
        status: "paid" as const,
        totalKobo: expected || 0,
        tickets: fulfillment.tickets,
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      console.error("Finalize error:", err);
      res.status(500).json({ message: "Could not confirm that payment" });
    }
  });

  // ── Payment webhook: source of truth for async payment confirmations ──
  // Verified via Paystack HMAC-SHA512 (x-paystack-signature header).
  // Endpoints: /api/payments/webhook and /api/paystack/webhook.
  const paymentWebhookHandler: express.RequestHandler = async (req, res) => {
    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({ message: "Raw buffer body required" });
    }
    const rawBody = req.body.toString("utf8");

    if (!isPaystackSignatureValid(rawBody, req.headers["x-paystack-signature"] as string | undefined)) {
      return res.status(401).json({ message: "Invalid signature" });
    }

    try {
      const event = JSON.parse(rawBody);
      const reference = event.data?.reference;

      if (event.event === "charge.success" && reference) {
        const booking: any = await BookingModel.findOne({ paymentReference: reference }).lean();

        if (booking) {
          if (booking.status === "paid") {
            // Already fulfilled; idempotent return
            return res.json({ received: true, status: "already_paid" });
          }

          if (event.data?.currency && event.data.currency.toUpperCase() !== "NGN") {
            console.error(`Webhook currency mismatch for ${reference}: expected NGN, got ${event.data.currency}`);
            return res.status(400).json({ message: "Currency mismatch" });
          }

          // Check server-computed amount against gateway amount (both in kobo)
          const expected = Number(booking.totalAmount);
          if (Number(event.data.amount) === expected) {
            await fulfillBooking(String(booking._id ?? booking.id));
          } else {
            console.error(`Webhook amount mismatch for ${reference}: expected ${expected} kobo, got ${event.data.amount}`);
            return res.status(400).json({ message: "Amount mismatch" });
          }
        }
      } else if (event.event === "transfer.success" || event.event === "transfer.failed" || event.event === "transfer.reversed") {
        // Wallet withdrawals: Paystack's final word on the transfer.
        const ref = String(event.data?.reference || "");
        if (ref.startsWith("bhwd_")) {
          const { applyTransferOutcome } = await import("./wallet");
          const outcome = event.event === "transfer.success" ? "success" : event.event === "transfer.failed" ? "failed" : "reversed";
          await applyTransferOutcome(ref, outcome, event.data?.reason || event.data?.gateway_response);
        }
      } else if ((event.event === "charge.failed" || event.data?.status === "failed" || event.data?.status === "abandoned") && reference) {
        // Handle failed or abandoned payment: release held inventory
        const booking: any = await BookingModel.findOne({ paymentReference: reference }).lean();

        if (booking && booking.status === "pending") {
          await BookingModel.findByIdAndUpdate(booking._id ?? booking.id, { status: "abandoned" });
          await releaseHeldSeats(String(booking.eventId), booking.ticketType, booking.quantity);
        }
      }

      res.json({ received: true });
    } catch (err) {
      console.error("Webhook processing error:", err);
      res.status(200).json({ received: true }); // Acknowledge to prevent unnecessary gateway retries
    }
  };

  app.post("/api/payments/webhook", paymentWebhookHandler);

  // ── Monnify webhook: final word on wallet withdrawals sent via Monnify ──
  // Signed with HMAC-SHA512 of the raw body (monnify-signature header).
  app.post("/api/monnify/webhook", async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : JSON.stringify(req.body || {});
    const { isMonnifySignatureValid } = await import("./monnify");
    if (!isMonnifySignatureValid(raw, req.headers["monnify-signature"] as string | undefined)) {
      return res.status(401).json({ message: "Invalid signature" });
    }
    try {
      const evt = JSON.parse(raw);
      const ref = String(evt?.eventData?.reference || "");
      const kind = String(evt?.eventType || "");
      if (ref.startsWith("bhwd_") && /DISBURSEMENT/.test(kind)) {
        const { applyTransferOutcome } = await import("./wallet");
        const outcome = kind === "SUCCESSFUL_DISBURSEMENT" ? "success" : kind === "REVERSED_DISBURSEMENT" ? "reversed" : "failed";
        await applyTransferOutcome(ref, outcome, evt?.eventData?.transactionDescription || kind);
      }
    } catch (err) {
      console.error("Monnify webhook error:", err);
    }
    res.json({ received: true });
  });
  app.post("/api/paystack/webhook", paymentWebhookHandler);

  // Who may open a booking's tickets: the buyer (by account or by the email
  // it was booked with), the event's organizer team, an admin, or a guest
  // holding the booking reference from their email. Anyone else gets the
  // same 404 as a booking that doesn't exist.
  const canOpenBooking = async (req: any, bookingId: string): Promise<boolean> => {
    if (!mongoose.Types.ObjectId.isValid(bookingId)) return false;
    const booking: any = await BookingModel.findById(bookingId).lean();
    if (!booking) return false;
    const ref = typeof req.query.ref === "string" ? req.query.ref.trim() : "";
    if (ref && booking.paymentReference) {
      const a = Buffer.from(ref.toUpperCase()), b = Buffer.from(String(booking.paymentReference).toUpperCase());
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
    }
    if (!req.isAuthenticated()) return false;
    const me = req.user as any;
    if (me.role === "admin") return true;
    if (booking.userId && booking.userId === String(me._id)) return true;
    if (booking.email && me.email && String(booking.email).toLowerCase() === String(me.email).toLowerCase()) return true;
    const event: any = await storage.getEvent(String(booking.eventId));
    const orgId = me.teamOwnerId ? String(me.teamOwnerId) : String(me._id);
    return !!event && me.role !== "user" && event.organizerId === orgId;
  };

  // ── Ticket codes for a booking (owner, organizer team or reference holder) ──
  app.get("/api/bookings/:id/tickets", async (req, res) => {
    if (!(await canOpenBooking(req, req.params.id))) {
      return res.status(404).json({ message: "We could not find that booking." });
    }
    try {
      const tickets = await TicketModel.find({ bookingId: req.params.id }).sort({ seat: 1 }).lean();
      res.json(
        tickets.map((t: any) => ({
          id: String(t._id),
          code: t.code,
          tierName: t.tierName,
          seat: t.seat,
          attendeeName: t.attendeeName,
          amountPaid: t.amountPaid,
          status: t.status,
        })),
      );
    } catch (err) {
      console.error("Tickets lookup error:", err);
      res.status(500).json({ message: "Could not load those tickets" });
    }
  });

  // ── Branded PDF download for a booking's tickets ──
  app.get("/api/bookings/:id/pdf", async (req, res) => {
    if (!(await canOpenBooking(req, req.params.id))) {
      return res.status(404).json({ message: "We could not find that booking." });
    }
    try {
      const { TicketModel } = await import("./models");
      const tickets = await TicketModel.find({ bookingId: req.params.id }).lean();
      if (tickets.length === 0) return res.status(404).json({ message: "No tickets for that booking" });
      const event = await storage.getEvent(String(tickets[0].eventId));
      if (!event) return res.status(404).json({ message: "That event no longer exists, or the link is wrong." });

      let orgBranding = (event as any).branding ? { ...(event as any).branding } : null;
      if (event.organizerId) {
        const orgUser = await User.findById(event.organizerId).lean();
        if (orgUser) {
          if (!orgBranding) {
            orgBranding = {
              displayName: (orgUser as any).displayName || (orgUser as any).username,
              logoUrl: (orgUser as any).logoUrl,
              accentHex: (orgUser as any).accentHex,
              slug: (orgUser as any).organizerSlug || (orgUser as any).username,
            };
          } else if (!orgBranding.slug) {
            orgBranding.slug = (orgUser as any).organizerSlug || (orgUser as any).username;
          }
        }
      }

      const pdf = await buildTicketPdf(
        tickets.map((t: any) => ({
          code: t.code,
          tierName: t.tierName,
          attendeeName: t.attendeeName,
          seat: t.seat,
        })),
        { title: event.title, date: new Date(event.date), location: event.location, branding: orgBranding },
      );
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="blackheritage-tickets-${String(tickets[0].code)}.pdf"`);
      res.send(Buffer.from(pdf));
    } catch (err) {
      console.error("PDF route error:", err);
      res.status(500).json({ message: "Could not build the PDF" });
    }
  });

  app.post("/api/bookings/:id/verify", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role === 'user') {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }
    try {
      // Only the event's organizer (or an admin) can admit a guest, and only
      // a paid booking can be admitted.
      const { BookingModel, TicketModel } = await import("./models");
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ message: "We could not find that booking." });
      const doc: any = await BookingModel.findById(req.params.id).select("eventId status").lean();
      if (!doc) return res.status(404).json({ message: "We could not find that booking." });
      const event = await storage.getEvent(String(doc.eventId));
      const me = req.user as any;
      const ownerId = me.teamOwnerId || me._id.toString();
      if (!event || (me.role !== "admin" && event.organizerId !== ownerId)) {
        return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
      }
      if (doc.status !== "paid") return res.status(409).json({ message: "This checkout was never paid, so there is no ticket to admit." });
      // Checking in from the list uses up the QR codes too, so the same
      // ticket cannot be scanned in again at the gate.
      await TicketModel.updateMany(
        { bookingId: doc._id, status: "valid" },
        { $set: { status: "used", usedAt: new Date(), usedBy: me._id.toString() } },
      );
      const booking = await storage.verifyBooking(req.params.id);
      res.json(booking);
    } catch (err) {
      res.status(500).json({ message: "Failed to verify ticket" });
    }
  });

  // ── Organizer scope helpers ──
  // Main organizers own their events; staff act within the organizer they
  // belong to. Finance sees money; entry staff see only verification.
  const requireStaffAccess = async (req: any, res: any): Promise<{ user: any; organizerId: string | null } | null> => {
    if (!req.isAuthenticated()) {
      res.status(401).json({ message: "Sign in to continue." });
      return null;
    }
    const user = req.user as any;
    if (user.role === "user" && !user.teamOwnerId) {
      res.status(403).json({ message: "You do not have organizer access" });
      return null;
    }
    return { user, organizerId: user.teamOwnerId || user._id.toString() };
  };

  const requireEventScope = async (req: any, res: any): Promise<any | null> => {
    const ctx = await requireStaffAccess(req, res);
    if (!ctx) return null;
    const event = await storage.getEvent(req.params.id);
    if (!event) {
      res.status(404).json({ message: "That event no longer exists, or the link is wrong." });
      return null;
    }
    const isAdmin = ctx.user.role === "admin";
    const isManager = ctx.user.staffRole === "manager";
    const owns = event.organizerId === ctx.organizerId;
    if (!isAdmin && !owns) {
      res.status(403).json({ message: "This event belongs to another organizer" });
      return null;
    }
    return { event, user: ctx.user, canEdit: isAdmin || (owns && (isManager || !ctx.user.staffRole)) };
  };

  // ── Manual (complimentary) tickets ──
  app.post("/api/events/:id/manual-tickets", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    if (!ctx.canEdit) return res.status(403).json({ message: "Only main organizers and managers can issue tickets" });
    try {
      const input = manualTicketSchema.parse(req.body);
      const event = ctx.event;
      const tickets: any[] = [];
      for (let i = 0; i < input.quantity; i++) {
        let code = generateTicketCode();
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            const doc = await TicketModel.create({
              code,
              eventId: event.id,
              bookingId: null,
              seat: i + 1,
              tierName: input.tierName || "Guest list",
              attendeeName: input.name,
              attendeeEmail: input.email,
              amountPaid: 0, // complimentary: no service fee charged
              status: "valid",
              issuedBy: ctx.user._id.toString(),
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

      // Email the PDF directly to the recipient
      try {
        if (process.env.RESEND_API_KEY) {
          const pdf = await buildTicketPdf(
            tickets.map((t: any) => ({ code: t.code, tierName: t.tierName, attendeeName: t.attendeeName, seat: t.seat })),
            { title: event.title, date: new Date(event.date), location: event.location, branding: (event as any).branding || null },
          );
          await sendManualTicketEmail(
            { name: input.name, email: input.email },
            {
              eventTitle: event.title,
              eventDate: new Date(event.date),
              eventLocation: event.location,
              tickets: tickets.map((t: any) => ({ code: t.code, tierName: t.tierName, attendeeName: t.attendeeName, seat: t.seat })),
              totalPaidKobo: 0,
              bookingRef: String(tickets[0].code),
              branding: (event as any).branding || null,
              pdfBase64: Buffer.from(pdf).toString("base64"),
            },
          );
        }
      } catch (emailErr) {
        console.error("Manual ticket email failed:", emailErr);
      }

      res.status(201).json({
        tickets: tickets.map((t: any) => ({ code: t.code, tierName: t.tierName, seat: t.seat, attendeeName: t.attendeeName, attendeeEmail: t.attendeeEmail })),
      });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("Manual tickets error:", err);
      res.status(500).json({ message: "Could not issue those tickets" });
    }
  });

  // ── Gate sales: tickets sold at the door for cash, POS, or transfer ──
  app.post("/api/events/:id/gate-sales", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    if (!ctx.canEdit) return res.status(403).json({ message: "Only main organizers and managers can record gate sales" });
    try {
      const input = gateSaleSchema.parse(req.body);
      const result = await createGateSale({
        eventId: String(ctx.event.id),
        issuedById: ctx.user._id.toString(),
        tierName: input.tierName,
        quantity: input.quantity,
        unitPriceKobo: input.unitPriceKobo,
        method: input.method,
        buyerName: input.buyerName,
        buyerEmail: input.buyerEmail || undefined,
        buyerPhone: input.buyerPhone || undefined,
      });
      if (!result.ok) return res.status(400).json({ message: result.message });
      res.status(201).json({
        bookingRef: result.booking?.paymentReference,
        totalKobo: result.booking?.totalAmount,
        tickets: (result.tickets || []).map((t: any) => ({ code: t.code, tierName: t.tierName, seat: t.seat })),
      });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("Gate sale error:", err);
      res.status(500).json({ message: "Could not record that sale" });
    }
  });

  // ── Promo codes ──
  app.get("/api/events/:id/promos", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    const { PromoCodeModel } = await import("./models");
    const docs = await PromoCodeModel.find({ eventId: new mongoose.Types.ObjectId(String(ctx.event.id)) }).sort({ createdAt: -1 }).lean();
    res.json(docs.map((d: any) => ({ ...d, id: String(d._id) })));
  });

  // ── Public promo listing ──
  // The organizer chooses to advertise codes on the event page. Only live,
  // unexpired, unexhausted codes are shown, and only the safe fields.
  app.get("/api/events/:id/public-promos", async (req, res) => {
    const event = await storage.getEvent(req.params.id);
    if (!event || event.promoCodesPublic !== true) return res.json([]);
    const { PromoCodeModel } = await import("./models");
    const now = new Date();
    const docs = await PromoCodeModel.find({
      eventId: new mongoose.Types.ObjectId(String(event.id)),
      active: true,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    }).lean();
    res.json(
      docs
        .filter((d: any) => d.maxUses == null || d.usedCount < d.maxUses)
        .map((d: any) => ({ code: d.code, kind: d.kind, value: d.value })),
    );
  });

  // Whether checkout should offer a promo field at all. Says yes or no, never
  // which codes exist, so private codes stay private.
  app.get("/api/events/:id/has-promos", async (req, res) => {
    const event = await storage.getEvent(req.params.id);
    if (!event) return res.json({ active: false });
    const { PromoCodeModel } = await import("./models");
    const now = new Date();
    const docs = await PromoCodeModel.find({
      eventId: new mongoose.Types.ObjectId(String(event.id)),
      active: true,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    }).select("maxUses usedCount").lean();
    res.json({ active: docs.some((d: any) => d.maxUses == null || d.usedCount < d.maxUses) });
  });

  // ── Public pulse: anonymized social proof for one event ──
  // Only first names and coarse counts leave the database. Recent buyers are
  // public proof, never a directory.
  app.get("/api/events/:id/pulse", async (req, res) => {
    try {
      const event = await storage.getEvent(req.params.id);
      if (!event) return res.status(404).json({ message: "That event no longer exists, or the link is wrong." });

      const bookings = (await storage.getBookingsByEvent(String(event.id))) as any[];
      const paid = bookings.filter((b) => b.status === "paid");
      const going = paid.reduce((acc, b) => acc + Number(b.quantity || 1), 0);

      const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
      const recent = paid
        .filter((b) => b.paidAt ? new Date(b.paidAt).getTime() >= dayAgo : false)
        .sort((a, b) => new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime())
        .slice(0, 5)
        .map((b) => {
          const mins = Math.max(1, Math.round((Date.now() - new Date(b.paidAt).getTime()) / 60000));
          const ago = mins < 60 ? mins + " min ago" : Math.round(mins / 60) + "h ago";
          return { name: String(b.name || "Someone").trim().split(/\s+/)[0], ago, qty: Number(b.quantity || 1) };
        });

      res.json({
        going,
        soldToday: paid
          .filter((b) => b.paidAt ? new Date(b.paidAt).getTime() >= dayAgo : false)
          .reduce((acc, b) => acc + Number(b.quantity || 1), 0),
        recent,
      });
    } catch (err) {
      console.error("Pulse error:", err);
      res.status(500).json({ message: "Could not load live stats" });
    }
  });

  // ── Waitlist: guest join + organizer CSV ──
  app.post("/api/events/:id/waitlist", async (req, res) => {
    try {
      const event = await storage.getEvent(req.params.id);
      if (!event) return res.status(404).json({ message: "That event no longer exists, or the link is wrong." });
      if (event.waitlistEnabled !== true) {
        return res.status(400).json({ message: "This event is not running a waitlist" });
      }
      const input = waitlistJoinSchema.parse(req.body);
      await WaitlistModel.updateOne(
        { eventId: new mongoose.Types.ObjectId(String(event.id)), email: input.email.toLowerCase() },
        { $set: { name: input.name, tierName: input.tierName || null } },
        { upsert: true },
      );
      res.status(201).json({ message: "You are on the list. We will email you if a spot opens." });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("Waitlist join error:", err);
      res.status(500).json({ message: "Could not add you to the waitlist" });
    }
  });

  app.get("/api/events/:id/waitlist.csv", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    const entries = await WaitlistModel.find({ eventId: ctx.event.id }).sort({ createdAt: 1 }).lean();
    const rows = [["name", "email", "tier", "joinedAt"]];
    for (const e of entries as any[]) {
      rows.push([e.name, e.email, e.tierName || "", new Date(e.createdAt).toISOString()]);
    }
    const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\r\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="waitlist-${String(ctx.event.id)}.csv"`);
    res.send(csv);
  });

  app.post("/api/events/:id/promos", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    if (!ctx.canEdit) return res.status(403).json({ message: "Only main organizers and managers can create promo codes" });
    try {
      const input = promoCreateSchema.parse(req.body);
      const { PromoCodeModel } = await import("./models");
      const doc = await PromoCodeModel.create({
        code: input.code.toUpperCase(),
        eventId: new mongoose.Types.ObjectId(String(ctx.event.id)),
        kind: input.kind,
        value: input.value,
        maxUses: input.maxUses ?? null,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        active: true,
      });
      res.status(201).json({ ...doc.toObject(), id: String(doc._id) });
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      if (err?.code === 11000) return res.status(400).json({ message: "You already have a code with that name for this event" });
      console.error("Promo create error:", err);
      res.status(500).json({ message: "Could not create the promo code" });
    }
  });

  app.delete("/api/promos/:promoId", async (req, res) => {
    const ctx = await requireStaffAccess(req, res);
    if (!ctx) return;
    const { PromoCodeModel } = await import("./models");
    const promo = await PromoCodeModel.findById(req.params.promoId).lean();
    if (!promo) return res.status(404).json({ message: "Promo code not found" });
    const event = await storage.getEvent(String(promo.eventId));
    const isAdmin = ctx.user.role === "admin";
    const owns = event && event.organizerId === ctx.organizerId;
    if (!isAdmin && !owns) return res.status(403).json({ message: "This promo belongs to another organizer" });
    await PromoCodeModel.findByIdAndDelete(req.params.promoId);
    res.status(204).end();
  });

  // ── Team management ──
  app.get("/api/team", async (req, res) => {
    const ctx = await requireStaffAccess(req, res);
    if (!ctx) return;
    if (ctx.user.staffRole) return res.status(403).json({ message: "Only main organizers manage the team" });
    const staff = await User.find({ teamOwnerId: ctx.organizerId });
    res.json(staff.map((s: any) => ({
      id: s._id.toString(),
      username: s.username,
      email: s.email,
      staffRole: s.staffRole,
      createdAt: s.createdAt,
    })));
  });

  app.post("/api/team", async (req, res) => {
    const ctx = await requireStaffAccess(req, res);
    if (!ctx) return;
    if (ctx.user.staffRole) return res.status(403).json({ message: "Only main organizers add team members" });
    try {
      const input = teamCreateSchema.parse(req.body);
      const existing = await User.findOne({ $or: [{ username: input.username }, { email: input.email }] });
      if (existing) return res.status(400).json({ message: "That username or email already has an account" });
      const bcrypt = await import("bcryptjs");
      const hashedPassword = await bcrypt.hash(input.password, 10);
      const staff = await User.create({
        username: input.username,
        email: input.email,
        password: hashedPassword,
        role: "user",
        teamOwnerId: ctx.organizerId,
        staffRole: input.staffRole,
      });
      res.status(201).json({ id: staff._id.toString(), username: staff.username, staffRole: staff.staffRole });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("Team create error:", err);
      res.status(500).json({ message: "Could not add that team member" });
    }
  });

  app.delete("/api/team/:userId", async (req, res) => {
    const ctx = await requireStaffAccess(req, res);
    if (!ctx) return;
    if (ctx.user.staffRole) return res.status(403).json({ message: "Only main organizers remove team members" });
    const staff = await User.findOne({ _id: req.params.userId, teamOwnerId: ctx.organizerId });
    if (!staff) return res.status(404).json({ message: "Team member not found" });
    await User.deleteOne({ _id: req.params.userId });
    res.status(204).end();
  });

  // ── CSV export: name, tier, code, check-in status ──
  app.get("/api/events/:id/attendees.csv", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    const tickets = await TicketModel.find({ eventId: new mongoose.Types.ObjectId(String(ctx.event.id)) }).sort({ createdAt: 1 }).lean();
    const escape = (v: any) => {
      const s = String(v ?? "");
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = [
      ["Name", "Email", "Tier", "Code", "Payment", "Check-in status", "Checked in at"],
      ...tickets.map((t: any) => [
        t.attendeeName,
        t.attendeeEmail,
        t.tierName,
        t.code,
        t.amountPaid > 0 ? `NGN ${(t.amountPaid / 100).toFixed(2)}` : "Complimentary",
        t.status === "used" ? "Checked in" : t.status === "void" ? "Voided" : "Not checked in",
        t.usedAt ? new Date(t.usedAt).toISOString() : "",
      ]),
    ];
    const csv = rows.map((r) => r.map(escape).join(",")).join("\r\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="attendees-${ctx.event.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.csv"`);
    res.send(csv);
  });

  // ── Refunds ──
  app.post("/api/bookings/:id/refund", async (req, res) => {
    const ctx = await requireStaffAccess(req, res);
    if (!ctx) return;
    const isFinance = ctx.user.role === "admin" || !ctx.user.staffRole || ctx.user.staffRole === "finance";
    if (!isFinance) return res.status(403).json({ message: "Only organizers and finance staff process refunds" });

    try {
      const booking: any = await storage.getBooking(req.params.id);
      if (!booking) return res.status(404).json({ message: "Booking not found" });
      const event = await storage.getEvent(String(booking.eventId));
      const owns = event && event.organizerId === ctx.organizerId;
      if (ctx.user.role !== "admin" && !owns) return res.status(403).json({ message: "This booking belongs to another organizer" });
      if (booking.status !== "paid") return res.status(400).json({ message: "Only paid bookings can be refunded" });

      if (isPaystackConfigured() && ((booking as any).paymentGateway === "paystack" || (booking as any).paymentProvider === "paystack")) {
        const reference = String((booking as any).paymentReference || "");
        let captured = false;
        try {
          const verification = await verifyPayment(reference);
          captured = verification.status === "success";
        } catch (verifyErr: any) {
          // A locally-fulfilled booking (test webhook) has no Paystack-side
          // transaction. Any other verify failure is a gateway problem: abort
          // here so tickets are only voided when the money story is settled.
          if (!/not found|no transaction was found/i.test(String(verifyErr?.message || ""))) throw verifyErr;
        }
        if (captured) {
          await refundPayment({ reference, gateway: "paystack" });
        }
      }

      // Void all tickets from this booking and restore tier availability
      const { TicketModel: TM } = await import("./models");
      await TM.updateMany({ bookingId: booking._id ?? booking.id, status: "valid" }, { $set: { status: "void" } });
      const ev = await storage.getEvent(String(booking.eventId));
      if (ev) {
        const tiers = JSON.parse(ev.ticketTypes || "[]");
        const tier = tiers.find((t: any) => t.name === booking.ticketType);
        if (tier) tier.sold = Math.max(0, Number(tier.sold || 0) - Number(booking.quantity));
        await storage.updateEvent(String(ev.id), { ticketTypes: JSON.stringify(tiers) });
      }
      await BookingModel.findByIdAndUpdate((booking as any)._id || booking.id, { status: "cancelled" });

      try {
        if (process.env.RESEND_API_KEY) {
          await sendRefundEmail(
            { name: booking.name, email: booking.email },
            { eventTitle: event?.title || "Event", amountKobo: Number(booking.totalAmount), bookingRef: String(booking.paymentReference) },
          );
        }
      } catch (emailErr) {
        console.error("Refund email failed:", emailErr);
      }

      res.json({ ok: true, refundedKobo: Number(booking.totalAmount) });
    } catch (err: any) {
      console.error("Refund error:", err);
      res.status(500).json({ message: err?.message || "Refund failed" });
    }
  });

  // ── Gate verification: live check ──
  app.post("/api/verify", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in with your entry staff account" });
    const user = req.user as any;
    if (user.role !== "admin" && user.staffRole !== "entry" && user.staffRole !== "manager" && !user.teamOwnerId && user.role !== "organizer") {
      return res.status(403).json({ message: "Entry staff access only" });
    }
    try {
      const { code, clientTime } = scanRequestSchema.parse(req.body);
      const normalized = code.trim().toUpperCase();
      const ticket = await TicketModel.findOne({ code: normalized }).lean();

      const staffId = user._id.toString();
      const now = clientTime ? new Date(clientTime) : new Date();

      if (!ticket || ticket.status === "void") {
        await ScanEventModel.create({
          code: normalized, ticketId: null, eventId: ticket?.eventId || null,
          result: ticket?.status === "void" ? "void" : "invalid",
          staffId, clientTime: now, syncedAt: new Date(),
        });
        return res.status(404).json({
          result: ticket?.status === "void" ? "void" : "invalid",
          message: ticket?.status === "void"
            ? "This ticket was refunded and can no longer be used"
            : "No ticket matches that code",
        });
      }

      const event = await storage.getEvent(String(ticket.eventId));
      const ticketAny = ticket as any;
      if (ticketAny.status === "used") {
        await ScanEventModel.create({
          code: normalized, ticketId: ticket._id, eventId: ticket.eventId,
          result: "duplicate", staffId, clientTime: now, syncedAt: new Date(),
        });
        return res.status(409).json({
          result: "duplicate",
          message: "Already checked in",
          firstUsedAt: ticketAny.usedAt,
          attendeeName: ticketAny.attendeeName,
          tierName: ticketAny.tierName,
        });
      }

      await TicketModel.updateOne(
        { _id: ticket._id, status: "valid" }, // conditional: no double check-in
        { $set: { status: "used", usedAt: new Date(), usedBy: staffId } },
      );
      await ScanEventModel.create({
        code: normalized, ticketId: ticket._id, eventId: ticket.eventId,
        result: "ok", staffId, clientTime: now, syncedAt: new Date(),
      });
      res.json({
        result: "ok" as const,
        attendeeName: ticketAny.attendeeName,
        tierName: ticketAny.tierName,
        seat: ticketAny.seat,
        eventTitle: event?.title,
      });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("Verify error:", err);
      res.status(500).json({ message: "Verification failed, try again" });
    }
  });

  // ── Supervisor override: admit an already-used ticket, logged ──
  app.post("/api/verify/override", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    if (user.role !== "admin" && user.staffRole && user.staffRole !== "manager") {
      return res.status(403).json({ message: "Only supervisors can override" });
    }
    try {
      const { code } = scanOverrideSchema.parse(req.body);
      const normalized = code.trim().toUpperCase();
      const ticket = await TicketModel.findOne({ code: normalized }).lean() as any;
      if (!ticket) return res.status(404).json({ message: "No ticket matches that code" });
      if (ticket.status === "void") return res.status(400).json({ message: "Refunded tickets cannot be overridden" });
      if (ticket.status !== "used") {
        return res.status(400).json({ message: "Only an already-used ticket needs an override" });
      }
      await ScanEventModel.create({
        code: normalized, ticketId: ticket._id, eventId: ticket.eventId,
        result: "override", staffId: user._id.toString(), clientTime: new Date(), syncedAt: new Date(),
      });
      res.json({ result: "override", message: "Entry allowed on supervisor override", attendeeName: ticket.attendeeName, tierName: ticket.tierName });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      res.status(500).json({ message: "Override failed" });
    }
  });

  // ── Offline sync: batch results from the cached portal ──
  app.post("/api/verify/sync", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    if (user.role !== "admin" && user.role !== "organizer" && !user.staffRole && !user.teamOwnerId) {
      return res.status(403).json({ message: "Staff access only" });
    }
    try {
      const { scans } = scanSyncSchema.parse(req.body);
      const results: { code: string; result: string }[] = [];
      for (const scan of scans) {
        const normalized = scan.code.trim().toUpperCase();
        const ticket = await TicketModel.findOne({ code: normalized }).lean() as any;
        let result: string;
        if (!ticket || ticket.status === "void") {
          result = ticket?.status === "void" ? "void" : "invalid";
        } else if (ticket.status === "used") {
          result = "duplicate";
        } else {
          const upd = await TicketModel.updateOne(
            { _id: ticket._id, status: "valid" },
            { $set: { status: "used", usedAt: scan.clientTime ? new Date(scan.clientTime) : new Date(), usedBy: user._id.toString() } },
          );
          result = upd.modifiedCount > 0 ? "ok" : "duplicate";
        }
        await ScanEventModel.create({
          code: normalized, ticketId: ticket?._id || null, eventId: ticket?.eventId || null,
          result, staffId: user._id.toString(), clientTime: scan.clientTime ? new Date(scan.clientTime) : null, syncedAt: new Date(),
        });
        results.push({ code: normalized, result });
      }
      res.json({ results });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("Sync error:", err);
      res.status(500).json({ message: "Sync failed" });
    }
  });

  // ── Offline cache: valid tickets for one event, loaded at portal login ──
  app.get("/api/events/:id/valid-tickets", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    const tickets = await TicketModel.find({
      eventId: new mongoose.Types.ObjectId(String(ctx.event.id)),
      status: "valid",
    }).lean();
    res.json(tickets.map((t: any) => ({ code: t.code, tierName: t.tierName, attendeeName: t.attendeeName })));
  });

  // ── Live event stats for the organizer dashboard and gate tally ──
  app.get("/api/events/:id/live-stats", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    const eventId = new mongoose.Types.ObjectId(String(ctx.event.id));
    const [tickets, scans] = await Promise.all([
      TicketModel.find({ eventId }).lean(),
      ScanEventModel.find({ eventId, result: { $in: ["ok", "override"] } }).sort({ syncedAt: -1 }).limit(1).lean(),
    ]);
    const checkedIn = tickets.filter((t: any) => t.status === "used").length;
    const flagged = await ScanEventModel.countDocuments({ eventId, result: "duplicate" });
    res.json({
      expected: tickets.length,
      checkedIn,
      remaining: tickets.length - checkedIn,
      lastCheckInAt: scans[0]?.syncedAt || null,
      flagged,
    });
  });

  // ── Scan log download ──
  app.get("/api/events/:id/scans.csv", async (req, res) => {
    const ctx = await requireEventScope(req, res);
    if (!ctx) return;
    const scans = await ScanEventModel.find({ eventId: new mongoose.Types.ObjectId(String(ctx.event.id)) }).sort({ syncedAt: 1 }).lean();
    const escape = (v: any) => {
      const s = String(v ?? "");
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = [
      ["Time", "Code", "Result", "Staff", "Device time"],
      ...scans.map((s: any) => [
        new Date(s.syncedAt).toISOString(),
        s.code,
        s.result,
        s.staffId,
        s.clientTime ? new Date(s.clientTime).toISOString() : "",
      ]),
    ];
    const csv = rows.map((r) => r.map(escape).join(",")).join("\r\n");
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="scan-log-${ctx.event.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.csv"`);
    res.send(csv);
  });

  // ── Payouts: platform fees and promoter commissions ──
  app.get("/api/payouts", async (req, res) => {
    const ctx = await requireStaffAccess(req, res);
    if (!ctx) return;
    const { PayoutModel } = await import("./models");
    const query: any = ctx.user.role === "admin"
      ? {}
      : { organizerId: ctx.organizerId };
    const docs = await PayoutModel.find(query).sort({ createdAt: -1 }).limit(500).lean();
    res.json(docs.map((d: any) => ({ ...d, id: String(d._id) })));
  });

  // ── Organizer balance: what is held, ready, and already paid out ──
  // Verified organizers with a linked bank are paid by Paystack split, so
  // their sales show as settled; everything else waits on the platform.
  app.get("/api/payouts/summary", async (req, res) => {
    const ctx = await requireStaffAccess(req, res);
    if (!ctx) return;
    const { PayoutModel } = await import("./models");
    const rows = await PayoutModel.aggregate([
      { $match: { organizerId: String(ctx.organizerId), kind: "organizer_payout" } },
      { $group: { _id: "$status", total: { $sum: "$amount" }, count: { $sum: 1 } } },
    ]);
    const by = (s: string) => rows.find((r: any) => r._id === s)?.total || 0;
    const organizer = await User.findById(ctx.organizerId).lean();
    const { instantPayoutsOn, walletSummary } = await import("./wallet");
    const instant = await instantPayoutsOn();
    const wallet = instant ? await walletSummary(String(ctx.organizerId)) : null;
    res.json({
      heldKobo: wallet ? wallet.heldKobo : by("pending_verification"),
      readyKobo: wallet ? wallet.availableKobo : by("due"),
      paidKobo: wallet ? wallet.paidKobo : by("settled"),
      isVerified: Boolean((organizer as any)?.isVerified),
      hasBank: Boolean((organizer as any)?.bankDetails?.accountNumber),
      autoSplit: !instant && !(organizer as any)?.manualPayouts && Boolean((organizer as any)?.isVerified && (organizer as any)?.bankDetails?.subaccountCode),
      manualPayouts: Boolean((organizer as any)?.manualPayouts),
      lastRequestedAt: (organizer as any)?.payoutRequestedAt || null,
      instant,
      autoPayouts: instant ? await (await import("./wallet")).autoPayoutsOn() : false,
      processingKobo: wallet?.processingKobo ?? 0,
      settlingKobo: wallet?.settlingKobo ?? 0,
      settlesAt: wallet?.settlesAt ?? null,
      withdrawFeeKobo: wallet?.withdrawFeeKobo ?? 0,
      withdrawals: wallet?.withdrawals ?? [],
      canWithdraw: Boolean(!ctx.user.staffRole || ctx.user.staffRole === "finance" || ctx.user.staffRole === "manager"),
    });
  });

  // ── Instant withdrawal: the whole available balance to the linked bank ──
  // Admin: run one automatic-payout pass now instead of waiting for the timer.
  app.post("/api/admin/payouts/run-auto", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ message: "This area is for platform admins." });
    }
    const { runAutoPayouts, autoPayoutsOn } = await import("./wallet");
    if (!(await autoPayoutsOn())) return res.status(400).json({ message: "Turn on instant payouts and automatic payouts first." });
    res.json(await runAutoPayouts());
  });

  app.post("/api/wallet/withdraw", async (req, res) => {
    const ctx = await requireStaffAccess(req, res);
    if (!ctx) return;
    if (ctx.user.staffRole && ctx.user.staffRole !== "finance" && ctx.user.staffRole !== "manager") {
      return res.status(403).json({ message: "Only the account owner or finance staff can withdraw." });
    }
    const { withdraw, WalletError } = await import("./wallet");
    try {
      const w: any = await withdraw(String(ctx.organizerId), String(ctx.user._id));
      res.json({
        id: String(w._id),
        status: w.status,
        netKobo: w.netKobo,
        feeKobo: w.feeKobo,
        amountKobo: w.amountKobo,
      });
    } catch (err: any) {
      if (err instanceof WalletError) return res.status(err.status).json({ message: err.message });
      console.error("[wallet] withdraw error:", err);
      res.status(500).json({ message: "The withdrawal could not start. Your balance is safe; try again." });
    }
  });

  // Ask the platform to send what is ready. Emails the admins; the transfer
  // itself is done by an admin, who then marks the payouts settled.
  app.post("/api/payouts/request", async (req, res) => {
    const ctx = await requireStaffAccess(req, res);
    if (!ctx) return;
    if (ctx.user.staffRole && ctx.user.staffRole !== "finance" && ctx.user.staffRole !== "manager") {
      return res.status(403).json({ message: "Only the account owner or finance staff can request payouts." });
    }
    const { PayoutModel } = await import("./models");
    const organizer: any = await User.findById(ctx.organizerId).lean();
    if (!organizer?.isVerified) {
      return res.status(400).json({ message: "Verify your identity in Settings first. Payouts are released to verified organizers only." });
    }
    if (!organizer?.bankDetails?.accountNumber) {
      return res.status(400).json({ message: "Add your settlement bank account above first." });
    }
    const due = await PayoutModel.find({ organizerId: String(ctx.organizerId), kind: "organizer_payout", status: "due" }).lean();
    const totalKobo = due.reduce((s: number, p: any) => s + Number(p.amount || 0), 0);
    if (totalKobo <= 0) return res.status(400).json({ message: "Nothing is ready to pay out yet." });
    const last = organizer.payoutRequestedAt ? new Date(organizer.payoutRequestedAt).getTime() : 0;
    if (Date.now() - last < 6 * 60 * 60 * 1000) {
      return res.status(429).json({ message: "Request received already. The team pays out within one business day." });
    }

    const admins = await User.find({ role: "admin" }, { email: 1 }).lean();
    const to = [process.env.PAYOUT_NOTIFY_EMAIL, ...admins.map((a: any) => a.email)].filter(Boolean) as string[];
    if (to.length === 0) {
      console.error("[payouts] Payout request has no recipient: set PAYOUT_NOTIFY_EMAIL or create an admin.");
      return res.status(503).json({ message: "Payout requests are not set up yet. Message the Black Heritage team on WhatsApp." });
    }
    try {
      const { sendPayoutRequestEmail } = await import("./emails");
      await sendPayoutRequestEmail(Array.from(new Set(to)), {
        organizerName: organizer.displayName || organizer.username || "Organizer",
        organizerEmail: organizer.email || "",
        bank: `${organizer.bankDetails.bankName || "Bank"} · ${organizer.bankDetails.accountNumber} · ${organizer.bankDetails.accountName || ""}`,
        totalKobo,
        count: due.length,
      });
    } catch (err: any) {
      console.error("[payouts] request email failed:", err?.message);
      return res.status(502).json({ message: "Could not send the request. Try again in a minute." });
    }
    await User.updateOne({ _id: ctx.organizerId }, { $set: { payoutRequestedAt: new Date() } });
    res.json({ ok: true, totalKobo });
  });

  app.post("/api/payouts/:payoutId/settle", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ message: "Only the platform settles payouts" });
    }
    const { PayoutModel, User } = await import("./models");
    const payout = await PayoutModel.findById(req.params.payoutId);
    if (!payout) return res.status(404).json({ message: "Payout not found" });

    // Enforce: unverified organizers cannot receive payout release
    if (payout.kind === "organizer_payout" && payout.organizerId) {
      const org = await User.findById(payout.organizerId).lean();
      if (!org?.isVerified) {
        return res.status(400).json({
          message: "Payout blocked: organizer identity must be verified before payouts can be settled.",
        });
      }
    }

    payout.status = "settled";
    await payout.save();
    res.json({ ...payout.toObject(), id: String(payout._id) });
  });

  // ── Platform settings (admin): commission rates ──
  app.get("/api/platform/settings", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ message: "This area is for platform admins." });
    }
    res.json(await getPlatformSettings());
  });

  app.patch("/api/platform/settings", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ message: "This area is for platform admins." });
    }
    try {
      const input = platformSettingsSchema.parse(req.body);
      await PlatformSettingModel.updateOne({ key: "platform" }, { $set: { ...input, updatedAt: new Date() } }, { upsert: true });
      res.json(await getPlatformSettings());
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      res.status(500).json({ message: "Could not save settings" });
    }
  });

  // Vendors API
  app.get(api.vendors.list.path, async (req, res) => {
    try {
      const user = req.user as any;
      if (req.isAuthenticated() && req.query.mine === 'true') {
        const all = await storage.getAllVendors();
        return res.json(all.filter((v) => v.ownerId === user._id.toString()));
      }
      const category = typeof req.query.category === 'string' ? req.query.category : undefined;
      const vendors = await storage.getVendors(category);
      res.json(vendors);
    } catch (err) {
      console.error("Vendors error:", err);
      res.status(500).json({ message: "Failed to fetch vendors" });
    }
  });

  app.get(api.vendors.get.path, async (req, res) => {
    try {
      const vendor = await storage.getVendor(req.params.id);
      if (!vendor) {
        return res.status(404).json({ message: "That vendor listing no longer exists." });
      }
      // Draft/unpublished profiles stay private to their owner and admins
      const user = req.user as any;
      const isOwner = req.isAuthenticated() && vendor.ownerId === user._id.toString();
      const isAdmin = req.isAuthenticated() && user.role === 'admin';
      if (vendor.status !== 'published' && !isOwner && !isAdmin) {
        return res.status(404).json({ message: "That vendor listing no longer exists." });
      }
      // Same pretty-link contract as events: a real address-bar navigation
      // (Sec-Fetch-Mode absent or "navigate") 301s to /t/:slug when the
      // profile has one. Fetch clients always get JSON.
      const fetchMode = req.headers["sec-fetch-mode"] as string | undefined;
      const isNavigation = fetchMode === "navigate" || fetchMode === undefined;
      if (isNavigation && (vendor as any).slug) {
        return res.redirect(301, `/t/${(vendor as any).slug}`);
      }
      res.json(vendor);
    } catch (err) {
      console.error("Vendor error:", err);
      res.status(500).json({ message: "We could not load that vendor just now. Try again in a moment." });
    }
  });

  // ── Vendor trust signals: earned proof, not marketing ──
  // memberSince and completedBookings come from real rows. responseHours
  // comes from reply latency in Messages (client-to-owner median, last 30
  // days) and is null until the vendor has actually replied to someone.
  app.get("/api/vendors/:id/trust", async (req, res) => {
    try {
      const vendor = await storage.getVendor(req.params.id);
      if (!vendor) return res.status(404).json({ message: "That vendor listing no longer exists." });

      const vendorId = String(vendor.id);
      const ownerId = vendor.ownerId ? String(vendor.ownerId) : null;

      // Client-paid event bookings that mention this vendor in their table
      // note are the closest thing to completed vendor jobs today.
      let completed = 0;
      if (ownerId) {
        const events = (await storage.getEvents()) as any[];
        const own = new Set(
          events.filter((e) => String(e.organizerId || "") === ownerId).map((e) => String(e.id)),
        );
        if (own.size > 0) {
          const { BookingModel } = await import("./models");
          const paid = await BookingModel.find({ status: "paid" }).lean();
          completed = paid.filter((b: any) =>
            own.has(String(b.eventId)),
          ).length;
        }
      }

      // Median reply time over the vendor's last 30 days of client messages.
      let responseHours: number | null = null;
      if (ownerId && mongoose.connection.readyState === 1) {
        const { MessageModel } = await import("./models");
        const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const convos = await MessageModel.find({ vendorId: vendorId, createdAt: { $gte: since } })
          .select("conversationId senderId createdAt")
          .limit(500)
          .lean();
        if (convos.length > 0) {
          const byConvo = new Map<string, any[]>();
          for (const m of convos) {
            const arr = byConvo.get(m.conversationId) || [];
            arr.push(m);
            byConvo.set(m.conversationId, arr);
          }
          const gaps: number[] = [];
          for (const msgs of Array.from(byConvo.values())) {
            msgs.sort((a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
            for (let i = 1; i < msgs.length; i++) {
              const prev = msgs[i - 1];
              const cur = msgs[i];
              if (prev.senderId !== ownerId && cur.senderId === ownerId) {
                gaps.push(
                  (new Date(cur.createdAt).getTime() - new Date(prev.createdAt).getTime()) / 3600000,
                );
              }
            }
          }
          if (gaps.length > 0) {
            gaps.sort((a, b) => a - b);
            responseHours = Math.round(gaps[Math.floor(gaps.length / 2)] * 10) / 10;
          }
        }
      }

      res.json({
        memberSince: (vendor as any).createdAt || null,
        completedBookings: completed,
        responseHours,
      });
    } catch (err) {
      console.error("Vendor trust error:", err);
      res.status(500).json({ message: "Could not load trust signals" });
    }
  });

  // Slug lookup, before /api/vendors/:id so "by-slug" is never read as an
  // id. Retired slugs (aliases) resolve too, so old links never break.
  app.get("/api/vendors/by-slug/:slug", async (req, res) => {
    try {
      const { VendorModel } = await import("./models");
      const key = String(req.params.slug).toLowerCase();
      const doc = await VendorModel.findOne({ slug: key }).lean()
        || await VendorModel.findOne({ slugAliases: key }).lean();
      if (!doc) return res.status(404).json({ message: "That vendor listing no longer exists." });
      if (doc.status !== "published") return res.status(404).json({ message: "That vendor listing no longer exists." });
      res.json(mapVendor(doc));
    } catch (err) {
      console.error("Vendor slug lookup error:", err);
      res.status(500).json({ message: "We could not load that vendor just now. Try again in a moment." });
    }
  });

  // ── Profile link & look: the vendor's share address, theme, and brand ──
  // One endpoint because vendors own the whole surface (no team roles like
  // events have). Empty slug returns to the auto slug from the name.
  app.patch("/api/vendors/:id/link", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    try {
      const vendor = await storage.getVendor(req.params.id);
      if (!vendor) return res.status(404).json({ message: "That vendor listing no longer exists." });
      const me = req.user as any;
      if (me.role !== "admin" && vendor.ownerId !== me._id.toString()) {
        return res.status(403).json({ message: "You can only edit your own profile link" });
      }
      const raw = typeof req.body?.slug === "string" ? req.body.slug.toLowerCase().trim() : "";
      if (raw && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(raw)) {
        return res.status(400).json({ message: "Lowercase letters, numbers, and dashes only" });
      }
      const next = raw || slugify(String(vendor.businessName || "vendor"));
      const { VendorModel } = await import("./models");
      let final = next;
      for (let n = 2; n < 50; n++) {
        const clash = await VendorModel.findOne({ slug: final, _id: { $ne: (vendor as any)._id } }).lean();
        if (!clash) break;
        final = `${next}-${n}`;
      }
      // Retire the old address as an alias so printed QR codes and shared
      // links keep resolving forever. Mirrors the event link behavior.
      const oldSlug = (vendor as any).slug;
      const aliases = new Set<string>(((vendor as any).slugAliases || []).map((s: string) => String(s).toLowerCase()));
      if (oldSlug && oldSlug !== final) {
        aliases.add(oldSlug);
        aliases.delete(final);
        await VendorModel.updateOne({ _id: (vendor as any)._id }, { $set: { slugAliases: Array.from(aliases) } });
      }
      const updated = await storage.updateVendor(vendor.id, { slug: final } as any);
      res.json(updated);
    } catch (err) {
      console.error("Vendor link update error:", err);
      res.status(500).json({ message: "Could not save the profile link" });
    }
  });

  app.patch("/api/vendors/:id/look", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    try {
      const vendor = await storage.getVendor(req.params.id);
      if (!vendor) return res.status(404).json({ message: "That vendor listing no longer exists." });
      const me = req.user as any;
      if (me.role !== "admin" && vendor.ownerId !== me._id.toString()) {
        return res.status(403).json({ message: "You can only edit your own profile look" });
      }
      const body = (req.body || {}) as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      if (body.theme !== undefined) {
        const t = body.theme;
        if (t !== null && t !== "midnight-gold" && t !== "ivory-editorial" && t !== "sunset-poster") {
          return res.status(400).json({ message: "Unknown theme" });
        }
        patch.theme = t;
      }
      if (body.branding !== undefined) {
        const b = brandingSchema.parse(body.branding);
        const cleaned = {
          displayName: b.displayName || undefined,
          logoUrl: b.logoUrl || undefined,
          accentHex: b.accentHex || undefined,
        };
        patch.branding = cleaned.displayName || cleaned.logoUrl || cleaned.accentHex ? cleaned : null;
      }
      if (Object.keys(patch).length === 0) {
        return res.status(400).json({ message: "Nothing to update" });
      }
      const updated = await storage.updateVendor(vendor.id, patch as any);
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("Vendor look update error:", err);
      res.status(500).json({ message: "Could not save the look" });
    }
  });

  app.post(api.vendors.create.path, async (req, res) => {
    // Any signed-in user can list themselves as a vendor - the Auth page
    // registers vendor-intent users with the plain "user" role (the User
    // model has no "vendor" role; ownership lives on the vendor document).
    if (!req.isAuthenticated()) {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }
    try {
      const input = api.vendors.create.input.parse(req.body);
      const vendor = await storage.createVendor({
        ...input,
        ownerId: (req.user as any)._id.toString(),
      });
      res.status(201).json(vendor);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      // Mongoose schema validation (e.g. an empty required bio). Without
      // this, a careless empty-form submit escapes as an unhandled rejection.
      if (respondMongooseValidation(err, res)) return;
      throw err;
    }
  });

  app.patch(api.vendors.update.path, async (req, res) => {
    // Any signed-in user can edit their own vendor profile (vendor profiles
    // are user-owned; there is no "vendor" role).
    if (!req.isAuthenticated()) {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }
    const vendor = await storage.getVendor(req.params.id);
    if (!vendor) return res.status(404).json({ message: "We could not find that." });

    if ((req.user as any).role !== 'admin' && vendor.ownerId !== (req.user as any)._id.toString()) {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }

    try {
      const input = api.vendors.update.input.parse(req.body);
      const updated = await storage.updateVendor(vendor.id, input);
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      // Same guard as create: required-field failures must read as friendly
      // 400s, never as escaped rejections.
      if (respondMongooseValidation(err, res)) return;
      throw err;
    }
  });

  // ── Portfolio uploads ──
  // Any signed-in user can upload (vendor profiles are user-owned, no vendor role).
  app.post("/api/uploads/portfolio", (req, res) => {
    if (!req.isAuthenticated()) {
      return res.status(403).json({ message: "Sign in to upload" });
    }
    portfolioUpload.single("file")(req, res, (err: any) => {
      if (err) {
        const isKnown =
          err.code === "LIMIT_FILE_SIZE" ||
          (err instanceof Error && /only images/i.test(err.message));
        return res.status(400).json({
          message: isKnown
            ? err.code === "LIMIT_FILE_SIZE"
              ? "File is too large. Maximum is 50 MB."
              : err.message
            : "Upload failed. Try a different file.",
        });
      }
      if (!req.file) {
        return res.status(400).json({ message: "Choose a file to upload" });
      }
      optimizeImage(req.file.buffer, req.file.originalname, req.file.mimetype)
        .then((img) => saveUpload(img.buffer, img.originalName, img.mime))
        .then(({ url, backend }) => {
          res.status(201).json({
            url,
            kind: req.file!.mimetype.startsWith("video/") ? "video" : "image",
            storage: backend,
          });
        })
        .catch((uploadErr) => {
          console.error("Upload to media storage failed:", uploadErr);
          res.status(502).json({ message: "Upload failed. Try again in a moment." });
        });
    });
  });

  // ── Messaging ──
  // Inboxes are per signed-in user; conversations are keyed user-to-user.
  app.get("/api/messages/conversations", async (req, res) => {
    if (!req.isAuthenticated()) {
      return res.status(401).json({ message: "Sign in to see your messages" });
    }
    try {
      const me = (req.user as any)._id.toString();
      const conversations = await storage.getConversations(me);
      const withNames = await Promise.all(
        conversations.map(async (c: any) => {
          const other = await storage.getUser(c.otherUserId);
          return {
            ...c,
            otherUsername: other?.username || "Deleted account",
            vendorTitle: c.vendorId ? (await storage.getVendor(c.vendorId))?.businessName || null : null,
          };
        }),
      );
      res.json(withNames);
    } catch (err) {
      console.error("Conversations error:", err);
      res.status(500).json({ message: "Could not load conversations" });
    }
  });

  app.get("/api/messages/unread/count", async (req, res) => {
    if (!req.isAuthenticated()) {
      return res.json({ count: 0 });
    }
    try {
      const count = await storage.getUnreadCount((req.user as any)._id.toString());
      res.json({ count });
    } catch (err) {
      res.json({ count: 0 });
    }
  });

  // Live message stream. Registered before /api/messages/:userId so "stream"
  // is not parsed as a user id. The frame payload is deliberately thin: the
  // client reacts by re-reading through the normal authenticated endpoints.
  app.get("/api/messages/stream", (req, res) => {
    if (!req.isAuthenticated()) {
      return res.status(401).json({ message: "Sign in to see your messages" });
    }
    const me = (req.user as any)._id.toString();
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    // nginx buffers proxied responses by default, which would sit on every
    // frame until the buffer filled. X-Accel-Buffering turns that off.
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof (res as any).flushHeaders === "function") (res as any).flushHeaders();
    // Ask the browser to retry quickly if the connection drops.
    res.write("retry: 2000\n\n");

    const unsubscribe = subscribeToStream(me, res);
    res.on("close", unsubscribe);
  });

  app.get("/api/messages/:userId", async (req, res) => {
    if (!req.isAuthenticated()) {
      return res.status(401).json({ message: "Sign in to see your messages" });
    }
    try {
      const me = (req.user as any)._id.toString();
      const other = await storage.getUser(req.params.userId);
      if (!other) {
        return res.status(404).json({ message: "That account no longer exists" });
      }
      const messages = await storage.getMessages(me, req.params.userId);
      const hadUnread = messages.some((m: any) => m.recipientId === me && !m.readAt);
      await storage.markConversationRead(me, req.params.userId);
      // Tell the sender their message was seen, and clear this user's badge
      // on their other tabs immediately.
      if (hadUnread) {
        publishToUser(req.params.userId, "message:read", { byUserId: me });
        publishToUser(me, "messages:changed", { reason: "read" });
      }
      res.json({
        messages,
        other: {
          id: other._id.toString(),
          username: other.username,
        },
      });
    } catch (err) {
      console.error("Messages error:", err);
      res.status(500).json({ message: "Could not load messages" });
    }
  });

  app.post("/api/messages", async (req, res) => {
    if (!req.isAuthenticated()) {
      return res.status(401).json({ message: "Sign in to send messages" });
    }
    const recipient = await storage.getUser(req.body.recipientId);
    if (!recipient) {
      return res.status(404).json({ message: "Recipient not found" });
    }
    if (recipient._id.toString() === (req.user as any)._id.toString()) {
      return res.status(400).json({ message: "You cannot message yourself" });
    }
    try {
      const input = insertMessageSchema.parse({
        vendorId: req.body.vendorId,
        body: req.body.body,
      });
      const me = (req.user as any)._id.toString();
      const message = await storage.sendMessage(me, {
        recipientId: recipient._id.toString(),
        vendorId: input.vendorId,
        body: input.body,
      });
      // Recipient: a new message landed. Sender: their other tabs (and the
      // inbox list) need to show the new conversation.
      publishToUser(recipient._id.toString(), "message:new", { fromUserId: me });
      publishToUser(me, "messages:changed", { reason: "sent" });
      res.status(201).json(message);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      console.error("Send message error:", err);
      res.status(500).json({ message: "Message could not be sent" });
    }
  });

  // Payments API
  app.post(api.payments.createIntent.path, async (req, res) => {
    if (!req.isAuthenticated()) {
       return res.status(401).json({ message: "Sign in to continue." });
    }
    
    if (!stripe) {
      return res.status(503).json({ message: "Card payments are not configured" });
    }

    const { amount } = req.body;
    try {
      const paymentIntent = await stripe.paymentIntents.create({
        amount: Math.round(amount), // ensure integer
        currency: "usd",
        automatic_payment_methods: {
          enabled: true,
        },
      });
      res.json({ clientSecret: paymentIntent.client_secret });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete(api.events.update.path, async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role === 'user') {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }
    const event = await storage.getEvent(req.params.id);
    if (!event) return res.status(404).json({ message: "We could not find that." });
    
    if ((req.user as any).role !== 'admin' && event.organizerId !== (req.user as any)._id.toString()) {
      return res.status(403).json({ message: "You do not have access to this. Sign in with the right account, or ask the organizer to add you." });
    }

    try {
      // Paid tickets mean other people's money. Deleting the row would leave
      // buyers holding tickets for nothing and orphan the payout ledger, so an
      // event with paid sales is never hard-deleted: organizers refund or
      // unpublish; an admin archives it (hidden, records kept).
      const { BookingModel } = await import("./models");
      const paid = await BookingModel.find({ eventId: event.id, status: "paid" }).select("quantity totalAmount").lean();
      if (paid.length > 0) {
        const tickets = paid.reduce((n: number, b: any) => n + Number(b.quantity || 0), 0);
        const kobo = paid.reduce((n: number, b: any) => n + Number(b.totalAmount || 0), 0);
        if ((req.user as any).role === "admin") {
          await storage.updateEvent(String(event.id), { status: "unpublished", archivedAt: new Date() } as any);
          return res.json({
            archived: true,
            message: `Archived instead of deleted: ${tickets} paid ticket${tickets === 1 ? "" : "s"} (₦${(kobo / 100).toLocaleString("en-NG")}) keep their records.`,
          });
        }
        return res.status(409).json({
          message: `${tickets} ticket${tickets === 1 ? " has" : "s have"} been paid for (₦${(kobo / 100).toLocaleString("en-NG")}). Refund ${tickets === 1 ? "it" : "them"} in Bookings first, or unpublish the event to hide it.`,
        });
      }
      await storage.deleteEvent(event.id);
      res.status(204).end();
    } catch (err) {
      res.status(500).json({ message: "Failed to delete event" });
    }
  });

  // Boot the API without the demo top-up: SKIP_SEED=true. The seed is
  // idempotent but it does rewrite demo themes, branding and platform
  // settings, so anyone pointing a dev server at a live database needs a way
  // to skip it. Default unchanged: seed on boot.
  if (process.env.SKIP_SEED !== "true") await seedPlatform();

  // ── Account settings: every signed-in user can edit their own profile ──
  app.patch("/api/account/profile", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    const body = (req.body || {}) as Record<string, unknown>;
    const update: Record<string, unknown> = {};

    if (typeof body.displayName === "string") {
      const v = body.displayName.trim().slice(0, 80);
      update.displayName = v || null;
    }
    if (typeof body.bio === "string") {
      update.bio = body.bio.trim().slice(0, 600) || null;
    }
    if (typeof body.avatarUrl === "string") {
      const v = body.avatarUrl.trim();
      if (v && !v.startsWith("/uploads/")) {
        return res.status(400).json({ message: "Avatar must be an uploaded file" });
      }
      update.avatarUrl = v || null;
    }
    if (body.socials !== undefined) {
      const s = body.socials as Record<string, unknown>;
      const clean: Record<string, string> = {};
      for (const key of ["instagram", "twitter", "whatsapp", "website"] as const) {
        if (typeof s[key] === "string") clean[key] = (s[key] as string).trim().slice(0, 120);
      }
      update.socials = clean;
    }
    if (Object.keys(update).length === 0) {
      return res.status(400).json({ message: "Nothing to update" });
    }

    const updated = await User.findByIdAndUpdate(user._id, { $set: update }, { new: true }).lean();
    if (!updated) return res.status(404).json({ message: "That account no longer exists." });
    res.json(safeUserShape(updated));
  });

  // ── Nigerian banks for settlement selection ──
  // Paystack's own list is the source of truth: a bank code it does not know
  // cannot be resolved or paid (a hand-kept list had Moniepoint as 100004, a
  // NIBSS code Paystack rejects). Popular banks lead; cached for 12 hours.
  const POPULAR_BANKS = ["058", "044", "057", "011", "033", "999992", "50515", "999991", "50211", "070", "214", "035", "232", "221"];
  const FALLBACK_BANKS = [
    { code: "058", name: "Guaranty Trust Bank (GTBank)" },
    { code: "044", name: "Access Bank" },
    { code: "057", name: "Zenith Bank" },
    { code: "011", name: "First Bank of Nigeria" },
    { code: "033", name: "United Bank for Africa (UBA)" },
    { code: "999992", name: "OPay" },
    { code: "50515", name: "Moniepoint MFB" },
    { code: "999991", name: "PalmPay" },
    { code: "50211", name: "Kuda Bank" },
    { code: "070", name: "Fidelity Bank" },
    { code: "214", name: "First City Monument Bank (FCMB)" },
    { code: "035", name: "Wema Bank" },
    { code: "232", name: "Sterling Bank" },
    { code: "221", name: "Stanbic IBTC Bank" },
    { code: "032", name: "Union Bank of Nigeria" },
    { code: "101", name: "Providus Bank" },
    { code: "082", name: "Keystone Bank" },
    { code: "076", name: "Polaris Bank" },
  ];
  let bankCache: { at: number; banks: { code: string; name: string }[] } | null = null;
  app.get("/api/banks", async (_req, res) => {
    if (bankCache && Date.now() - bankCache.at < 12 * 60 * 60 * 1000) return res.json(bankCache.banks);
    try {
      if (!isPaystackConfigured()) throw new Error("no gateway");
      const { secretKey } = await import("./paystack");
      const r = await fetch("https://api.paystack.co/bank?country=nigeria&perPage=200&use_cursor=false", {
        headers: { Authorization: `Bearer ${secretKey()}` },
      });
      const body: any = await r.json();
      if (!r.ok || !Array.isArray(body?.data)) throw new Error(body?.message || "bank list failed");
      const seen = new Set<string>();
      const all: { code: string; name: string }[] = [];
      for (const b of body.data) {
        const code = String(b.code || "");
        if (!code || b.active === false || b.currency !== "NGN" || seen.has(code)) continue;
        seen.add(code);
        all.push({ code, name: String(b.name) });
      }
      const rank = (c: string) => { const i = POPULAR_BANKS.indexOf(c); return i < 0 ? 999 : i; };
      all.sort((x, y) => rank(x.code) - rank(y.code) || x.name.localeCompare(y.name));
      bankCache = { at: Date.now(), banks: all };
      res.json(all);
    } catch {
      res.json(FALLBACK_BANKS);
    }
  });

  // ── Account name resolution: verify account number with bank via Paystack ──
  app.get("/api/account/bank/resolve", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const accountNumber = String(req.query.accountNumber || "").trim();
    const bankCode = String(req.query.bankCode || "").trim();

    if (!/^\d{10}$/.test(accountNumber)) {
      return res.status(400).json({ message: "Enter a valid 10-digit Nigerian NUBAN account number." });
    }
    if (!bankCode) {
      return res.status(400).json({ message: "Select a bank first." });
    }

    if (isPaystackConfigured()) {
      try {
        const { resolveAccountNumber } = await import("./paystack");
        const resolved = await resolveAccountNumber({ accountNumber, bankCode });
        return res.json(resolved);
      } catch (err: any) {
        return res.status(400).json({
          message: err.message || "Could not resolve bank account details with the provider.",
        });
      }
    }

    // Dev / simulated fallback: derive clean mock name
    const user = req.user as any;
    const fallbackName = (user.displayName || user.username || "Organizer").toUpperCase();
    return res.json({
      accountNumber,
      accountName: fallbackName,
      simulated: true,
    });
  });

  // ── Payout bank settings: organizers link Nigerian NUBAN accounts for T+1 payouts ──
  app.patch("/api/account/bank", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    const { accountNumber, bankCode, bankName, accountName } = req.body || {};

    if (!accountNumber || typeof accountNumber !== "string" || !/^\d{10}$/.test(accountNumber.trim())) {
      return res.status(400).json({ message: "Enter a valid 10-digit Nigerian NUBAN account number." });
    }
    if (!bankCode || typeof bankCode !== "string") {
      return res.status(400).json({ message: "Select your settlement bank." });
    }
    if (!accountName || typeof accountName !== "string" || !accountName.trim()) {
      return res.status(400).json({ message: "Provide the verified account holder name." });
    }

    const cleanAccount = accountNumber.trim();
    const cleanCode = bankCode.trim();
    const cleanBankName = (bankName || "Bank").trim();
    const cleanName = accountName.trim().slice(0, 100);

    let subaccountCode: string | null = user.bankDetails?.subaccountCode || null;
    let recipientCode: string | null = user.bankDetails?.recipientCode || null;

    if (isPaystackConfigured()) {
      try {
        const { createTransferRecipient, createSubaccount, updateSubaccount } = await import("./paystack");
        // Create transfer recipient for direct payouts
        const recip = await createTransferRecipient({
          name: cleanName,
          accountNumber: cleanAccount,
          bankCode: cleanCode,
        }).catch((err: any) => {
          console.warn("Paystack transfer recipient notice:", err.message);
          return null;
        });
        if (recip?.recipientCode) recipientCode = recip.recipientCode;

        // Fetch platform settings for commission rate
        const settings = await PlatformSettingModel.findOne({ key: "platform" }).lean();
        const feePercentage = (settings?.ticketCommissionBps ?? 600) / 100;

        // Create or update subaccount for automated split settlements
        const existingSub = user.bankDetails?.subaccountCode;
        const isRealSub = existingSub && !existingSub.startsWith("ACCT_SIM_") && !existingSub.startsWith("ACCT_DEMO_");

        let subResult: { subaccountCode: string } | null = null;
        if (isRealSub) {
          subResult = await updateSubaccount(existingSub, {
            businessName: user.displayName || user.username || cleanName,
            settlementBank: cleanCode,
            accountNumber: cleanAccount,
            percentageCharge: feePercentage,
            description: `BlackHeritage Organizer Settlement: ${cleanName}`,
          }).catch((err: any) => {
            console.warn("Paystack subaccount update notice, will attempt create:", err.message);
            return null;
          });
        }

        if (!subResult?.subaccountCode) {
          subResult = await createSubaccount({
            businessName: user.displayName || user.username || cleanName,
            settlementBank: cleanCode,
            accountNumber: cleanAccount,
            percentageCharge: feePercentage,
            description: `BlackHeritage Organizer Settlement: ${cleanName}`,
          }).catch((err: any) => {
            console.warn("Paystack subaccount create notice:", err.message);
            return null;
          });
        }

        if (subResult?.subaccountCode) subaccountCode = subResult.subaccountCode;
      } catch (gatewayErr: any) {
        console.warn("Gateway bank integration notice:", gatewayErr?.message);
      }
    } else {
      // In dev/simulated mode, generate synthetic codes so workflow tests complete end-to-end
      if (!subaccountCode) subaccountCode = `ACCT_SIM_${cleanCode}_${cleanAccount.slice(-4)}`;
      if (!recipientCode) recipientCode = `RCP_SIM_${cleanCode}_${cleanAccount.slice(-4)}`;
    }

    const bankDetails = {
      accountNumber: cleanAccount,
      bankCode: cleanCode,
      bankName: cleanBankName,
      accountName: cleanName,
      subaccountCode,
      recipientCode,
      updatedAt: new Date(),
    };

    const updated = await User.findByIdAndUpdate(
      user._id,
      { $set: { bankDetails } },
      { new: true },
    ).lean();

    if (!updated) return res.status(404).json({ message: "Account not found." });

    // If organizer is already verified, update any pending organizer payouts with their new recipient code
    if (updated.isVerified && recipientCode) {
      const { PayoutModel } = await import("./models");
      await PayoutModel.updateMany(
        { organizerId: String(user._id), kind: "organizer_payout", status: "due", recipientId: null },
        { $set: { recipientId: recipientCode } }
      ).catch(() => {});
    }

    res.json(safeUserShape(updated));
  });

  // ── Organizer identity & business verification (KYC) ──
  app.post("/api/account/verification", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    const { businessName, bvnLast4, cacNumber, idType, idNumber, phone } = req.body || {};

    if (!businessName || typeof businessName !== "string" || !businessName.trim()) {
      return res.status(400).json({ message: "Provide your registered business or legal name." });
    }
    if (!phone || typeof phone !== "string" || !phone.trim()) {
      return res.status(400).json({ message: "Provide a valid Nigerian contact phone number." });
    }
    if (!cacNumber && !idNumber && !bvnLast4) {
      return res.status(400).json({
        message: "Provide at least one verification credential (CAC RC/BN number, National ID/NIN, or last 4 digits of BVN).",
      });
    }

    const verificationDetails = {
      businessName: businessName.trim().slice(0, 120),
      bvnLast4: bvnLast4 ? String(bvnLast4).trim().slice(-4) : undefined,
      cacNumber: cacNumber ? String(cacNumber).trim().slice(0, 50) : undefined,
      idType: idType ? String(idType).trim().slice(0, 30) : "NIN",
      idNumber: idNumber ? String(idNumber).trim().slice(0, 50) : undefined,
      phone: phone.trim().slice(0, 25),
      submittedAt: new Date(),
    };

    // In demo mode or if user is admin, auto-verify for smooth evaluation
    const isAutoVerified = Boolean(user.isDemo || user.role === "admin");
    const update: any = {
      verificationDetails,
      verificationStatus: isAutoVerified ? "verified" : "pending",
      isVerified: isAutoVerified ? true : Boolean(user.isVerified),
    };
    if (isAutoVerified) {
      update.verifiedAt = new Date();
    }

    const updated = await User.findByIdAndUpdate(user._id, { $set: update }, { new: true }).lean();
    if (!updated) return res.status(404).json({ message: "Account not found." });

    // Tell the team a review is waiting: a pending submission nobody sees is
    // an organizer who never gets paid. Fire and forget.
    if (!isAutoVerified) {
      (async () => {
        const admins = await User.find({ role: "admin" }, { email: 1 }).lean();
        const to = Array.from(new Set([process.env.PAYOUT_NOTIFY_EMAIL, ...admins.map((a: any) => a.email)].filter(Boolean))) as string[];
        if (to.length === 0) return console.warn("[verification] No PAYOUT_NOTIFY_EMAIL or admin to notify.");
        const { sendTeamNoticeEmail } = await import("./emails");
        await sendTeamNoticeEmail(to, `Verify organizer: ${verificationDetails.businessName}`, [
          `${user.displayName || user.username} (${user.email || "no email"}) submitted verification.`,
          `Business: ${verificationDetails.businessName} · Phone: ${verificationDetails.phone}`,
          `CAC: ${verificationDetails.cacNumber || "-"} · ${verificationDetails.idType}: ${verificationDetails.idNumber || "-"} · BVN last 4: ${verificationDetails.bvnLast4 || "-"}`,
          "Approve or reject it under Verifications.",
        ]);
      })().catch((err) => console.error("[verification] notify failed:", err?.message));
    }

    // If auto-verified, unlock any pending organizer payouts that were held for verification
    if (isAutoVerified) {
      const { PayoutModel } = await import("./models");
      await PayoutModel.updateMany(
        { organizerId: String(user._id), kind: "organizer_payout", status: "pending_verification" },
        { $set: { status: "due", note: "Identity verified: payout ready for settlement" } }
      ).catch(() => {});
    }

    res.json(safeUserShape(updated));
  });

  // ── Admin: approve or reject organizer verification ──
  app.patch("/api/admin/organizers/:id/verify", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ message: "Only platform administrators can verify organizers." });
    }
    const { verified, notes } = req.body || {};
    const orgId = req.params.id;

    const org = await User.findById(orgId);
    if (!org) return res.status(404).json({ message: "Organizer not found." });

    org.isVerified = Boolean(verified);
    org.verificationStatus = verified ? "verified" : "rejected";
    org.verifiedAt = verified ? new Date() : null;
    if (notes && org.verificationDetails) {
      (org.verificationDetails as any).notes = String(notes).trim();
    }
    await org.save();

    // Release any held payouts if approved
    if (verified) {
      const { PayoutModel } = await import("./models");
      await PayoutModel.updateMany(
        { organizerId: String(orgId), kind: "organizer_payout", status: "pending_verification" },
        { $set: { status: "due", note: "Identity verified: payout ready for settlement" } }
      ).catch(() => {});
    }

    res.json(safeUserShape(org.toObject()));
  });

  // -- Close an account --
  // Deliberately not a hard delete. Money, tickets and door lists have to
  // survive a person leaving: the attendee still holds a ticket, the
  // organizer still owes (or is owed) a payout, and a refund dispute months
  // later needs the row. So the account becomes a tombstone: every personal
  // field scrubbed, sign-in refused, public identity removed, while the
  // transactions stay intact. The email is freed so someone can sign up again.
  app.delete("/api/account", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    const userId = user._id.toString();

    const typed = String((req.body || {}).confirm || "").trim().toUpperCase();
    if (typed !== "DELETE") {
      return res.status(400).json({ message: "Type DELETE to confirm you want to close your account." });
    }

    try {
      const { EventModel, VendorModel, OrganizerFollowerModel } = await import("./models");
      const cutoff = Date.now() - 6 * 60 * 60 * 1000;

      // Upcoming published events hold other people's money. Closing the
      // account under them would strand ticket buyers, so those go first.
      const upcoming = await EventModel.find({
        organizerId: userId,
        status: "published",
        date: { $gte: new Date(cutoff) },
      })
        .select("title date")
        .lean();
      if (upcoming.length > 0) {
        return res.status(409).json({
          message: `You still have ${upcoming.length} upcoming published event${upcoming.length === 1 ? "" : "s"}. Unpublish ${upcoming.length === 1 ? "it" : "them"} first so nobody is left holding a ticket for a show that disappears.`,
          events: upcoming.map((e: any) => e.title),
        });
      }

      // Money the platform still owes this organizer must reach them before
      // the account (and its bank details) are scrubbed.
      const { PayoutModel } = await import("./models");
      const owed = await PayoutModel.find({
        organizerId: userId,
        kind: "organizer_payout",
        status: { $in: ["due", "pending_verification"] },
      }).select("amount").lean();
      const owedKobo = owed.reduce((n: number, p: any) => n + Number(p.amount || 0), 0);
      if (owedKobo > 0) {
        return res.status(409).json({
          message: `₦${(owedKobo / 100).toLocaleString("en-NG")} from your ticket sales has not been paid out yet. Request your payout in Settings (or message the team) before closing the account.`,
        });
      }

      // Staff accounts belong to the people using them, not to the account
      // being closed: hand them back rather than deleting anyone's login.
      const staff = await User.updateMany(
        { teamOwnerId: userId },
        { $set: { teamOwnerId: null } },
      );

      // A vendor listing is a marketplace identity. It leaves the directory;
      // the row stays so past bookings still resolve to someone.
      const vendors = await VendorModel.updateMany(
        { ownerId: userId },
        { $set: { status: "unpublished", ownerId: null } },
      );

      // Follow rows are other people's personal data in both directions:
      // this organizer's audience, and the organizers this account followed.
      const follows = await OrganizerFollowerModel.deleteMany({
        $or: [{ organizerId: userId }, { userId }],
      });

      // Their events stay for attendees, without a public identity attached.
      await EventModel.updateMany(
        { organizerId: userId },
        { $set: { status: "unpublished", organizerName: null, branding: null } },
      );

      const randomPassword = await bcrypt.hash(crypto.randomUUID(), 10);
      await User.updateOne(
        { _id: userId },
        {
          $set: {
            email: `closed+${userId}@blackhevents.invalid`,
            username: `closed-${userId}`,
            displayName: null,
            bio: null,
            phone: null,
            avatarUrl: null,
            logoUrl: null,
            coverUrl: null,
            socials: null,
            googleId: null,
            organizerSlug: null,
            followersCount: 0,
            password: randomPassword,
            deletedAt: new Date(),
          },
        },
      );

      // The account is a tombstone, not gone: tell the team so a later dispute
      // or "where did my organizer go" has a record. Fire and forget.
      (async () => {
        const admins = await User.find({ role: "admin" }, { email: 1 }).lean();
        const to = Array.from(new Set([process.env.PAYOUT_NOTIFY_EMAIL, ...admins.map((a: any) => a.email)].filter(Boolean))) as string[];
        if (to.length === 0) return;
        const { sendTeamNoticeEmail } = await import("./emails");
        await sendTeamNoticeEmail(to, `Account closed: ${user.username}`, [
          `${user.displayName || user.username} (${user.email || "no email"}, ${user.role}) closed their account.`,
          `Account id ${userId}. Events, tickets, bookings and payouts are kept; personal details were removed.`,
          `Staff detached: ${(staff as any).modifiedCount ?? 0}. Talent listings unpublished: ${(vendors as any).modifiedCount ?? 0}.`,
        ]);
      })().catch((err) => console.error("[account] closure notice failed:", err?.message));

      // End the session last so the client can still read this response.
      req.logout(() => {
        res.json({
          ok: true,
          message: "Your account is closed. Tickets you already bought stay valid.",
          detachedStaff: (staff as any).modifiedCount ?? 0,
          vendorsUnlisted: (vendors as any).modifiedCount ?? 0,
          followsRemoved: (follows as any).deletedCount ?? 0,
        });
      });
    } catch (err) {
      console.error("Account deletion failed:", err);
      res.status(500).json({ message: "We could not close your account just now. Try again in a moment." });
    }
  });

  // ── Become an organizer ──
  // Self-serve upgrade for Attendee/Talent accounts. No vetting gate: the
  // trust layer is payment escrow + published event quality, not signup.
  app.patch("/api/account/become-organizer", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const user = req.user as any;
    if (user.role === "organizer" || user.role === "admin") {
      return res.status(400).json({ message: "You are already an organizer." });
    }
    try {
      const updated = await User.findByIdAndUpdate(
        user._id,
        { $set: { role: "organizer" } },
        { new: true },
      ).lean();
      if (!updated) return res.status(404).json({ message: "That account no longer exists." });
      res.json(safeUserShape(updated));
    } catch (err) {
      console.error("Become-organizer failed:", err);
      res.status(500).json({ message: "Could not switch your account. Try again." });
    }
  });

  app.patch("/api/account/password", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to continue." });
    const { currentPassword, newPassword } = req.body as Record<string, string>;
    if (typeof newPassword !== "string" || newPassword.length < 8) {
      return res.status(400).json({ message: "New password must be at least 8 characters" });
    }
    const user = await User.findById((req.user as any)._id);
    if (!user) return res.status(404).json({ message: "That account no longer exists." });
    if (user.password) {
      const ok = await bcrypt.compare(String(currentPassword || ""), user.password);
      if (!ok) return res.status(403).json({ message: "Current password is wrong" });
    }
    user.password = await bcrypt.hash(String(newPassword), 10);
    await user.save();
    res.json({ ok: true });
  });

  // Unsubscribe: one signed token per (follower, event) pair. GET so it works
  // straight from the email client. Sets unsubscribed on the row.
  app.get("/api/organizers/follows/:token/unsubscribe", async (req, res) => {
    const { OrganizerFollowerModel } = await import("./models");
    try {
      const [followerId] = Buffer.from(req.params.token, "base64url").toString("utf8").split(":");
      if (!followerId) throw new Error("bad token");
      await OrganizerFollowerModel.findByIdAndUpdate(followerId, { $set: { unsubscribed: true } });
    } catch {
      // Bad or expired token: still show a calm page, never an error dump.
    }
    const base = process.env.PUBLIC_APP_URL || "http://localhost:5000";
    res.redirect(302, `${base}/unsubscribed`);
  });

  // Marketing unsubscribe: the token is an HMAC of the email, so a link can
  // only ever unsubscribe the address it was sent to. Build links with
  // marketingUnsubscribeUrl() in every promotional email.
  app.get("/api/marketing/unsubscribe/:token", async (req, res) => {
    const { MarketingContactModel } = await import("./models");
    try {
      const [b64, sig] = String(req.params.token).split(".");
      const email = Buffer.from(b64, "base64url").toString("utf8");
      if (sig && sig === marketingSig(email)) {
        await MarketingContactModel.updateOne({ email }, { $set: { unsubscribed: true, unsubscribedAt: new Date() } });
      }
    } catch {
      // Bad token: still show the calm page.
    }
    const base = process.env.PUBLIC_APP_URL || "http://localhost:5000";
    res.redirect(302, `${base}/unsubscribed`);
  });

  // Challenges / open-call alerts. Takes an email or a WhatsApp number, plus
  // what the person does, so a talent call can go to exactly the right people.
  app.post("/api/challenges/notify", async (req, res) => {
    const { MarketingContactModel } = await import("./models");
    const contact = String(req.body?.contact || "").trim();
    const allowed = ["music", "visuals", "stage"];
    const disciplines = (Array.isArray(req.body?.disciplines) ? req.body.disciplines : [])
      .map((d: unknown) => String(d)).filter((d: string) => allowed.includes(d));
    let key: Record<string, string>;
    if (contact.includes("@")) {
      if (!EMAIL_PATTERN.test(contact)) return res.status(400).json({ message: "Check that email address.", field: "contact" });
      key = { email: contact.toLowerCase() };
    } else {
      const digits = contact.replace(/[^\d+]/g, "");
      if (digits.replace(/\D/g, "").length < 10) {
        return res.status(400).json({ message: "Enter an email or a WhatsApp number with at least 10 digits.", field: "contact" });
      }
      key = { phone: digits };
    }
    try {
      await MarketingContactModel.updateOne(
        key,
        {
          $set: { unsubscribed: false, unsubscribedAt: null, consentAt: new Date() },
          $setOnInsert: { source: "challenges", name: (req.user as any)?.username || null },
          $addToSet: { topics: "challenges", disciplines: { $each: disciplines } },
        },
        { upsert: true },
      );
      res.json({ ok: true });
    } catch (err: any) {
      console.error("Challenges notify failed:", err?.message);
      res.status(500).json({ message: "We couldn't save that just now. Try again in a moment." });
    }
  });

  // Admin: the opted-in list as CSV, ready for a campaign tool. Each row
  // carries its own unsubscribe link.
  app.get("/api/admin/marketing/contacts.csv", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    const { MarketingContactModel } = await import("./models");
    const rows: any[] = await MarketingContactModel.find({ unsubscribed: { $ne: true } }).sort({ consentAt: -1 }).lean();
    const cell = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = ["email,phone,name,topics,disciplines,opted_in_at,event_id,unsubscribe_url"].concat(
      rows.map((r) => [
        r.email, r.phone, r.name, (r.topics || []).join(" "), (r.disciplines || []).join(" "),
        new Date(r.consentAt).toISOString(), r.eventId, r.email ? marketingUnsubscribeUrl(r.email) : "",
      ].map(cell).join(",")),
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="blackheritage-subscribers.csv"`);
    res.send(lines.join("\n"));
  });

  app.get("/api/admin/marketing/summary", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    const { MarketingContactModel } = await import("./models");
    const [subscribed, unsubscribed, drops, challenges] = await Promise.all([
      MarketingContactModel.countDocuments({ unsubscribed: { $ne: true } }),
      MarketingContactModel.countDocuments({ unsubscribed: true }),
      MarketingContactModel.countDocuments({ unsubscribed: { $ne: true }, topics: "drops" }),
      MarketingContactModel.countDocuments({ unsubscribed: { $ne: true }, topics: "challenges" }),
    ]);
    res.json({ subscribed, unsubscribed, drops, challenges });
  });

  // ── Vendor ratings: sign-in required, one review per user per vendor ──
  app.get("/api/vendors/:id/ratings", async (req, res) => {
    const { VendorRatingModel } = await import("./models");
    const [agg] = await VendorRatingModel.aggregate([
      { $match: { vendorId: String(req.params.id) } },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          average: { $avg: "$stars" },
        },
      },
    ]);
    const recent = await VendorRatingModel.find({ vendorId: String(req.params.id) })
      .sort({ createdAt: -1 })
      .limit(5)
      .lean();
    res.json({
      count: agg?.count || 0,
      average: agg ? Math.round(agg.average * 10) / 10 : null,
      recent: recent.map((r: any) => ({
        id: String(r._id),
        name: r.reviewerName,
        stars: r.stars,
        comment: r.comment,
        createdAt: r.createdAt,
      })),
    });
  });

  app.post("/api/vendors/:id/ratings", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in to leave a review" });
    const user = req.user as any;
    const stars = Number(req.body?.stars);
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
      return res.status(400).json({ message: "Pick 1 to 5 stars" });
    }
    const comment = typeof req.body?.comment === "string" ? req.body.comment.trim().slice(0, 500) : null;
    const { VendorRatingModel, VendorModel } = await import("./models");
    const vendor = await VendorModel.findById(req.params.id).lean();
    if (!vendor) return res.status(404).json({ message: "That vendor listing no longer exists." });
    if ((vendor as any).ownerId === user._id.toString()) {
      return res.status(403).json({ message: "You cannot review your own shop" });
    }
    try {
      const review = await VendorRatingModel.create({
        vendorId: String(req.params.id),
        reviewerUserId: user._id.toString(),
        reviewerName: user.displayName || user.username,
        stars,
        comment: comment || null,
      });
      res.status(201).json({ id: String(review._id) });
    } catch (err: any) {
      if (err?.code === 11000) {
        return res.status(409).json({ message: "You already reviewed this vendor" });
      }
      if (respondMongooseValidation(err, res)) return;
      throw err;
    }
  });

  // ── Native Sponsorships / Partner Placements ──
  app.get("/api/sponsors/active", async (req, res) => {
    try {
      const { placement } = req.query;
      const filter: any = { active: true };
      if (placement && typeof placement === "string") {
        filter.placement = placement;
      }
      // The spotlight shows one sponsor per placement, so only that one is
      // counted as seen: sponsors get these numbers, they must be honest.
      const sponsors = await NativeSponsorModel.find(filter).sort({ createdAt: -1 }).limit(filter.placement ? 1 : 10).lean();
      if (sponsors.length > 0) {
        NativeSponsorModel.updateMany(
          { _id: { $in: sponsors.map((s: any) => s._id) } },
          { $inc: { impressions: 1 } }
        ).catch((err) => console.error("Error logging sponsor impressions:", err));
      }
      res.json(sponsors.map((s: any) => ({
        id: String(s._id),
        title: s.title,
        sponsorName: s.sponsorName,
        tagline: s.tagline,
        badgeText: s.badgeText,
        imageUrl: s.imageUrl,
        targetUrl: s.targetUrl,
        placement: s.placement,
        clicks: s.clicks || 0,
        impressions: s.impressions || 0,
      })));
    } catch (err: any) {
      console.error("Failed to fetch active sponsors:", err);
      res.status(500).json({ message: "Failed to fetch sponsors" });
    }
  });

  app.post("/api/sponsors/:id/click", async (req, res) => {
    try {
      const updated = await NativeSponsorModel.findByIdAndUpdate(
        req.params.id,
        { $inc: { clicks: 1 } },
        { new: true }
      );
      if (!updated) return res.status(404).json({ message: "Sponsor not found" });
      res.json({ ok: true, clicks: updated.clicks });
    } catch (err: any) {
      res.status(500).json({ message: "Failed to record click" });
    }
  });

  app.get("/api/sponsors", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ message: "This area is for platform admins." });
    }
    const sponsors = await NativeSponsorModel.find().sort({ createdAt: -1 }).lean();
    res.json(sponsors.map((s: any) => ({
      id: String(s._id),
      title: s.title,
      sponsorName: s.sponsorName,
      tagline: s.tagline,
      badgeText: s.badgeText,
      imageUrl: s.imageUrl,
      targetUrl: s.targetUrl,
      placement: s.placement,
      active: s.active,
      clicks: s.clicks || 0,
      impressions: s.impressions || 0,
      createdAt: s.createdAt,
    })));
  });

  app.post("/api/sponsors", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ message: "This area is for platform admins." });
    }
    const { title, sponsorName, tagline, badgeText, imageUrl, targetUrl, placement, active } = req.body;
    if (!title || !sponsorName || !tagline || !imageUrl || !targetUrl) {
      return res.status(400).json({ message: "Missing required sponsor fields" });
    }
    const sponsor = await NativeSponsorModel.create({
      title,
      sponsorName,
      tagline,
      badgeText: badgeText || "Featured Partner",
      imageUrl,
      targetUrl,
      placement: placement || "home_spotlight",
      active: active !== false,
    });
    res.status(201).json({ id: String(sponsor._id) });
  });

  // Edit, pause/resume, or remove a sponsor spot. Counts are never editable.
  app.patch("/api/sponsors/:id", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ message: "This area is for platform admins." });
    }
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Sponsor not found" });
    const patch: Record<string, any> = {};
    for (const k of ["title", "sponsorName", "tagline", "badgeText", "imageUrl", "targetUrl"] as const) {
      if (typeof req.body?.[k] === "string" && req.body[k].trim()) patch[k] = req.body[k].trim().slice(0, 300);
    }
    if (typeof req.body?.active === "boolean") patch.active = req.body.active;
    if (["home_spotlight", "explore_feed", "events_sidebar"].includes(req.body?.placement)) patch.placement = req.body.placement;
    const updated = await NativeSponsorModel.findByIdAndUpdate(req.params.id, { $set: patch }, { new: true });
    if (!updated) return res.status(404).json({ message: "Sponsor not found" });
    res.json({ ok: true });
  });

  app.delete("/api/sponsors/:id", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ message: "This area is for platform admins." });
    }
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Sponsor not found" });
    await NativeSponsorModel.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  });

  // ── Dynamic Sitemap XML ──
  app.get(["/sitemap.xml", "/api/sitemap.xml"], async (_req, res) => {
    try {
      const baseUrl = process.env.PUBLIC_APP_URL || "https://blackhevents.com";
      const { EventModel, VendorModel } = await import("./models");

      const [events, vendors, organizers] = await Promise.all([
        EventModel.find({}).select("slug date updatedAt createdAt").lean(),
        VendorModel.find({ status: "published" }).select("slug updatedAt createdAt").lean(),
        User.find({ organizerSlug: { $exists: true, $ne: null } }).select("organizerSlug createdAt").lean(),
      ]);

      let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
      xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';

      const addUrl = (loc: string, priority: string, changefreq: string, lastmod?: Date | string) => {
        xml += "  <url>\n";
        xml += `    <loc>${baseUrl}${loc}</loc>\n`;
        if (lastmod) {
          try {
            xml += `    <lastmod>${new Date(lastmod).toISOString().split("T")[0]}</lastmod>\n`;
          } catch {}
        }
        xml += `    <changefreq>${changefreq}</changefreq>\n`;
        xml += `    <priority>${priority}</priority>\n`;
        xml += "  </url>\n";
      };

      // Core Static Routes
      addUrl("/", "1.0", "daily");
      addUrl("/events", "0.95", "daily");
      addUrl("/challenges", "0.9", "daily");
      addUrl("/explore", "0.9", "daily");
      addUrl("/vendors", "0.9", "daily");
      addUrl("/organizers", "0.95", "daily");
      addUrl("/auth", "0.3", "monthly");

      // Dynamic Events
      for (const ev of events as any[]) {
        const path = ev.slug ? `/e/${ev.slug}` : `/events/${ev._id}`;
        addUrl(path, "0.8", "daily", ev.updatedAt || ev.createdAt || ev.date);
      }

      // Dynamic Vendors
      for (const v of vendors as any[]) {
        const path = v.slug ? `/t/${v.slug}` : `/talent/${v._id}`;
        addUrl(path, "0.7", "weekly", v.updatedAt || v.createdAt);
      }

      // Dynamic Organizers
      for (const o of organizers as any[]) {
        if (o.organizerSlug) {
          addUrl(`/o/${o.organizerSlug}`, "0.85", "weekly", o.createdAt);
        }
      }

      xml += "</urlset>";

      res.header("Content-Type", "application/xml");
      res.send(xml);
    } catch (err) {
      console.error("Sitemap generation error:", err);
      res.status(500).send("Error generating sitemap");
    }
  });

  // ── The gate-fraud playbook ──
  // Built on demand from server/playbook.ts so there is no stale static PDF.
  app.get("/api/playbook.pdf", async (_req, res) => {
    try {
      const pdf = await playbookPdf();
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${PLAYBOOK_FILENAME}"`);
      res.setHeader("Cache-Control", "public, max-age=3600");
      return res.send(Buffer.from(pdf));
    } catch (err) {
      console.error("Playbook PDF failed:", err);
      return res.status(500).json({ message: "Could not build the playbook. Try again." });
    }
  });

  // ── Organizer Leads & Playbook Downloads (Lead Magnet) ──
  app.post("/api/leads", async (req, res) => {
    try {
      const { name, brandName, whatsapp, email, city, estimatedAttendance, notes } = req.body;
      if (!name || !brandName || !whatsapp || !email) {
        return res.status(400).json({
          error: "Add your name, brand name, WhatsApp number, and email.",
        });
      }
      // The email is how the playbook reaches them, so reject typos here
      // rather than storing a lead nobody can reply to.
      if (!isValidEmail(email)) {
        return res.status(400).json({ error: EMAIL_HINT });
      }

      // Clean phone number (e.g. +234, 080...)
      const cleanedWhatsapp = String(whatsapp).replace(/\s+/g, "").trim();

      const lead = await OrganizerLeadModel.create({
        name: String(name).trim(),
        brandName: String(brandName).trim(),
        whatsapp: cleanedWhatsapp,
        email: String(email).trim().toLowerCase(),
        city: city ? String(city).trim() : "Lagos",
        estimatedAttendance: estimatedAttendance ? String(estimatedAttendance).trim() : "500-1500",
        claimedOffer: true,
        notes: notes ? String(notes).trim() : "",
      });

      // Deliver the playbook: PDF attached, plus a link for the browser copy.
      try {
        if (await isEmailConfigured()) {
          const pdf = await playbookPdf();
          await sendPlaybookEmail(
            { name: lead.name, email: lead.email },
            {
              playbookUrl: `${process.env.PUBLIC_APP_URL || "http://localhost:5000"}/api/playbook.pdf`,
              pdfBase64: Buffer.from(pdf).toString("base64"),
            },
          );
        }
      } catch (mailErr) {
        // The lead is already saved; a failed email must not lose it.
        console.error("Playbook email failed:", mailErr);
      }

      return res.status(201).json({
        success: true,
        message: "Playbook sent to your email.",
        playbookUrl: "/api/playbook.pdf",
        leadId: lead._id,
      });
    } catch (err: any) {
      console.error("Error creating organizer lead:", err);
      return res.status(500).json({ error: "Failed to submit request. Please try again." });
    }
  });

  // ── Admin: List Organizer Leads ──
  app.get("/api/admin/leads", async (req, res) => {
    if (!req.user || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    try {
      const leads = await OrganizerLeadModel.find().sort({ createdAt: -1 }).lean();
      return res.json(leads);
    } catch (err) {
      console.error("Error fetching organizer leads:", err);
      return res.status(500).json({ error: "Failed to load organizer leads." });
    }
  });

  // ── Admin: List Organizers with Verification & Bank Status ──
  app.get("/api/admin/organizers", async (req, res) => {
    if (!req.user || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    try {
      const orgs = await User.find({ role: { $in: ["organizer", "admin"] } })
        .select("-password")
        .sort({ createdAt: -1 })
        .lean();
      return res.json(orgs.map((o: any) => ({ ...o, id: String(o._id) })));
    } catch (err) {
      console.error("Error fetching organizers:", err);
      return res.status(500).json({ error: "Failed to load organizers." });
    }
  });

  // ── Admin: Financial Operations Overview & Telemetry ──
  app.get("/api/admin/financial-overview", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    try {
      const { PayoutModel, PlatformSettingModel, EventModel } = await import("./models");
      const { isTestMode } = await import("./paystack");

      const gmvResult = await BookingModel.aggregate([
        { $match: { status: "paid" } },
        { $group: { _id: null, totalKobo: { $sum: "$totalAmount" }, count: { $sum: 1 }, ticketsCount: { $sum: "$quantity" } } },
      ]);
      const gmv = gmvResult[0] || { totalKobo: 0, count: 0, ticketsCount: 0 };

      const payoutAgg = await PayoutModel.aggregate([
        {
          $group: {
            _id: { kind: "$kind", status: "$status" },
            totalAmount: { $sum: "$amount" },
            count: { $sum: 1 },
          },
        },
      ]);

      let platformFeesKobo = 0;
      let pendingEscrowKobo = 0;
      let settledPayoutsKobo = 0;
      let duePayoutsKobo = 0;

      for (const item of payoutAgg) {
        if (item._id.kind === "platform_fee") {
          platformFeesKobo += item.totalAmount;
        } else if (item._id.kind === "organizer_payout") {
          if (item._id.status === "pending_verification") {
            pendingEscrowKobo += item.totalAmount;
          } else if (item._id.status === "settled") {
            settledPayoutsKobo += item.totalAmount;
          } else if (item._id.status === "due") {
            duePayoutsKobo += item.totalAmount;
          }
        }
      }

      const settings = (await PlatformSettingModel.findOne({ key: "platform" }).lean()) || {
        ticketCommissionBps: 600,
        vendorCommissionBps: 1250,
      };

      const totalEvents = await EventModel.countDocuments();
      const liveEvents = await EventModel.countDocuments({ status: "published" });
      const totalOrganizers = await User.countDocuments({ role: "organizer" });
      const verifiedOrganizers = await User.countDocuments({ role: "organizer", isVerified: true });

      const gateway = activeGateway();
      const gatewayMode = gateway === "paystack" ? (isTestMode() ? "test" : "live") : "simulated";

      // Instant payouts can only send what the Paystack balance holds, so
      // the admin sees that balance beside everything organizers can withdraw.
      let paystackBalanceKobo: number | null = null;
      if (isPaystackConfigured()) {
        try {
          const { getBalanceKobo } = await import("./paystack");
          paystackBalanceKobo = await getBalanceKobo();
        } catch { /* shown as unavailable */ }
      }
      const { isMonnifyConfigured, monnifyBalanceKobo } = await import("./monnify");
      const monnifyConfigured = isMonnifyConfigured();
      let monnifyBalance: number | null = null;
      if (monnifyConfigured) {
        try { monnifyBalance = await monnifyBalanceKobo(); } catch { /* shown as unavailable */ }
      }
      const { WithdrawalModel } = await import("./models");
      const withdrawalsProcessing = await WithdrawalModel.countDocuments({ status: "processing" });
      // The last few withdrawals that did not go through, with Paystack's own
      // reason, so a refusal is diagnosable without server logs.
      const failedDocs = await WithdrawalModel.find({ status: { $in: ["failed", "reversed"] } })
        .sort({ createdAt: -1 }).limit(5).lean();
      const failedOrgs = await User.find({ _id: { $in: failedDocs.map((w: any) => w.organizerId).filter((id: any) => mongoose.Types.ObjectId.isValid(id)) } })
        .select("displayName username").lean();
      const orgName = new Map(failedOrgs.map((u: any) => [String(u._id), u.displayName || u.username]));
      const recentFailedWithdrawals = failedDocs.map((w: any) => ({
        id: String(w._id),
        organizer: orgName.get(String(w.organizerId)) || "Organizer",
        netKobo: w.netKobo,
        status: w.status,
        reason: w.failureReason || "No reason given",
        createdAt: w.createdAt,
      }));

      return res.json({
        gmvKobo: gmv.totalKobo,
        paidOrdersCount: gmv.count,
        ticketsMintedCount: gmv.ticketsCount,
        platformFeesKobo,
        pendingEscrowKobo,
        settledPayoutsKobo,
        duePayoutsKobo,
        settings: {
          ticketCommissionBps: settings.ticketCommissionBps ?? 600,
          vendorCommissionBps: settings.vendorCommissionBps ?? 1250,
          instantPayouts: Boolean((settings as any).instantPayouts),
          sameDayWithdrawals: Boolean((settings as any).sameDayWithdrawals),
          autoPayouts: Boolean((settings as any).autoPayouts),
          payoutProvider: (settings as any).payoutProvider === "monnify" ? "monnify" : "paystack",
          updatedAt: (settings as any).updatedAt || new Date(),
        },
        paystackBalanceKobo,
        monnify: { configured: monnifyConfigured, balanceKobo: monnifyBalance, mode: process.env.MONNIFY_MODE === "live" ? "live" : "sandbox" },
        withdrawalsProcessing,
        recentFailedWithdrawals,
        counts: {
          totalEvents,
          liveEvents,
          totalOrganizers,
          verifiedOrganizers,
        },
        gateway: {
          provider: gateway,
          mode: gatewayMode,
          configured: isPaystackConfigured(),
        },
      });
    } catch (err: any) {
      console.error("Financial overview error:", err);
      return res.status(500).json({ error: "Failed to load financial overview." });
    }
  });

  // ── Admin: Cross-Platform Transactions & Bookings Ledger ──
  app.get("/api/admin/bookings", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    try {
      const { EventModel } = await import("./models");
      const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
      const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
      const limit = Math.min(Number(req.query.limit) || 100, 300);

      const filter: any = {};
      if (status && status !== "all") {
        filter.status = status;
      }
      if (q) {
        filter.$or = [
          { paymentReference: { $regex: q, $options: "i" } },
          { email: { $regex: q, $options: "i" } },
          { name: { $regex: q, $options: "i" } },
          { ticketType: { $regex: q, $options: "i" } },
        ];
      }

      const bookings = await BookingModel.find(filter)
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean();

      const eventIds = Array.from(new Set(bookings.map((b) => String(b.eventId)).filter(Boolean)));
      const events = await EventModel.find({ _id: { $in: eventIds } })
        .select("title slug date organizerName organizerId location")
        .lean();
      const eventMap = new Map(events.map((e) => [String(e._id), e]));

      const enriched = bookings.map((b: any) => ({
        ...b,
        id: String(b._id),
        event: eventMap.get(String(b.eventId)) || null,
      }));

      return res.json(enriched);
    } catch (err: any) {
      console.error("Admin bookings query error:", err);
      return res.status(500).json({ error: "Failed to load bookings." });
    }
  });

  // ── Admin: User Governance ──
  app.get("/api/admin/users", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    try {
      const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
      const role = typeof req.query.role === "string" ? req.query.role.trim() : "";

      const filter: any = {};
      if (role && role !== "all") filter.role = role;
      if (q) {
        filter.$or = [
          { email: { $regex: q, $options: "i" } },
          { username: { $regex: q, $options: "i" } },
          { displayName: { $regex: q, $options: "i" } },
        ];
      }

      const users = await User.find(filter)
        .select("-password")
        .sort({ createdAt: -1 })
        .limit(200)
        .lean();

      return res.json(users.map((u: any) => ({ ...u, id: String(u._id) })));
    } catch (err: any) {
      console.error("Admin users error:", err);
      return res.status(500).json({ error: "Failed to load users." });
    }
  });

  // Per-organizer payout mode. Manual: sales skip the automatic Paystack
  // split and wait in the platform balance; the organizer requests a payout
  // and an admin sends it. Applies to sales made after the change.
  app.patch("/api/admin/users/:id/payout-mode", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    if (typeof req.body?.manual !== "boolean") {
      return res.status(400).json({ message: "Send manual: true or false." });
    }
    try {
      const updated = await User.findByIdAndUpdate(
        req.params.id,
        { $set: { manualPayouts: req.body.manual } },
        { new: true },
      ).select("-password").lean();
      if (!updated) return res.status(404).json({ message: "User not found." });
      return res.json({ ...updated, id: String((updated as any)._id) });
    } catch {
      return res.status(500).json({ message: "Could not change the payout mode." });
    }
  });

  // Per-organizer commission: a percent (0-15) or null for the platform rate.
  app.patch("/api/admin/users/:id/commission", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    const raw = req.body?.percent;
    const percent = raw === null || raw === "" || raw === undefined ? null : Number(raw);
    if (percent !== null && (!Number.isFinite(percent) || percent < 0 || percent > 15)) {
      return res.status(400).json({ message: "Use a rate between 0% and 15%, or the platform default." });
    }
    try {
      const updated = await User.findByIdAndUpdate(
        req.params.id,
        { $set: { commissionBps: percent === null ? null : Math.round(percent * 100) } },
        { new: true },
      ).select("-password").lean();
      if (!updated) return res.status(404).json({ message: "User not found." });
      return res.json({ ...updated, id: String((updated as any)._id) });
    } catch {
      return res.status(500).json({ message: "Could not update the rate." });
    }
  });

  // Per-organizer Founder perk: FOUNDER50, the legacy FOUNDER100, or none.
  // Tickets already waived stay counted, so moving 100 → 50 leaves
  // max(0, 50 - used) fee-free tickets.
  app.patch("/api/admin/users/:id/founder", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    const { FOUNDER_CODE, LEGACY_FOUNDER_CODE } = await import("@shared/founder");
    const voucher = req.body?.voucher ?? null;
    if (voucher !== null && voucher !== FOUNDER_CODE && voucher !== LEGACY_FOUNDER_CODE) {
      return res.status(400).json({ message: "Use FOUNDER50, FOUNDER100 or none." });
    }
    try {
      const updated = await User.findByIdAndUpdate(
        req.params.id,
        { $set: { founderVoucher: voucher } },
        { new: true },
      ).select("-password").lean();
      if (!updated) return res.status(404).json({ message: "User not found." });
      return res.json({ ...updated, id: String((updated as any)._id) });
    } catch {
      return res.status(500).json({ message: "Could not change the Founder perk." });
    }
  });

  app.patch("/api/admin/users/:id/role", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    const { role } = req.body || {};
    if (!["admin", "organizer", "attendee", "vendor"].includes(role)) {
      return res.status(400).json({ message: "Invalid role specified." });
    }
    try {
      const updated = await User.findByIdAndUpdate(
        req.params.id,
        { $set: { role, isAdmin: role === "admin" } },
        { new: true }
      ).select("-password").lean();
      if (!updated) return res.status(404).json({ message: "User not found." });
      return res.json(updated);
    } catch (err: any) {
      return res.status(500).json({ message: "Failed to update user role." });
    }
  });

  // ── Admin: Event Moderation ──
  app.patch("/api/admin/events/:id/featured", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    try {
      const { EventModel } = await import("./models");
      const event = await EventModel.findById(req.params.id);
      if (!event) return res.status(404).json({ message: "Event not found." });
      event.isFeatured = typeof req.body.isFeatured === "boolean" ? req.body.isFeatured : !event.isFeatured;
      await event.save();
      return res.json({ id: String(event._id), isFeatured: event.isFeatured });
    } catch (err: any) {
      return res.status(500).json({ message: "Failed to update featured status." });
    }
  });

  app.patch("/api/admin/events/:id/status", async (req, res) => {
    if (!req.isAuthenticated() || (req.user as any).role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    const { status } = req.body || {};
    if (!["published", "draft", "unpublished", "cancelled"].includes(status)) {
      return res.status(400).json({ message: "Invalid event status." });
    }
    try {
      const { EventModel } = await import("./models");
      const event = await EventModel.findByIdAndUpdate(
        req.params.id,
        { $set: { status } },
        { new: true }
      ).lean();
      if (!event) return res.status(404).json({ message: "Event not found." });
      return res.json({ id: String(event._id), status: (event as any).status });
    } catch (err: any) {
      return res.status(500).json({ message: "Failed to update event status." });
    }
  });

  return httpServer;
}

// Small shape shared by /api/auth/user and the account PATCH so the client
// cache stays consistent whichever endpoint answered last.
function safeUserShape(user: any) {
  const { password, resetTokenHash, resetTokenExpires, ...rest } = user;
  return rest;
}

// ── Follower ticket-drop blast ──
// Called once when an event first goes published. Reads the follower list,
// builds one unsubscribe URL per follower, and sends through Resend.
// Errors are logged, never thrown: a bad address must not kill the batch.
async function notifyFollowersOfDrop(event: any): Promise<void> {
  if (!process.env.RESEND_API_KEY) return;
  const { OrganizerFollowerModel, PlatformSettingModel } = await import("./models");
  const followers = await OrganizerFollowerModel.find({
    organizerId: event.organizerId,
    unsubscribed: { $ne: true },
  })
    .limit(500)
    .lean();
  if (followers.length === 0) return;

  const org = await User.findById(event.organizerId).lean();
  const organizerName =
    (org as any)?.displayName || (org as any)?.username || event.organizerName || "The organizer";
  const base = process.env.PUBLIC_APP_URL || "http://localhost:5000";
  const eventUrl = event.slug ? `${base}/e/${event.slug}` : `${base}/events/${event.id}`;

  let sent = 0;
  for (const f of followers as any[]) {
    const token = Buffer.from(`${String(f._id)}:${String(event._id)}`).toString("base64url");
    try {
      await sendFollowerDropEmail(
        { name: f.email.split("@")[0], email: f.email },
        {
          organizerName,
          eventTitle: event.title,
          eventDate: new Date(event.date),
          eventLocation: event.location,
          eventUrl,
          unsubscribeUrl: `${base}/api/organizers/follows/${token}/unsubscribe`,
        },
      );
      sent++;
    } catch (err) {
      console.error("Drop email to", f.email, "failed:", err);
    }
  }
  console.log(`Follower drop blast for "${event.title}": ${sent}/${followers.length} sent`);
}

// Signs marketing unsubscribe links so they can't be forged for other emails.
function marketingSig(email: string): string {
  const secret = process.env.SESSION_SECRET || "dev-marketing-secret";
  return crypto.createHmac("sha256", secret).update(`marketing:${email.toLowerCase()}`).digest("base64url").slice(0, 32);
}

export function marketingUnsubscribeUrl(email: string): string {
  const e = email.toLowerCase();
  const base = process.env.PUBLIC_APP_URL || "http://localhost:5000";
  return `${base}/api/marketing/unsubscribe/${Buffer.from(e).toString("base64url")}.${marketingSig(e)}`;
}
