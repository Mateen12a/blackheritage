import { FOUNDER_CODE, FOUNDER_OFFER_OPEN, isFounderCode } from "@shared/founder";
import { Express } from "express";
import passport from "passport";
import { Strategy as LocalStrategy } from "passport-local";
import session from "express-session";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import mongoose from "mongoose";
import { User, IUser } from "./models";
import MongoStore from "connect-mongo";
import { generateReferralCode } from "./referrals";
import { EMAIL_HINT, isValidEmail, normalizeEmail } from "@shared/email";

// DEV FALLBACK: when MongoDB is unreachable (local preview), users live in
// memory so registration and login still work. Never used in production.
interface DevUser {
  _id: string;
  username: string;
  email: string;
  password: string;
  role: "user" | "organizer" | "admin";
  createdAt: Date;
}

const devUsersByUsername = new Map<string, DevUser>();
const devUsersById = new Map<string, DevUser>();

export const usingDevStore = () => mongoose.connection.readyState !== 1;

/**
 * Look up a user by id in whichever store is live. Lives here because the
 * dev user map is private to this module. Always resolves to undefined for
 * unknown ids: never throws (guards Mongoose ObjectId cast errors).
 */
export async function findUserById(id: string): Promise<any> {
  if (!id) return undefined;
  if (usingDevStore()) {
    return devUsersById.get(String(id));
  }
  if (!mongoose.Types.ObjectId.isValid(String(id))) return undefined;
  try {
    return await User.findById(String(id));
  } catch {
    return undefined;
  }
}

function safeUser(user: any) {
  const obj = typeof user?.toObject === "function" ? user.toObject() : user;
  if (!obj) return obj;
  // Credentials and reset tokens never leave the server.
  const { password, resetTokenHash, resetTokenExpires, ...rest } = obj;
  return rest;
}

// Fixed-window rate limiter for credential endpoints. In-memory is correct
// for a single server instance; move to a shared store only if the API ever
// runs multi-instance.

export function rateLimit(max: number, windowMs: number) {
  // Each limiter instance gets its own counter map. A shared map would let
  // heavy-but-legit traffic on one route (a test suite logging in, for
  // example) exhaust a different route's budget under the same key.
  const bucket = new Map<string, { count: number; windowStart: number }>();
  return (req: any, res: any, next: any) => {
    const key = String(req.ip || "unknown");
    const now = Date.now();
    const entry = bucket.get(key);
    if (!entry || now - entry.windowStart > windowMs) {
      bucket.set(key, { count: 1, windowStart: now });
      return next();
    }
    entry.count += 1;
    if (bucket.size > 5000) {
      Array.from(bucket.entries()).forEach(([k, v]) => {
        if (now - v.windowStart > windowMs) bucket.delete(k);
      });
    }
    if (entry.count > max) {
      return res.status(429).json({ message: "Too many attempts. Try again in a few minutes." });
    }
    next();
  };
}

/**
 * Sign-in accepts the username in any letter case, or the account email.
 * People type "djtopper" for "DJTopper", or their email, and a strict match
 * told them "wrong username or password" while the password was right.
 * An exact username match always wins; a case-insensitive match is used only
 * when it is unambiguous, so two look-alike usernames never collide.
 */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export async function findLoginUser(identifier: string): Promise<any | null> {
  const raw = String(identifier || "").trim();
  if (!raw) return null;
  const exact = await User.findOne({ username: raw });
  if (exact) return exact;
  const email = normalizeEmail(raw);
  if (isValidEmail(email)) {
    const byEmail = await User.find({ email: new RegExp(`^${escapeRe(email)}$`, "i"), deletedAt: { $in: [null, undefined] } }).limit(2);
    return byEmail.length === 1 ? byEmail[0] : null;
  }
  const loose = await User.find({ username: new RegExp(`^${escapeRe(raw)}$`, "i") }).limit(2);
  return loose.length === 1 ? loose[0] : null;
}

export function setupAuth(app: Express) {
  // Session cookies are signed with this secret. Production must set
  // SESSION_SECRET, otherwise cookies can be forged by anyone who guesses
  // the fallback.
  const sessionSecret = process.env.SESSION_SECRET;
  if (!sessionSecret && process.env.NODE_ENV === "production") {
    console.error("SESSION_SECRET is required in production. Set it and restart.");
    process.exit(1);
  }
  const sessionSettings: session.SessionOptions = {
    secret: sessionSecret || "blackheritage-dev-secret",
    resave: false,
    saveUninitialized: false,
    store: process.env.MONGODB_URI ? MongoStore.create({
      mongoUrl: process.env.MONGODB_URI,
      collectionName: "sessions",
    }) : undefined,
    cookie: {
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
      secure: process.env.NODE_ENV === "production",
    },
  };

  app.use(session(sessionSettings));
  app.use(passport.initialize());
  app.use(passport.session());

  passport.use(
    new LocalStrategy(async (username, password, done) => {
      try {
        const user = usingDevStore()
          ? devUsersByUsername.get(username.toLowerCase())
          : await findLoginUser(username);
        if (!user || !user.password) {
          return done(null, false, { message: "Wrong username or password. Check both, then try again." });
        }
        // A closed account is a tombstone: it holds the transaction history,
        // not a person. Never sign one back in.
        if ((user as any).deletedAt) {
          return done(null, false, { message: "This account was closed. You can create a new one with the same email." });
        }
        const isValid = await bcrypt.compare(password, user.password);
        if (!isValid) {
          return done(null, false, { message: "Wrong username or password. Check both, then try again." });
        }
        return done(null, user);
      } catch (err) {
        return done(err);
      }
    })
  );

  passport.serializeUser((user: any, done) => {
    done(null, user._id);
  });

  // Deserialize through findUserById: a session cookie can outlive the
  // process (in-memory store restarts) or hold a malformed id. Resolve to
  // "no user" so the request gets a clean 401 instead of a 500.
  passport.deserializeUser(async (id, done) => {
    try {
      const user = await findUserById(id as string);
      done(null, user);
    } catch (err) {
      done(err);
    }
  });

  app.post("/api/auth/register", rateLimit(20, 15 * 60 * 1000), async (req, res) => {
    const { username, password } = req.body;
    // Trim the address here so a stray space never becomes part of the stored
    // email. Case is left alone: older accounts already hold mixed-case ones.
    const email = normalizeEmail(
      typeof req.body.email === "string" ? req.body.email : "",
    );
    // Referral: capture the code before anything else can fail. Attribution
    // must survive a failed attempt, so it rides on the session cookie and
    // resolves at the moment the account actually lands.
    if (req.body.referredBy) {
      (req.session as any).referredByCode = String(req.body.referredBy).toUpperCase().trim();
    }
    // Role is limited to self-serve signup choices. admin is never
    // assignable here; platform admins are created by the seed only.
    const role = req.body.role === "organizer" ? "organizer" : "user";
    if (req.body.acceptedTerms !== true) {
      return res.status(400).json({ message: "You must accept the terms of service and privacy policy" });
    }
    if (typeof username !== "string" || username.trim().length < 3) {
      return res.status(400).json({ message: "Pick a username with at least 3 characters." });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ message: EMAIL_HINT });
    }
    if (typeof password !== "string" || password.length < 8) {
      return res.status(400).json({ message: "Use a password with at least 8 characters." });
    }
    // Optional at signup: the name guests see on tickets, or the brand an
    // organizer runs events as. Editable later from settings.
    const displayName =
      typeof req.body.displayName === "string" && req.body.displayName.trim()
        ? req.body.displayName.trim().slice(0, 80)
        : undefined;
    // Optional support contact for organizers and vendors. Never rendered
    // publicly; used on gate-day questions and vendor enquiries.
    const phone =
      typeof req.body.phone === "string" && req.body.phone.trim()
        ? req.body.phone.trim().slice(0, 24)
        : undefined;
    try {
      const existing = usingDevStore()
        ? devUsersByUsername.get(String(username).toLowerCase()) ||
          Array.from(devUsersByUsername.values()).find(
            (u) => u.email === String(email)
          )
        : await User.findOne({ $or: [{ username }, { email }] });
      if (existing) {
        return res.status(400).json({
          message:
            "That username or email already has an account. Sign in instead, or pick a different username.",
        });
      }
      const hashedPassword = await bcrypt.hash(password, 10);
      if (usingDevStore()) {
        const user: DevUser = {
          _id: "dev-user-" + Date.now().toString(36),
          username,
          email,
          password: hashedPassword,
          role: role || "user",
          createdAt: new Date(),
        };
        devUsersByUsername.set(username.toLowerCase(), user);
        devUsersById.set(user._id, user);
        return req.login(user, (err) => {
          if (err) return res.status(500).json({ message: "Login failed after registration" });
          res.status(201).json(safeUser(user));
        });
      }
      // Resolve the referral now that signup actually succeeded. The code
      // was stashed on the session at request start.
      let referrerId: string | undefined;
      const stash = (req.session as any)?.referredByCode;
      if (stash) {
        try {
          const { findUserIdByCode } = await import("./referrals");
          referrerId = (await findUserIdByCode(stash)) || undefined;
        } catch {
          // A bad referral code never blocks a signup.
        }
      }
      // The Founder offer is closed (see shared/founder.ts): new accounts get
      // no perk unless it is reopened there.
      const founderVoucher =
        FOUNDER_OFFER_OPEN && (role === "organizer" || isFounderCode(req.body.founderVoucher))
          ? FOUNDER_CODE
          : undefined;

      const user = new User({
        username,
        email,
        password: hashedPassword,
        role: role || "user",
        ...(displayName ? { displayName } : {}),
        ...(phone ? { phone } : {}),
        ...(referrerId ? { referredBy: referrerId } : {}),
        ...(founderVoucher ? { founderVoucher, waivedTicketCount: 0 } : {}),
        referralCode: generateReferralCode(),
        termsAcceptedAt: new Date(), // consent record, NDPA audit trail
      });
      await user.save();
      (req.session as any).referredByCode = undefined;
      // Welcome email is fire-and-forget: signup must never wait on email.
      // The audience decides the variant: organizers get dashboard next steps,
      // vendors get profile setup guidance, attendees get discovery.
      const audience = req.body.audience;
      const emailRole: "user" | "organizer" | "vendor" =
        audience === "vendor" ? "vendor" : role === "organizer" ? "organizer" : "user";
      if (process.env.RESEND_API_KEY) {
        import("./emails")
          .then(({ sendWelcomeEmail }) =>
            sendWelcomeEmail(
              { name: String(displayName || username), email: String(email) },
              emailRole,
            ),
          )
          .catch((e) => console.error("Welcome email failed:", e));
      }
      req.login(user, (err) => {
        if (err)
          return res.status(500).json({
            message:
              "Your account was created, but signing you in did not work. Sign in from the login tab.",
          });
        res.status(201).json(safeUser(user));
      });
    } catch (err: any) {
      console.error("Registration failed:", err);
      res.status(500).json({
        message: "We could not create your account just now. Try again in a moment.",
      });
    }
  });

  // Passport's default failure answer is a plain-text "Unauthorized" body,
  // which the sign-in form could only ever render as a JSON parse error. The
  // custom callback below always answers with a readable message.
  app.post("/api/auth/login", rateLimit(30, 15 * 60 * 1000), (req, res, next) => {
    passport.authenticate("local", (err: any, user: any, info: any) => {
      if (err) return next(err);
      if (!user) {
        return res.status(401).json({
          message:
            info?.message || "Wrong username or password. Check both, then try again.",
        });
      }
      req.login(user, (loginErr) => {
        if (loginErr) return next(loginErr);
        res.json(safeUser(user));
      });
    })(req, res, next);
  });

  // ── Forgot password ──
  // Always answers the same way so the form cannot be used to find out who
  // has an account. A real account gets an email with a single-use link
  // (1 hour) and a reminder of its username, since sign-in is by username.
  app.post("/api/auth/forgot-password", rateLimit(8, 15 * 60 * 1000), async (req, res) => {
    const generic = { ok: true, message: "If an account matches, a reset link is on its way. Check your inbox and spam folder." };
    const raw = typeof req.body?.identifier === "string" ? req.body.identifier.trim() : "";
    if (!raw) return res.status(400).json({ message: "Enter your email or username." });
    try {
      const email = normalizeEmail(raw);
      const user: any = await User.findOne(
        isValidEmail(email) ? { email: new RegExp(`^${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") } : { username: new RegExp(`^${escapeRe(raw)}$`, "i") },
      );
      if (!user || user.deletedAt || !user.email) return res.json(generic);
      const token = crypto.randomBytes(32).toString("base64url");
      user.resetTokenHash = crypto.createHash("sha256").update(token).digest("hex");
      user.resetTokenExpires = new Date(Date.now() + 60 * 60 * 1000);
      await user.save();
      const base = (process.env.PUBLIC_APP_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
      const { sendPasswordResetEmail } = await import("./emails");
      await sendPasswordResetEmail(
        { name: user.displayName || user.username, email: user.email },
        { username: user.username, link: `${base}/reset-password?token=${token}` },
      );
      res.json(generic);
    } catch (err: any) {
      console.error("[auth] forgot-password failed:", err?.message);
      res.json(generic);
    }
  });

  app.post("/api/auth/reset-password", rateLimit(10, 15 * 60 * 1000), async (req, res) => {
    const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!token) return res.status(400).json({ message: "This reset link is incomplete. Request a new one." });
    if (password.length < 8) return res.status(400).json({ message: "Use at least 8 characters for your new password." });
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const user: any = await User.findOne({ resetTokenHash: hash, resetTokenExpires: { $gt: new Date() } });
    if (!user || user.deletedAt) {
      return res.status(400).json({ message: "This reset link has expired or was already used. Request a new one." });
    }
    user.password = await bcrypt.hash(password, 10);
    user.resetTokenHash = null;
    user.resetTokenExpires = null;
    await user.save();
    res.json({ ok: true, username: user.username, message: "Password updated. Sign in with your new password." });
  });

  app.post("/api/auth/logout", (req, res, next) => {
    req.logout((err) => {
      if (err) return next(err);
      res.sendStatus(200);
    });
  });

  app.get("/api/auth/user", (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Not logged in" });
    res.json(safeUser(req.user));
  });

  // ── Referrals: a code per account, one endpoint to read your own ──
  app.get("/api/referrals/me", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Not logged in" });
    const me = req.user as any;
    const fresh = await User.findById(me._id).select("referralCode referredBy displayName username").lean();
    if (!fresh) return res.status(404).json({ message: "Account not found" });
    // Self-heal: accounts from before the program get a code on first read.
    let code = (fresh as any).referralCode;
    if (!code) {
      code = generateReferralCode();
      await User.updateOne({ _id: fresh._id }, { $set: { referralCode: code } }).catch(() => {});
    }
    const base = process.env.PUBLIC_APP_URL || `${req.protocol}://${req.get("host")}`;
    const invites = await User.countDocuments({ referredBy: String(fresh._id) }).catch(() => 0);
    return res.json({
      code,
      link: `${base}/r/${code}`,
      invites: invites || 0,
      referredBy: (fresh as any).referredBy || null,
    });
  });

  // ── Become organizer: seamless 1-click upgrade for attendee accounts ──
  app.post("/api/user/become-organizer", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Sign in first" });
    const me = req.user as any;
    const user = await User.findById(me._id);
    if (!user) return res.status(404).json({ message: "Account not found" });

    if (user.role === "user") {
      user.role = "organizer";
      // Founder perk on activation, only while the offer is open.
      if (FOUNDER_OFFER_OPEN && !user.founderVoucher) {
        user.founderVoucher = FOUNDER_CODE;
        user.waivedTicketCount = 0;
      }
      await user.save();
    }
    return res.json(safeUser(user));
  });
}
