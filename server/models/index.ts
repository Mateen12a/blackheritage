import mongoose, { Schema, model, type Document } from "mongoose";

export interface IUser extends Document {
  username: string;
  email: string;
  password?: string;
  role: 'user' | 'organizer' | 'admin';
  teamOwnerId?: string | null; // for staff accounts: the organizer they work for
  staffRole?: 'manager' | 'finance' | 'entry' | null;
  organizerSlug?: string | null;
  displayName?: string | null;
  bio?: string | null;
  logoUrl?: string | null;
  coverUrl?: string | null;
  customDomain?: string | null;
  customDomainStatus?: 'pending' | 'active' | null;
  announcement?: {
    message: string;
    linkUrl?: string;
    active: boolean;
  } | null;
  socials?: {
    instagram?: string;
    twitter?: string;
    whatsapp?: string;
    website?: string;
  } | null;
  theme?: 'midnight-gold' | 'ivory-editorial' | 'sunset-poster' | null;
  accentHex?: string | null;
  avatarUrl?: string | null;
  phone?: string | null; // optional, for organizer/vendor support contact
  videoLoopUrl?: string | null;
  spotifyPlaylistUrl?: string | null;
  tourCities?: string[] | null;
  bankDetails?: {
    accountNumber: string;
    bankCode: string;
    bankName: string;
    accountName: string;
    subaccountCode?: string | null;
    recipientCode?: string | null;
    updatedAt?: Date;
  } | null;
  isVerified?: boolean;
  verificationStatus?: 'unverified' | 'pending' | 'verified' | 'rejected';
  verificationDetails?: {
    businessName?: string;
    bvnLast4?: string;
    cacNumber?: string;
    idType?: string;
    idNumber?: string;
    phone?: string;
    notes?: string;
    submittedAt?: Date;
  } | null;
  verifiedAt?: Date | null;
  founderVoucher?: string | null;
  commissionBps?: number | null; // per-organizer rate set by an admin; null = platform rate
  manualPayouts?: boolean; // admin-set: skip the automatic Paystack split; money waits in the platform balance until a payout request is approved
  waivedTicketCount?: number;
  createdAt: Date;
}

const UserSchema: Schema = new Schema({
  username: { type: String, required: true, unique: true },
  email: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  // Password reset: only a SHA-256 hash of the emailed token is stored, so a
  // database leak cannot be replayed into a reset. Single use, 1 hour.
  resetTokenHash: { type: String, default: null },
  resetTokenExpires: { type: Date, default: null },
  role: { type: String, enum: ['user', 'organizer', 'admin'], default: 'organizer' },
  teamOwnerId: { type: String, default: null },
  staffRole: { type: String, enum: ['manager', 'finance', 'entry', null], default: null },
  organizerSlug: { type: String, index: { unique: true, sparse: true } },
  displayName: { type: String, default: null },
  bio: { type: String, default: null },
  logoUrl: { type: String, default: null },
  coverUrl: { type: String, default: null },
  // No default: sparse-unique means "field absent" is excluded but explicit
  // null is not, so a default here makes every user collide with the next.
  customDomain: { type: String, index: { unique: true, sparse: true } },
  customDomainStatus: { type: String, enum: ['pending', 'active', null], default: null },
  announcement: {
    type: {
      message: String,
      linkUrl: String,
      active: { type: Boolean, default: false },
    },
    default: null,
  },
  followersCount: { type: Number, default: 0 },
  // Set when the account holder closes their account. The row stays as a
  // tombstone so bookings, tickets and payouts keep their audit trail; every
  // personal field is scrubbed and sign-in is refused everywhere.
  deletedAt: { type: Date, default: null },
  avatarUrl: { type: String, default: null },
  phone: { type: String, default: null },
  termsAcceptedAt: { type: Date, default: null }, // consent record set at registration
  socials: {
    type: {
      instagram: String,
      twitter: String,
      whatsapp: String,
      website: String,
    },
    default: null,
  },
  theme: { type: String, enum: ['midnight-gold', 'ivory-editorial', 'sunset-poster', null], default: null },
  accentHex: { type: String, default: null },
  // Referral program: a code per user, minted at signup. referredBy stores
  // the inviting user's id (not the code) so renaming codes stays safe.
  referralCode: { type: String, index: { unique: true, sparse: true } },
  referredBy: { type: String, default: null },
  videoLoopUrl: { type: String, default: null },
  spotifyPlaylistUrl: { type: String, default: null },
  tourCities: { type: [String], default: [] },
  bankDetails: {
    type: {
      accountNumber: String,
      bankCode: String,
      bankName: String,
      accountName: String,
      subaccountCode: { type: String, default: null },
      recipientCode: { type: String, default: null },
      updatedAt: { type: Date, default: Date.now },
    },
    default: null,
  },
  isVerified: { type: Boolean, default: false },
  verificationStatus: {
    type: String,
    enum: ['unverified', 'pending', 'verified', 'rejected'],
    default: 'unverified',
  },
  verificationDetails: {
    type: {
      businessName: String,
      bvnLast4: String,
      cacNumber: String,
      idType: String,
      idNumber: String,
      phone: String,
      notes: String,
      submittedAt: { type: Date, default: Date.now },
    },
    default: null,
  },
  verifiedAt: { type: Date, default: null },
  founderVoucher: { type: String, default: null },
  commissionBps: { type: Number, default: null },
  manualPayouts: { type: Boolean, default: false },
  payoutRequestedAt: { type: Date, default: null }, // throttles payout request emails
  waivedTicketCount: { type: Number, default: 0 },
  isDemo: { type: Boolean, default: false, index: true },
  createdAt: { type: Date, default: Date.now }
}, {
  id: false // Disable the id virtual to avoid unique index conflict with null
});

export const User = mongoose.models.User || model<IUser>("User", UserSchema);

export interface IEvent extends Document {
  title: string;
  description: string;
  date: Date;
  location: string;
  price: number;
  capacity: number;
  imageUrl: string;
  isFeatured: boolean;
  status: 'draft' | 'published' | 'unpublished';
  organizerId?: string;
  sponsorPackages: string;
  vendorPackages: string;
  sponsorsEnabled: boolean;
  vendorsEnabled: boolean;
  ticketTypes: string; // Added ticketTypes
  galleryKind?: 'past' | 'venue';
  showRemainingCounts?: boolean;
  showAttendeeCount?: boolean;
  waitlistEnabled?: boolean;
  guestCheckout?: boolean;
  buyerPaysFee?: boolean;
  buyerPaysProcessing?: boolean | null;
  businessApplicationsEnabled?: boolean;
  partnerSettings?: any;
  promoCodesPublic?: boolean;
  checkoutFields?: { phone: boolean; tableNote: boolean; dietaryNote: boolean } | null;
  branding?: { displayName?: string; logoUrl?: string; accentHex?: string } | null;
  slug?: string | null;
  theme?: 'midnight-gold' | 'ivory-editorial' | 'sunset-poster' | null;
  // ── Event visibility: public (listed), unlisted (link-only), invite_only (code-gated) ──
  visibility?: 'public' | 'unlisted' | 'invite_only';
  accessCode?: string | null; // 4-6 char code guests need for invite_only events
  // ── Event type category ──
  eventType?: string;
  eventTypeLabel?: string | null; // free text when eventType is 'other'
  whatsappGroupUrl?: string | null; // Attendee WhatsApp group invite link
}

const EventSchema: Schema = new Schema({
  title: { type: String, required: true },
  // Drafts may omit the details below. Completeness is enforced by the
  // publish gate in routes.ts, not at the persistence layer.
  description: { type: String, default: "" },
  date: { type: Date },
  location: { type: String, default: "" },
  price: { type: Number, required: true },
  capacity: { type: Number, required: true },
  imageUrl: { type: String, default: "" },
  isFeatured: { type: Boolean, default: false },
  status: { type: String, enum: ['draft', 'published', 'unpublished'], default: 'published' },
  organizerId: { type: String },
  organizerName: { type: String }, // Add organizer name for "Published by"
  gallery: { type: String, default: '[]' }, // JSON string: past event photos
  galleryKind: { type: String, enum: ['past', 'venue'], default: 'past' },
  pastEventVideos: { type: String, default: '[]' }, // JSON string: video URLs
  promoterName: { type: String, default: null }, // who receives the promoter share
  promoterCommissionBps: { type: Number, default: 0 }, // organizer-chosen share, basis points
  sponsorPackages: { type: String, default: '[]' },
  vendorPackages: { type: String, default: '[]' },
  sponsorsEnabled: { type: Boolean, default: true },
  vendorsEnabled: { type: Boolean, default: true },
  ticketTypes: { type: String, default: '[]' }, // Added ticketTypes
  // Selling preferences: organizer-controlled, see shared/schema.ts
  showRemainingCounts: { type: Boolean, default: true },
  showAttendeeCount: { type: Boolean, default: false },
  waitlistEnabled: { type: Boolean, default: false },
  guestCheckout: { type: Boolean, default: true },
  buyerPaysFee: { type: Boolean, default: false },
  // Paystack's processing fee on top for the buyer. null = same as buyerPaysFee.
  buyerPaysProcessing: { type: Boolean, default: null },
  // Partner card (sponsors, vendors, talent). Off unless the organizer turns it on.
  businessApplicationsEnabled: { type: Boolean, default: false },
  partnerSettings: { type: Schema.Types.Mixed, default: null },
  archivedAt: { type: Date, default: null }, // admin-archived: hidden, records kept
  ageLimit: { type: String, default: null },
  endsText: { type: String, default: null },
  endsAt: { type: Date, default: null },
  dressCode: { type: String, default: null },
  refundPolicy: { type: String, default: null },
  promoCodesPublic: { type: Boolean, default: false },
  checkoutFields: { type: { phone: Boolean, tableNote: Boolean, dietaryNote: Boolean }, default: null },
  branding: { type: { displayName: String, logoUrl: String, accentHex: String }, default: null },
  slug: { type: String, index: { unique: true, sparse: true } },
  slugAliases: { type: [String], default: [], index: true },
  theme: { type: String, enum: ['midnight-gold', 'ivory-editorial', 'sunset-poster', null], default: null },
  // ── Visibility: controls who can see/access the event ──
  visibility: { type: String, enum: ['public', 'unlisted', 'invite_only'], default: 'public' },
  accessCode: { type: String, default: null }, // for invite_only events
  // ── Event type category ──
  eventType: {
    type: String,
    enum: [
      'concert', 'party', 'house_party', 'wedding', 'birthday',
      'corporate', 'festival', 'brunch', 'private_gathering',
      'conference', 'comedy_show', 'art_exhibition', 'other'
    ],
    default: 'party',
  },
  eventTypeLabel: { type: String, maxlength: 40 }, // free text when 'other'
  whatsappGroupUrl: { type: String, default: null }, // Attendee community / WhatsApp group link
  isDemo: { type: Boolean, default: false, index: true },
});

export const EventModel = mongoose.models.Event || model<IEvent>("Event", EventSchema);

// Hot-path indexes: every event page load, dashboard, and check-in runs these.
EventSchema.index({ status: 1, date: -1 });
EventSchema.index({ organizerId: 1, status: 1 });

export interface IBooking extends Document {
  email: string;
  userId?: string | null;
  name: string;
  eventId: mongoose.Types.ObjectId;
  ticketType: string; // Added ticketType
  quantity: number;
  totalAmount: number;
  status: 'pending' | 'paid' | 'cancelled';
  paymentIntentId?: string;
  paymentReference?: string;
  gatewayTxnId?: string | null;
  subaccountSplit?: boolean;
  subaccountCode?: string | null;
  splitChargeKobo?: number | null;
  isVerified: boolean; // Added isVerified
  verifiedAt?: Date; // Added verifiedAt
  remindersDisabled?: boolean; // guest opt-out for event reminder emails
  createdAt: Date;
}

const BookingSchema: Schema = new Schema({
  email: { type: String, required: true },
  // The signed-in buyer's account ("guest" for guest checkout). Without it the
  // schema silently dropped the field, so a buyer who used a different email
  // at checkout could not open their own tickets from their account.
  userId: { type: String, default: null, index: true },
  name: { type: String, required: true },
  eventId: { type: Schema.Types.ObjectId, ref: 'Event', required: true },
  ticketType: { type: String, default: 'Regular' }, // Added ticketType
  quantity: { type: Number, required: true },
  // Add-on tiers bought with the main tier in this order (e.g. "Extra person").
  // Their seats are held, minted and released alongside the main tier's.
  addons: { type: [{ _id: false, name: String, quantity: Number, unitKobo: Number }], default: undefined },
  totalAmount: { type: Number, required: true },
  status: { type: String, enum: ['pending', 'paid', 'cancelled', 'abandoned'], default: 'pending' },
  paymentIntentId: { type: String },
  paymentReference: { type: String },
  paymentProvider: { type: String, enum: ['paystack', 'simulated', 'manual', null], default: null },
  paymentGateway: { type: String, default: null },
  gatewayTxnId: { type: String, default: null },
  promoCode: { type: String, default: null },
  tableNote: { type: String, default: null }, // group size / seating preference for tables
  phone: { type: String, default: null }, // optional checkout fields, organizer-toggled
  dietaryNote: { type: String, default: null },
  source: { type: String, default: null, index: true }, // ?via= attribution: who sold it
  paidAt: { type: Date },
  subaccountSplit: { type: Boolean, default: false },
  subaccountCode: { type: String, default: null },
  // Flat platform charge sent to Paystack as transaction_charge on split
  // bookings: what the platform actually kept, Founder waiver included.
  splitChargeKobo: { type: Number, default: null },
  // Platform fee the buyer paid on top of the tickets (buyerPaysFee events).
  serviceFeeKobo: { type: Number, default: 0 },
  buyerPlatformFeeKobo: { type: Number, default: null }, // platform part of a buyer-paid service fee
  // Whether the buyer covered Paystack's processing fee. null on bookings made
  // before the fees were split, where a service fee always meant both.
  buyerPaidProcessing: { type: Boolean, default: null },
  isVerified: { type: Boolean, default: false }, // Added isVerified
  verifiedAt: { type: Date }, // Added verifiedAt
  remindersDisabled: { type: Boolean, default: false }, // guest opt-out for event reminder emails
  isDemo: { type: Boolean, default: false, index: true },
  createdAt: { type: Date, default: Date.now }
});

export const BookingModel = mongoose.models.Booking || model<IBooking>("Booking", BookingSchema);

// Paid bookings feed scarcity, pulse stats, and the attendee export.
BookingSchema.index({ eventId: 1, status: 1 });
BookingSchema.index({ email: 1, createdAt: -1 });
BookingSchema.index({ paymentReference: 1 }, { unique: true, sparse: true });

// ── Automated event reminders ──
// One row per (booking, kind) sent, so a backend restart can never double-
// email a guest. The scheduler scans this table every few minutes.
export interface IEventReminder extends Document {
  bookingId: mongoose.Types.ObjectId;
  kind: 'week' | 'day' | 'soon';
  sentAt: Date;
}

const EventReminderSchema: Schema = new Schema({
  bookingId: { type: Schema.Types.ObjectId, ref: 'Booking', required: true },
  kind: { type: String, enum: ['week', 'day', 'soon'], required: true },
  sentAt: { type: Date, default: Date.now },
});

export const EventReminderModel = mongoose.models.EventReminder || model<IEventReminder>("EventReminder", EventReminderSchema);

EventReminderSchema.index({ bookingId: 1, kind: 1 }, { unique: true });

export interface IVendor extends Document {
  businessName: string;
  category: string;
  bio: string;
  gallery: string; // JSON string: string[] of image URLs
  city?: string;
  serviceArea?: string;
  phone?: string;
  whatsapp?: string;
  videos: string; // JSON string: string[] of video URLs
  socials: string; // JSON string: Partial<Record<'instagram' | 'x' | 'tiktok' | 'youtube', string>>
  status: 'draft' | 'published' | 'unpublished';
  ownerId?: string;
  branding?: { displayName?: string; logoUrl?: string; accentHex?: string } | null;
  slug?: string | null;
  slugAliases?: string[];
  theme?: 'midnight-gold' | 'ivory-editorial' | 'sunset-poster' | null;
  createdAt: Date;
  updatedAt: Date;
}

const VendorSchema: Schema = new Schema({
  businessName: { type: String, required: true },
  category: { type: String, enum: ['DJ', 'MC', 'Caterer', 'Decorator', 'Photographer', 'Videographer', 'Live Band', 'Solo Artist', 'Makeup Artist', 'Event Planner', 'Sound Engineer', 'Lighting', 'Security', 'Bartender', 'Baker', 'Fashion Designer', 'Rental Equipment', 'Venue', 'Other'], default: 'Other' },
  categoryLabel: { type: String, maxlength: 40 },
  bio: { type: String, required: true },
  gallery: { type: String, default: '[]' },
  city: { type: String },
  serviceArea: { type: String },
  phone: { type: String },
  whatsapp: { type: String },
  videos: { type: String, default: '[]' },
  socials: { type: String, default: '{}' },
  status: { type: String, enum: ['draft', 'published', 'unpublished'], default: 'published' },
  ownerId: { type: String },
  branding: { type: { displayName: String, logoUrl: String, accentHex: String }, default: null },
  slug: { type: String, index: { unique: true, sparse: true } },
  slugAliases: { type: [String], default: [], index: true },
  theme: { type: String, enum: ['midnight-gold', 'ivory-editorial', 'sunset-poster', null], default: null },
  isDemo: { type: Boolean, default: false, index: true },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

export const VendorModel = mongoose.models.Vendor || model<IVendor>("Vendor", VendorSchema);

export interface IBusinessBooking extends Document {
  eventId: mongoose.Types.ObjectId;
  type: 'sponsor' | 'vendor';
  packageName: string;
  price: number;
  businessName: string;
  contactPerson: string;
  phoneNumber: string;
  email?: string;
  description: string;
  status: 'pending' | 'paid' | 'cancelled';
  createdAt: Date;
}

const BusinessBookingSchema: Schema = new Schema({
  eventId: { type: Schema.Types.ObjectId, ref: 'Event', required: true },
  type: { type: String, enum: ['sponsor', 'vendor', 'talent'], required: true },
  packageName: { type: String, required: true },
  price: { type: Number, required: true },
  businessName: { type: String, required: true },
  contactPerson: { type: String, required: true },
  phoneNumber: { type: String, required: true },
  email: { type: String },
  description: { type: String, required: true },
  status: { type: String, enum: ['pending', 'paid', 'cancelled'], default: 'pending' },
  createdAt: { type: Date, default: Date.now }
});

export const BusinessBookingModel = mongoose.models.BusinessBooking || model<IBusinessBooking>("BusinessBooking", BusinessBookingSchema);

export interface IMessage extends Document {
  conversationId: string; // sorted "idA::idB"
  senderId: string;
  recipientId: string;
  vendorId?: string; // vendor context, if the chat started from a vendor profile
  body: string;
  readAt?: Date;
  createdAt: Date;
}

const MessageSchema: Schema = new Schema({
  conversationId: { type: String, required: true, index: true },
  senderId: { type: String, required: true, index: true },
  recipientId: { type: String, required: true, index: true },
  vendorId: { type: String },
  body: { type: String, required: true },
  readAt: { type: Date },
  createdAt: { type: Date, default: Date.now },
});

export const MessageModel = mongoose.models.Message || model<IMessage>("Message", MessageSchema);

// Conversation threads load sorted by time inside one conversation.
MessageSchema.index({ conversationId: 1, createdAt: 1 });

// Ticketing
// One Ticket row per seat. The code is the single source of truth at the gate:
// system-generated, single-use, and never reused across tickets.

export interface ITicket extends Document {
  code: string; // e.g. BH-7KQ2M4XA
  eventId: mongoose.Types.ObjectId;
  bookingId?: mongoose.Types.ObjectId | null;
  seat: number;
  tierName: string;
  attendeeName: string;
  attendeeEmail: string;
  amountPaid: number; // 0 for complimentary tickets
  status: 'valid' | 'used' | 'void';
  issuedBy?: string; // userId when issued manually
  usedAt?: Date;
  usedBy?: string; // staff userId at check-in
  createdAt: Date;
}
const TicketSchema: Schema = new Schema({
  code: { type: String, required: true, unique: true },
  eventId: { type: Schema.Types.ObjectId, ref: 'Event', required: true, index: true },
  bookingId: { type: Schema.Types.ObjectId, ref: 'Booking', default: null },
  seat: { type: Number, required: true },
  tierName: { type: String, required: true },
  attendeeName: { type: String, required: true },
  attendeeEmail: { type: String, required: true },
  amountPaid: { type: Number, required: true, default: 0 },
  status: { type: String, enum: ['valid', 'used', 'void'], default: 'valid' },
  issuedBy: { type: String },
  usedAt: { type: Date },
  usedBy: { type: String },
  isDemo: { type: Boolean, default: false, index: true },
  createdAt: { type: Date, default: Date.now },
});

export const TicketModel = mongoose.models.Ticket || model<ITicket>("Ticket", TicketSchema);

// MyTickets lookup and the gate portal's cached valid-list both scan by email
// and by event+status.
TicketSchema.index({ attendeeEmail: 1, createdAt: -1 });
TicketSchema.index({ eventId: 1, status: 1 });
TicketSchema.index({ bookingId: 1, seat: 1 }, { unique: true, partialFilterExpression: { bookingId: { $type: "objectId" } } });
// Audit trail for gate activity. One row per verification attempt, including
// offline scans (synced later) and supervisor overrides.
export interface IScanEvent extends Document {
  ticketId?: mongoose.Types.ObjectId | null;
  code: string;
  eventId?: mongoose.Types.ObjectId | null;
  result: 'ok' | 'duplicate' | 'invalid' | 'void' | 'override';
  staffId: string;
  clientTime?: Date | null; // when the scan happened on-device (offline clock)
  syncedAt: Date;
}

const ScanEventSchema: Schema = new Schema({
  ticketId: { type: Schema.Types.ObjectId, ref: 'Ticket', default: null },
  code: { type: String, required: true, index: true },
  eventId: { type: Schema.Types.ObjectId, ref: 'Event', default: null },
  result: { type: String, enum: ['ok', 'duplicate', 'invalid', 'void', 'override'], required: true },
  staffId: { type: String, required: true, index: true },
  clientTime: { type: Date, default: null },
  syncedAt: { type: Date, default: Date.now },
});

export const ScanEventModel = mongoose.models.ScanEvent || model<IScanEvent>("ScanEvent", ScanEventSchema);

export interface IPromoCode extends Document {
  code: string;
  eventId: mongoose.Types.ObjectId;
  kind: 'percent' | 'fixed';
  value: number; // percent (1-100) or kobo amount
  maxUses?: number | null;
  usedCount: number;
  expiresAt?: Date | null;
  active: boolean;
  createdAt: Date;
}

const PromoCodeSchema: Schema = new Schema({
  code: { type: String, required: true },
  eventId: { type: Schema.Types.ObjectId, ref: 'Event', required: true, index: true },
  kind: { type: String, enum: ['percent', 'fixed'], required: true },
  value: { type: Number, required: true },
  maxUses: { type: Number, default: null },
  usedCount: { type: Number, default: 0 },
  expiresAt: { type: Date, default: null },
  active: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now },
});

// Code uniqueness is per event, not global.
PromoCodeSchema.index({ code: 1, eventId: 1 }, { unique: true });

export const PromoCodeModel = mongoose.models.PromoCode || model<IPromoCode>("PromoCode", PromoCodeSchema);

// Platform-wide revenue settings, stored as a single settings document.
export interface IPlatformSetting extends Document {
  key: string; // always 'platform'
  ticketCommissionBps: number; // basis points of ticket revenue (e.g. 600 = 6%)
  vendorCommissionBps: number; // basis points of vendor booking value (e.g. 1250 = 12.5%)
  // Instant payouts: ticket money collects in the platform's Paystack balance
  // and organizers withdraw it on demand by transfer. Off: subaccount split.
  instantPayouts: boolean;
  // Same-day: today's sales are withdrawable at once, funded by the balance
  // (Payout on Demand, settle-to-balance, or a top-up). Every withdrawal is
  // still checked against the live Paystack balance.
  sameDayWithdrawals: boolean;
  // Automatic payouts: a background job sends each verified organizer's
  // available balance to their bank, no Withdraw tap needed.
  autoPayouts: boolean;
  payoutProvider: 'paystack' | 'monnify'; // who sends withdrawals
  updatedAt: Date;
}

const PlatformSettingSchema: Schema = new Schema({
  key: { type: String, required: true, unique: true },
  ticketCommissionBps: { type: Number, required: true, default: 600 },
  vendorCommissionBps: { type: Number, required: true, default: 1250 },
  instantPayouts: { type: Boolean, default: false },
  sameDayWithdrawals: { type: Boolean, default: false },
  autoPayouts: { type: Boolean, default: false },
  payoutProvider: { type: String, enum: ['paystack', 'monnify'], default: 'paystack' },
  updatedAt: { type: Date, default: Date.now },
});

export const PlatformSettingModel = mongoose.models.PlatformSetting || model<IPlatformSetting>("PlatformSetting", PlatformSettingSchema);

// Money owed, one row per source booking. kind:
//  - 'platform_fee': BlackHeritage's commission on a ticket sale
//  - 'promoter_commission': a cut the organizer chose to share with a promoter
//  - 'organizer_payout': net ticket proceeds destined for the organizer's bank account
export interface IPayout extends Document {
  kind: 'platform_fee' | 'promoter_commission' | 'organizer_payout';
  eventId: mongoose.Types.ObjectId;
  organizerId?: string;
  recipientName: string;
  recipientId?: string | null;
  amount: number;
  sourceBookingId?: mongoose.Types.ObjectId | null;
  status: 'due' | 'settled' | 'pending_verification' | 'processing';
  withdrawalId?: mongoose.Types.ObjectId | null;
  note?: string;
  createdAt: Date;
}

const PayoutSchema: Schema = new Schema({
  kind: { type: String, enum: ['platform_fee', 'promoter_commission', 'organizer_payout'], required: true },
  eventId: { type: Schema.Types.ObjectId, ref: 'Event', required: true, index: true },
  organizerId: { type: String },
  recipientName: { type: String, required: true },
  recipientId: { type: String, default: null },
  amount: { type: Number, required: true },
  sourceBookingId: { type: Schema.Types.ObjectId, ref: 'Booking', default: null },
  status: { type: String, enum: ['due', 'settled', 'pending_verification', 'processing'], default: 'due' },
  // Set while a withdrawal carries this row ('processing'), kept once settled.
  withdrawalId: { type: Schema.Types.ObjectId, ref: 'Withdrawal', default: null, index: true },
  note: { type: String },
  createdAt: { type: Date, default: Date.now },
});

export const PayoutModel = mongoose.models.Payout || model<IPayout>("Payout", PayoutSchema);
PayoutSchema.index({ sourceBookingId: 1, kind: 1 }, { unique: true, partialFilterExpression: { sourceBookingId: { $type: "objectId" } } });

// An organizer's withdrawal: one Paystack transfer carrying a batch of 'due'
// payout rows. The rows stay 'processing' until Paystack confirms, then
// settle; a failed or reversed transfer returns them to 'due'.
export interface IWithdrawal extends Document {
  organizerId: string;
  amountKobo: number; // sum of the payout rows carried
  feeKobo: number; // Paystack transfer fee, deducted
  netKobo: number; // what lands in the bank
  reference: string;
  provider?: 'paystack' | 'monnify';
  transferCode?: string | null;
  status: 'processing' | 'success' | 'failed' | 'reversed';
  failureReason?: string | null;
  bank: { bankName?: string; accountNumber?: string; accountName?: string };
  requestedBy?: string;
  completedAt?: Date | null;
  createdAt: Date;
}

const WithdrawalSchema: Schema = new Schema({
  organizerId: { type: String, required: true, index: true },
  amountKobo: { type: Number, required: true },
  feeKobo: { type: Number, required: true, default: 0 },
  netKobo: { type: Number, required: true },
  reference: { type: String, required: true, unique: true },
  provider: { type: String, enum: ['paystack', 'monnify'], default: 'paystack' },
  transferCode: { type: String, default: null },
  status: { type: String, enum: ['processing', 'success', 'failed', 'reversed'], default: 'processing' },
  failureReason: { type: String, default: null },
  bank: {
    bankName: { type: String },
    accountNumber: { type: String },
    accountName: { type: String },
  },
  requestedBy: { type: String },
  completedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});

export const WithdrawalModel = mongoose.models.Withdrawal || model<IWithdrawal>("Withdrawal", WithdrawalSchema);

// Waitlist
// Sold-out tiers collect emails instead of dead-ending when the organizer
// turns waitlists on for the event.
export interface IWaitlistEntry extends Document {
  eventId: mongoose.Types.ObjectId;
  tierName?: string | null;
  name: string;
  email: string;
  createdAt: Date;
  notifiedAt?: Date | null;
}

const WaitlistSchema: Schema = new Schema({
  eventId: { type: Schema.Types.ObjectId, ref: 'Event', required: true, index: true },
  tierName: { type: String, default: null },
  name: { type: String, required: true },
  email: { type: String, required: true },
  createdAt: { type: Date, default: Date.now },
  notifiedAt: { type: Date, default: null },
});

// One entry per email per event; joining again just updates the tier choice.
WaitlistSchema.index({ eventId: 1, email: 1 }, { unique: true });

export const WaitlistModel =
  mongoose.models.Waitlist || model<IWaitlistEntry>("Waitlist", WaitlistSchema);

// Organizer Follower: tracks fans subscribing to early announcements and ticket drops
export interface IOrganizerFollower extends Document {
  organizerId: string;
  email: string;
  userId?: string | null;
  unsubscribed?: boolean; // set by the one-click unsubscribe in drop emails
  createdAt: Date;
}

const OrganizerFollowerSchema: Schema = new Schema({
  organizerId: { type: String, required: true, index: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  userId: { type: String, default: null },
  unsubscribed: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now },
});

// One follow per email per organizer
OrganizerFollowerSchema.index({ organizerId: 1, email: 1 }, { unique: true });

export const OrganizerFollowerModel =
  mongoose.models.OrganizerFollower ||
  model<IOrganizerFollower>("OrganizerFollower", OrganizerFollowerSchema);

// Marketing contact: a buyer who explicitly opted in at checkout to hear about
// future drops. Booking emails alone are transactional consent only (NDPA), so
// promotional sends go to this list and nowhere else.
export interface IMarketingContact extends Document {
  email?: string | null;
  phone?: string | null; // WhatsApp number, for people who'd rather not give an email
  name?: string | null;
  topics: string[]; // what they asked to hear about: "drops", "challenges"
  disciplines: string[]; // talent sign-ups: "music", "visuals", "stage"
  source: string; // where consent was given, e.g. "checkout"
  eventId?: string | null; // the event they were buying when they opted in
  consentAt: Date;
  unsubscribed: boolean;
  unsubscribedAt?: Date | null;
}

const MarketingContactSchema: Schema = new Schema({
  email: { type: String, unique: true, sparse: true, lowercase: true, trim: true },
  phone: { type: String, unique: true, sparse: true, trim: true },
  name: { type: String, default: null },
  topics: { type: [String], default: [], index: true },
  disciplines: { type: [String], default: [] },
  source: { type: String, default: "checkout" },
  eventId: { type: String, default: null },
  consentAt: { type: Date, default: Date.now },
  unsubscribed: { type: Boolean, default: false, index: true },
  unsubscribedAt: { type: Date, default: null },
});

export const MarketingContactModel =
  mongoose.models.MarketingContact ||
  model<IMarketingContact>("MarketingContact", MarketingContactSchema);

// VendorRating: one review per user per vendor
// Vendors close deals over chat and WhatsApp today, so the gate is a signed-in
// account rather than a paid transaction. When vendor bookings become
// transactional, tighten the gate to paid bookings without a schema change.
export interface IVendorRating extends Document {
  vendorId: string;
  reviewerUserId: string;
  reviewerName: string;
  stars: number; // 1..5
  comment?: string;
  createdAt: Date;
}

const VendorRatingSchema: Schema = new Schema({
  vendorId: { type: String, required: true },
  reviewerUserId: { type: String, required: true },
  reviewerName: { type: String, required: true },
  stars: { type: Number, required: true, min: 1, max: 5 },
  comment: { type: String, default: null },
  createdAt: { type: Date, default: Date.now },
});

VendorRatingSchema.index({ vendorId: 1, reviewerUserId: 1 }, { unique: true });

export const VendorRatingModel =
  mongoose.models.VendorRating ||
  model<IVendorRating>("VendorRating", VendorRatingSchema);

// Native Sponsorships / Custom Partner Placements
export interface INativeSponsor extends Document {
  title: string;
  sponsorName: string;
  tagline: string;
  badgeText: string; // e.g. "Official Nightlife Partner", "Headline Lounge Sponsor"
  imageUrl: string;
  targetUrl: string; // Partner link or internal event/vendor link
  placement: 'home_spotlight' | 'explore_feed' | 'events_sidebar';
  active: boolean;
  clicks: number;
  impressions: number;
  createdAt: Date;
}

const NativeSponsorSchema: Schema = new Schema({
  title: { type: String, required: true },
  sponsorName: { type: String, required: true },
  tagline: { type: String, required: true },
  badgeText: { type: String, default: "Featured Partner" },
  imageUrl: { type: String, required: true },
  targetUrl: { type: String, required: true },
  placement: {
    type: String,
    enum: ['home_spotlight', 'explore_feed', 'events_sidebar'],
    default: 'home_spotlight',
  },
  active: { type: Boolean, default: true },
  clicks: { type: Number, default: 0 },
  impressions: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
});

export const NativeSponsorModel =
  mongoose.models.NativeSponsor ||
  model<INativeSponsor>("NativeSponsor", NativeSponsorSchema);

// Organizer Leads / Playbook Downloads (Lead Magnet)
export interface IOrganizerLead extends Document {
  name: string;
  brandName: string;
  whatsapp: string;
  email: string;
  city: string;
  estimatedAttendance?: string;
  claimedOffer: boolean;
  notes?: string;
  createdAt: Date;
}

const OrganizerLeadSchema: Schema = new Schema({
  name: { type: String, required: true },
  brandName: { type: String, required: true },
  whatsapp: { type: String, required: true },
  email: { type: String, required: true },
  city: { type: String, default: "Lagos" },
  estimatedAttendance: { type: String, default: "500-1500" },
  claimedOffer: { type: Boolean, default: true },
  notes: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now },
});

OrganizerLeadSchema.index({ whatsapp: 1 });
OrganizerLeadSchema.index({ email: 1 });

export const OrganizerLeadModel =
  mongoose.models.OrganizerLead ||
  model<IOrganizerLead>("OrganizerLead", OrganizerLeadSchema);


// ── Guest invites for unlisted / invite-only events ──
// Each invite carries a one-off token that opens the event page without the
// access code. Status tracks the funnel: sent, opened, ticket bought.
export interface IEventInvite extends Document {
  eventId: string;
  name: string;
  email?: string | null;
  phone?: string | null;
  token: string;
  status: 'pending' | 'viewed' | 'purchased';
  sentAt?: Date | null;
  viewedAt?: Date | null;
  createdAt: Date;
}

const EventInviteSchema: Schema = new Schema({
  eventId: { type: Schema.Types.ObjectId, ref: 'Event', required: true },
  name: { type: String, required: true },
  email: { type: String, default: null },
  phone: { type: String, default: null },
  token: { type: String, required: true, unique: true },
  status: { type: String, enum: ['pending', 'viewed', 'purchased'], default: 'pending' },
  sentAt: { type: Date, default: null },
  viewedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});

EventInviteSchema.index({ eventId: 1, email: 1 });

export const EventInviteModel =
  mongoose.models.EventInvite ||
  model<IEventInvite>("EventInvite", EventInviteSchema);

// One entry per person per category in an online talent contest (the BH
// Talent Hunt). The entrant's talent profile is the vendorId: entering also
// lists them in the talent directory.
export interface IChallengeEntry extends Document {
  challengeKey: string;
  userId: string;
  vendorId?: string | null;
  category: 'music' | 'dance' | 'comedy';
  stageName: string;
  videoUrl: string;
  /** "upload": a file we store (counts against the contest's storage budget). "link": an Instagram or TikTok post. */
  videoSource: 'link' | 'upload';
  videoBytes: number;
  about: string;
  whatsapp: string;
  instagram?: string;
  tiktok?: string;
  city?: string;
  followsConfirmed: boolean;
  acceptedRulesAt: Date;
  status: 'submitted' | 'shortlisted' | 'winner' | 'disqualified';
  score?: number | null;
  judgeNote?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ChallengeEntrySchema: Schema = new Schema({
  challengeKey: { type: String, required: true, index: true },
  userId: { type: String, required: true },
  vendorId: { type: String, default: null },
  category: { type: String, enum: ['music', 'dance', 'comedy'], required: true },
  stageName: { type: String, required: true },
  videoUrl: { type: String, required: true },
  videoSource: { type: String, enum: ['link', 'upload'], default: 'link' },
  videoBytes: { type: Number, default: 0 },
  about: { type: String, default: '' }, // optional since 20 Nov: the video speaks first
  whatsapp: { type: String, required: true },
  instagram: { type: String, default: '' },
  tiktok: { type: String, default: '' },
  city: { type: String, default: '' },
  followsConfirmed: { type: Boolean, default: false },
  acceptedRulesAt: { type: Date, required: true },
  status: { type: String, enum: ['submitted', 'shortlisted', 'winner', 'disqualified'], default: 'submitted' },
  score: { type: Number, default: null },
  judgeNote: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

ChallengeEntrySchema.index({ challengeKey: 1, userId: 1, category: 1 }, { unique: true });

export const ChallengeEntryModel =
  mongoose.models.ChallengeEntry ||
  model<IChallengeEntry>("ChallengeEntry", ChallengeEntrySchema);

// ── Organizer email ──
// An organizer's own mailing list: people they imported (with their word that
// these people agreed to hear from them) and buyers who ticked "keep me
// posted" at checkout. A row with unsubscribed=true is a per-organizer
// opt-out and wins over every other source: followers, ticket holders and
// re-imports all skip that address for that organizer.
export interface IOrganizerContact extends Document {
  organizerId: string;
  email: string;
  name?: string | null;
  source: 'import' | 'checkout' | 'unsubscribe';
  consentAt?: Date | null;
  unsubscribed: boolean;
  unsubscribedAt?: Date | null;
  createdAt: Date;
}

const OrganizerContactSchema: Schema = new Schema({
  organizerId: { type: String, required: true, index: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  name: { type: String, default: null },
  source: { type: String, enum: ['import', 'checkout', 'unsubscribe'], default: 'import' },
  consentAt: { type: Date, default: null },
  unsubscribed: { type: Boolean, default: false },
  unsubscribedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});
OrganizerContactSchema.index({ organizerId: 1, email: 1 }, { unique: true });

export const OrganizerContactModel =
  mongoose.models.OrganizerContact ||
  model<IOrganizerContact>("OrganizerContact", OrganizerContactSchema);

// One email an organizer wrote, and its delivery counters. Recipients live in
// BroadcastRecipient so a send larger than today's cap can finish tomorrow.
export interface IBroadcast extends Document {
  organizerId: string;
  createdBy: string;
  subject: string;
  message: string;
  eventId?: string | null;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  replyTo?: string | null;
  status: 'sending' | 'sent' | 'stopped';
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  createdAt: Date;
  completedAt?: Date | null;
}

const BroadcastSchema: Schema = new Schema({
  organizerId: { type: String, required: true, index: true },
  createdBy: { type: String, required: true },
  subject: { type: String, required: true },
  message: { type: String, required: true },
  eventId: { type: String, default: null },
  ctaLabel: { type: String, default: null },
  ctaUrl: { type: String, default: null },
  replyTo: { type: String, default: null },
  status: { type: String, enum: ['sending', 'sent', 'stopped'], default: 'sending' },
  recipientCount: { type: Number, default: 0 },
  sentCount: { type: Number, default: 0 },
  failedCount: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
  completedAt: { type: Date, default: null },
});

export const BroadcastModel =
  mongoose.models.Broadcast || model<IBroadcast>("Broadcast", BroadcastSchema);

// One row per address per broadcast (test sends have broadcastId null).
// Sent rows are also the daily-cap ledger, so the counters never drift.
export interface IBroadcastRecipient extends Document {
  broadcastId?: string | null;
  organizerId: string;
  email: string;
  name?: string | null;
  reason: 'guest' | 'past' | 'follower' | 'checkout' | 'import' | 'test';
  status: 'queued' | 'sent' | 'failed' | 'skipped';
  resendId?: string | null;
  error?: string | null;
  sentAt?: Date | null;
  createdAt: Date;
}

const BroadcastRecipientSchema: Schema = new Schema({
  broadcastId: { type: String, default: null, index: true },
  organizerId: { type: String, required: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  name: { type: String, default: null },
  reason: { type: String, enum: ['guest', 'past', 'follower', 'checkout', 'import', 'test'], default: 'import' },
  status: { type: String, enum: ['queued', 'sent', 'failed', 'skipped'], default: 'queued' },
  resendId: { type: String, default: null, index: { sparse: true } },
  error: { type: String, default: null },
  sentAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});
BroadcastRecipientSchema.index({ status: 1, createdAt: 1 });
BroadcastRecipientSchema.index({ organizerId: 1, sentAt: 1 });
BroadcastRecipientSchema.index({ sentAt: 1 });

export const BroadcastRecipientModel =
  mongoose.models.BroadcastRecipient ||
  model<IBroadcastRecipient>("BroadcastRecipient", BroadcastRecipientSchema);

// Platform-wide do-not-send list, fed by Resend's bounce and complaint
// webhooks. Protects the sending domain for every organizer at once.
export interface IEmailSuppression extends Document {
  email: string;
  reason: 'bounce' | 'complaint';
  createdAt: Date;
}

const EmailSuppressionSchema: Schema = new Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  reason: { type: String, enum: ['bounce', 'complaint'], required: true },
  createdAt: { type: Date, default: Date.now },
});

export const EmailSuppressionModel =
  mongoose.models.EmailSuppression ||
  model<IEmailSuppression>("EmailSuppression", EmailSuppressionSchema);
