import React, { Suspense, lazy, useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm, useFieldArray } from "react-hook-form";
import { insertEventSchema, insertDraftEventSchema, type InsertEvent } from "@shared/schema";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage, FormDescription } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FlyerExtractPanel } from "@/components/FlyerExtractPanel";
import { EventPreview } from "@/components/EventPreview";
import { CopySuggest } from "@/components/CopySuggest";
// The studio pulls in Konva and the flyer fonts: load it only when an organizer opens it.
const FlyerStudio = lazy(() => import("@/components/FlyerStudio").then((m) => ({ default: m.FlyerStudio })));
import { Textarea } from "@/components/ui/textarea";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { format } from "date-fns";
import { CalendarIcon, Loader2, Image as ImageIcon, X, Plus, Trash2, Eye, Video, Upload, Check, AlertCircle, CheckCircle2, Link as LinkIcon, MessageCircle } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { themePresets, accentOverrides } from "@shared/themes";
import { ThemePresetCard } from "@/components/ThemePicker";

interface EventFormProps {
  initialData?: Partial<InsertEvent>;
  onSubmit: (data: InsertEvent) => void;
  isLoading?: boolean;
  /** Editing a live event hides Save-as-draft: it would unpublish it. */
  allowDraft?: boolean;
}

const EVENT_TYPES: { value: string; label: string }[] = [
  { value: "party", label: "Party" },
  { value: "concert", label: "Concert" },
  { value: "house_party", label: "House Party" },
  { value: "wedding", label: "Wedding" },
  { value: "birthday", label: "Birthday" },
  { value: "corporate", label: "Corporate Event" },
  { value: "festival", label: "Festival" },
  { value: "brunch", label: "Brunch" },
  { value: "private_gathering", label: "Private Gathering" },
  { value: "conference", label: "Conference" },
  { value: "comedy_show", label: "Comedy Show" },
  { value: "art_exhibition", label: "Art Exhibition" },
  { value: "other", label: "Other" },
];

/** Returns `day` with its clock set to "HH:mm". */
function withTime(day: Date, hhmm: string): Date {
  const [h, m] = hhmm.split(":").map((n) => parseInt(n, 10) || 0);
  const d = new Date(day);
  d.setHours(h, m, 0, 0);
  return d;
}

/** A tier's stored ISO sale date as a datetime-local value ("" when unset). */
function toLocalInput(iso: unknown): string {
  if (typeof iso !== "string" || !iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : format(d, "yyyy-MM-dd'T'HH:mm");
}

/** End clock time on the start's day; earlier than the start means the next morning. */
function endAfterStart(start: Date, hhmm: string): Date {
  const d = withTime(start, hhmm);
  if (d.getTime() <= start.getTime()) d.setDate(d.getDate() + 1);
  return d;
}

/** 6pm by default; for a same-day event already past 6pm, the next full hour. */
function defaultStartTime(day: Date): string {
  const now = new Date();
  if (day.toDateString() === now.toDateString() && now.getHours() >= 18) {
    const next = Math.min(now.getHours() + 1, 23);
    return `${String(next).padStart(2, "0")}:00`;
  }
  return "18:00";
}

const VISIBILITY_OPTIONS: { value: string; label: string; hint: string }[] = [
  { value: "public", label: "Public", hint: "Listed on the platform. Anyone can find it and buy tickets." },
  { value: "unlisted", label: "Unlisted", hint: "Off the listing. Only people with the link can open it." },
  { value: "invite_only", label: "Invite Only", hint: "Guests need an access code or a personal invite link." },
];

export function EventForm({ initialData, onSubmit, isLoading, allowDraft = true }: EventFormProps) {
  const form = useForm<InsertEvent>({
    resolver: zodResolver(insertEventSchema),
    defaultValues: {
      title: "",
      description: "",
      location: "",
      price: 0,
      capacity: 0,
      imageUrl: "",
      // No default date: a placeholder nudges the organizer to pick the real
      // one. Defaulting to "today" published stale one-day events that sat
      // on the listing with an EXPIRED chip.
      date: null as unknown as Date,
      isFeatured: false,
      status: "published",
      sponsorPackages: "[]",
      vendorPackages: "[]",
      sponsorsEnabled: true,
      vendorsEnabled: true,
      ticketTypes: "[]",
      showRemainingCounts: true,
      showAttendeeCount: false,
      waitlistEnabled: false,
      guestCheckout: true,
      buyerPaysFee: false,
      buyerPaysProcessing: false,
      ageLimit: null,
      endsText: null,
      endsAt: null,
      dressCode: null,
      refundPolicy: null,
      promoCodesPublic: false,
      checkoutFields: { phone: false, tableNote: true, dietaryNote: false },
      branding: null,
      theme: null,
      visibility: "public",
      accessCode: null,
      eventType: "party",
      eventTypeLabel: null,
      whatsappGroupUrl: initialData?.whatsappGroupUrl || "",
      ...initialData,
    },
  });

  const [ticketTypes, setTicketTypes] = useState<any[]>(
    initialData?.ticketTypes ? JSON.parse(initialData.ticketTypes) : []
  );

  // The flyer-extraction panel lives outside the form element but fills the
  // same tier editor, so the setter is shared through the form context.
  (form as any)._ticketTypesSetter = setTicketTypes;

  const addTicketType = () => {
    setTicketTypes([...ticketTypes, { name: "", price: 0, capacity: 0, sold: 0 }]);
  };

  const addFreeTicketType = () => {
    setTicketTypes([...ticketTypes, { name: "Free RSVP", price: 0, capacity: 50, sold: 0 }]);
  };

  // Editing: saved tiers fold into one-line summaries so the page is not a
  // wall of inputs; a tier opens when tapped, and new tiers start open.
  const [collapsedTiers, setCollapsedTiers] = useState<Set<number>>(() => {
    if (!initialData?.ticketTypes) return new Set();
    try {
      const saved = JSON.parse(initialData.ticketTypes);
      return new Set(Array.isArray(saved) ? saved.map((_: any, i: number) => i) : []);
    } catch {
      return new Set();
    }
  });
  const setTierOpen = (index: number, open: boolean) =>
    setCollapsedTiers((prev) => {
      const next = new Set(prev);
      if (open) next.delete(index); else next.add(index);
      return next;
    });

  const removeTicketType = (index: number) => {
    setTicketTypes(ticketTypes.filter((_, i) => i !== index));
    // Keep the folded state attached to the right tiers after the shift.
    setCollapsedTiers((prev) => new Set(Array.from(prev).filter((i) => i !== index).map((i) => (i > index ? i - 1 : i))));
  };

  const updateTicketType = (index: number, field: string, value: any) => {
    const newTypes = [...ticketTypes];
    const before = newTypes[index]?.name;
    newTypes[index] = { ...newTypes[index], [field]: value };
    // Renaming a ticket keeps its add-ons attached to it.
    if (field === "name" && before) {
      for (let j = 0; j < newTypes.length; j++) {
        if (newTypes[j]?.addonFor === before) newTypes[j] = { ...newTypes[j], addonFor: value };
      }
    }
    setTicketTypes(newTypes);
  };

  const [gallery, setGallery] = useState<string[]>(() => {
    try {
      return initialData?.gallery ? JSON.parse(initialData.gallery) : [];
    } catch {
      return [];
    }
  });

  const [pastEventVideos, setPastEventVideos] = useState<string[]>(() => {
    try {
      return initialData?.pastEventVideos ? JSON.parse(initialData.pastEventVideos) : [];
    } catch {
      return [];
    }
  });

  const [galleryKind, setGalleryKind] = useState<"past" | "venue">(
    (initialData as any)?.galleryKind === "venue" ? "venue" : "past",
  );
  const [galleryUrlDraft, setGalleryUrlDraft] = useState("");
  const [videoUrlDraft, setVideoUrlDraft] = useState("");
  const [isUploadingGallery, setIsUploadingGallery] = useState(false);

  // Creative Studio: design a cover without a designer, applied straight into
  // the imageUrl field through a real upload (never a data URL).
  const [studioOpen, setStudioOpen] = useState(false);
  const { toast } = useToast();
  const [isUploadingFlyer, setIsUploadingFlyer] = useState(false);
  const [isUploadingLogo, setIsUploadingLogo] = useState(false);
  const [flyerTab, setFlyerTab] = useState<"upload" | "url">("upload");
  const [logoTab, setLogoTab] = useState<"upload" | "url">("upload");

  const uploadFlyerFile = async (file: File, onChange: (url: string) => void) => {
    if (!file || !file.type.startsWith("image/")) {
      toast({ title: "Invalid file", description: "Please choose an image file (PNG, JPG, WEBP).", variant: "destructive" });
      return;
    }
    setIsUploadingFlyer(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/uploads/portfolio", {
        method: "POST",
        credentials: "include",
        body: fd,
      });
      if (res.ok) {
        const data = await res.json();
        if (data.url) {
          onChange(data.url);
          toast({ title: "Flyer uploaded successfully" });
        }
      } else {
        const err = await res.json().catch(() => ({}));
        toast({ title: "Upload failed", description: err.message || "Could not upload image.", variant: "destructive" });
      }
    } catch (e: any) {
      toast({ title: "Upload failed", description: e.message || "Network error.", variant: "destructive" });
    } finally {
      setIsUploadingFlyer(false);
    }
  };

  const uploadLogoFile = async (file: File) => {
    if (!file || !file.type.startsWith("image/")) {
      toast({ title: "Invalid file", description: "Please choose an image file (PNG, JPG, WEBP).", variant: "destructive" });
      return;
    }
    setIsUploadingLogo(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/uploads/portfolio", {
        method: "POST",
        credentials: "include",
        body: fd,
      });
      if (res.ok) {
        const data = await res.json();
        if (data.url) {
          setBranding({ logoUrl: data.url });
          toast({ title: "Logo uploaded successfully" });
        }
      } else {
        const err = await res.json().catch(() => ({}));
        toast({ title: "Upload failed", description: err.message || "Could not upload logo.", variant: "destructive" });
      }
    } catch (e: any) {
      toast({ title: "Upload failed", description: e.message || "Network error.", variant: "destructive" });
    } finally {
      setIsUploadingLogo(false);
    }
  };

  const watchedTitle = form.watch("title");
  const watchedDate = form.watch("date");
  const watchedLocation = form.watch("location");
  const watchedImageUrl = form.watch("imageUrl");
  const watchedDescription = form.watch("description");
  const watchedEventType = form.watch("eventType");
  // Phones get the live preview as a full-screen sheet; wide screens show it beside the form.
  const [previewOpen, setPreviewOpen] = useState(false);

  // Date and start time live in one Date value. The calendar used to save
  // midnight, so an event created today for 8pm stopped selling at 6am.
  const [dateOpen, setDateOpen] = useState(false);
  const parsedDate = watchedDate ? new Date(watchedDate) : null;
  const hasDate = !!parsedDate && !isNaN(parsedDate.getTime());
  const timeValue = hasDate ? format(parsedDate!, "HH:mm") : "";
  const startsToday = hasDate && parsedDate!.toDateString() === new Date().toDateString();
  // A minute of slack so "now" does not flag while the organizer is typing.
  // Editing a running event is normal (push the end time, fix the start), so
  // a passed start only counts as a problem on a brand-new event.
  const isEditing = !!initialData;
  const startsInPast = !isEditing && hasDate && parsedDate!.getTime() < Date.now() - 60_000;
  const isRunning = isEditing && hasDate && parsedDate!.getTime() <= Date.now();

  // Moving the start keeps the chosen end clock time, re-rolled past the new start.
  const setStart = (next: Date) => {
    form.setValue("date", next, { shouldDirty: true, shouldValidate: true });
    const prevEnds = (form.getValues() as any).endsAt;
    const prev = prevEnds ? new Date(prevEnds) : null;
    if (prev && !isNaN(prev.getTime())) {
      form.setValue("endsAt" as any, endAfterStart(next, format(prev, "HH:mm")) as any, { shouldDirty: true });
    }
  };

  const checklistItems = [
    {
      id: "title",
      label: "Event Title",
      done: !!watchedTitle && String(watchedTitle).trim().length >= 3,
      desc: "At least 3 characters",
    },
    {
      id: "date",
      label: "Date & Time",
      done: hasDate && !startsInPast,
      desc: startsInPast ? "Start time has passed" : "Pick a date and start time",
    },
    {
      id: "location",
      label: "Venue / Location",
      done: !!watchedLocation && String(watchedLocation).trim().length >= 3,
      desc: "City or physical address",
    },
    {
      // The server refuses to publish without one, so the checklist says so too.
      id: "description",
      label: "Description",
      done: !!watchedDescription && String(watchedDescription).trim().length > 0,
      desc: "A line or two about the night",
    },
    {
      id: "imageUrl",
      label: "Flyer / Cover Image",
      done: !!watchedImageUrl && String(watchedImageUrl).trim().length > 0,
      desc: "Uploaded flyer or poster image",
    },
    {
      id: "tickets",
      label: "Ticket Tier",
      done: ticketTypes.some((t: any) => t.name?.trim() && Number(t.capacity) > 0),
      desc: "At least 1 ticket tier with capacity",
    },
  ];

  const completedCount = checklistItems.filter((item) => item.done).length;
  const remainingItems = checklistItems.filter((item) => !item.done);
  const isPublishReady = remainingItems.length === 0;

  const handleFormSubmit = (data: InsertEvent) => {
    // Only new events are blocked: editing one that already ran must still save.
    if (startsInPast) {
      form.setError("date", { message: "That start time has passed. Pick a later time." });
      return;
    }
    const endsMs = (data as any).endsAt ? new Date((data as any).endsAt).getTime() : NaN;
    if (!isNaN(endsMs) && hasDate && endsMs <= parsedDate!.getTime()) {
      form.setError("endsAt" as any, { message: "The end time must be after the start time." });
      return;
    }
    if (data.eventType === "other" && !String(data.eventTypeLabel || "").trim()) {
      form.setError("eventTypeLabel", { message: "Say what kind of event it is" });
      return;
    }
    onSubmit({
      ...data,
      ticketTypes: JSON.stringify(ticketTypes),
      checkoutFields,
      gallery: JSON.stringify(gallery),
      galleryKind,
      pastEventVideos: JSON.stringify(pastEventVideos),
    });
  };

  // Drafts skip the full-validation path server side: only a title is
  // required, so an organizer can park an early announcement and finish it
  // later from Manage Event.
  // Drafts skip full validation on purpose: only a title is required so an
  // organizer can park an early announcement and finish it later. Validating
  // against the draft schema (not the publish schema) is what makes that
  // work; the publish gate re-checks completeness on the server.
  const handleDraftSubmit = () => {
    const values = form.getValues();
    if (!values.title || !String(values.title).trim()) {
      form.setError("title", { message: "Give the event a title first" });
      return;
    }
    // The form boots with no date ("Pick a date"). A draft may omit it -
    // that is the point of defaulting to nothing instead of "today", which
    // used to publish stale listings wearing an EXPIRED chip.
    const draftValues = { ...values, status: "draft" as const };
    if (!draftValues.date) delete (draftValues as any).date;
    const draftCheck = insertDraftEventSchema.safeParse(draftValues);
    if (!draftCheck.success) {
      const first = draftCheck.error.errors[0];
      if (first.path[0]) form.setError(first.path[0] as keyof InsertEvent, { message: first.message });
      return;
    }
    onSubmit({
      ...draftValues,
      ticketTypes: JSON.stringify(ticketTypes),
      checkoutFields,
      gallery: JSON.stringify(gallery),
      galleryKind,
      pastEventVideos: JSON.stringify(pastEventVideos),
    } as InsertEvent);
  };

  const [checkoutFields, setCheckoutFields] = useState<any>(
    (initialData as any)?.checkoutFields || { phone: false, tableNote: true, dietaryNote: false }
  );
  const toggleField = (key: string, v: boolean) =>
    setCheckoutFields((prev: any) => ({ ...prev, [key]: v }));

  const branding = (form.watch("branding") || {}) as any;
  const setBranding = (patch: any) => form.setValue("branding", { ...branding, ...patch });

  // Accepts E3B23C, e3b23c, #e3b23c while typing; stores #E3B23C.
  const normalizeHex = (raw: string) => {
    const v = raw.trim().replace(/^#/, "");
    if (/^[0-9a-fA-F]{6}$/.test(v)) return ("#" + v).toUpperCase();
    return raw.toUpperCase();
  };

  // A small row: one switch with its label and a one-line explanation.
  const ToggleRow = ({ id, label, hint, checked, onChange }: { id: string; label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) => (
    <div className="flex items-start justify-between gap-4 py-3.5 border-b border-white/5 last:border-0">
      <div className="min-w-0">
        <Label htmlFor={id} className="text-sm font-medium text-white cursor-pointer">{label}</Label>
        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">{hint}</p>
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onChange} className="mt-0.5 shrink-0" />
    </div>
  );

  const previewEl = (
    <EventPreview
      title={watchedTitle}
      date={watchedDate as any}
      location={watchedLocation}
      imageUrl={watchedImageUrl as any}
      ticketTypes={ticketTypes}
      accentHex={branding.accentHex}
      displayName={branding.displayName}
      typeLabel={EVENT_TYPES.find((t) => t.value === (watchedEventType || "party"))?.label}
    />
  );

  return (
    <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_340px] lg:gap-10 lg:items-start">
    <Form {...form}>
      <form onSubmit={form.handleSubmit(handleFormSubmit)} className="space-y-6 min-w-0">
        {/* Auto-fill from a flyer helps a new event; on edit it would sit on top of the real flyer upload. */}
        {!initialData && <FlyerExtractPanel />}
        {/* Section bar: jump straight to what you came to change, and save
            from anywhere instead of scrolling to the bottom. */}
        <div className="sticky top-[4.25rem] z-30 -mx-1 flex items-center gap-2 rounded-xl border border-white/10 bg-background/90 px-2 py-2 backdrop-blur-xl">
          <nav aria-label="Form sections" className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto no-scrollbar">
            {[
              ["ef-flyer", "Flyer"],
              ["ef-basics", "Basics"],
              ["ef-tickets", "Tickets"],
              ["ef-about", "About"],
              ["ef-settings", "Settings"],
              ["ef-look", "Page look"],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" })}
                className="press shrink-0 rounded-full border border-white/10 px-3 py-1.5 text-xs text-ink hover:border-gold/50 hover:text-gold"
              >
                {label}
              </button>
            ))}
          </nav>
          <Button
            type="button"
            variant="outline"
            onClick={() => setPreviewOpen(true)}
            className="press h-8 shrink-0 rounded-md border-white/15 px-2.5 text-xs text-ink hover:text-gold lg:hidden"
            aria-label="Preview the event page"
          >
            <Eye className="w-3.5 h-3.5" />
          </Button>
          {initialData && (
            <Button
              type="submit"
              disabled={isLoading}
              className="press h-8 shrink-0 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-gold-soft"
            >
              {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Save"}
            </Button>
          )}
        </div>
        {/* The flyer leads: it is the ad, it sets the page's colour, and guests
            judge the night by it. */}
        <div id="ef-flyer" className="scroll-mt-36" aria-hidden="true" />
        <FormField
          control={form.control}
          name="imageUrl"
          render={({ field }) => (
            <FormItem>
              <div className="flex items-center justify-between mb-2">
                <FormLabel className="text-white font-bold uppercase tracking-wider text-xs">
                  Event Flyer / Cover Image (start here)
                </FormLabel>
                <div className="flex items-center gap-1 rounded-lg border border-hairline p-0.5 bg-surface-2">
                  <button
                    type="button"
                    onClick={() => setFlyerTab("upload")}
                    className={cn(
                      "px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors",
                      flyerTab === "upload"
                        ? "bg-primary text-primary-foreground font-semibold"
                        : "text-muted-ink hover:text-white"
                    )}
                  >
                    Upload File
                  </button>
                  <button
                    type="button"
                    onClick={() => setFlyerTab("url")}
                    className={cn(
                      "px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors",
                      flyerTab === "url"
                        ? "bg-primary text-primary-foreground font-semibold"
                        : "text-muted-ink hover:text-white"
                    )}
                  >
                    Image URL
                  </button>
                </div>
              </div>

              <div className="space-y-3">
                {flyerTab === "upload" ? (
                  <div className="relative">
                    <input
                      id="event-form-flyer-file-upload"
                      type="file"
                      accept="image/*"
                      disabled={isUploadingFlyer}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) uploadFlyerFile(file, field.onChange);
                        e.target.value = "";
                      }}
                      className="sr-only"
                    />
                    <label
                      htmlFor="event-form-flyer-file-upload"
                      className={cn(
                        "flex flex-col items-center justify-center p-6 border-2 border-dashed rounded-xl cursor-pointer transition-colors text-center",
                        isUploadingFlyer
                          ? "border-gold/50 bg-gold/5 opacity-70"
                          : "border-hairline hover:border-gold/50 bg-surface-2/60 hover:bg-surface-2"
                      )}
                    >
                      {isUploadingFlyer ? (
                        <>
                          <Loader2 className="w-7 h-7 text-gold animate-spin mb-2" />
                          <p className="text-sm font-medium text-white">Uploading flyer to secure storage...</p>
                        </>
                      ) : (
                        <>
                          <div className="w-10 h-10 rounded-full bg-gold/10 text-gold flex items-center justify-center mb-2">
                            <Upload className="w-5 h-5" />
                          </div>
                          <p className="text-sm font-medium text-white">
                            Click to upload event flyer
                          </p>
                          <p className="text-xs text-muted-ink mt-1">
                            PNG, JPG, or WEBP up to 50MB (portrait 9:16 or square 1:1 works best)
                          </p>
                        </>
                      )}
                    </label>
                  </div>
                ) : (
                  <FormControl>
                    <Input
                      {...field}
                      placeholder="https://... direct image URL"
                      className="h-12 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary text-base"
                    />
                  </FormControl>
                )}

                <div className="flex items-center justify-between gap-3 pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setStudioOpen(true)}
                    className="press flex-1 h-10 border-gold/40 text-gold hover:bg-gold/10 rounded-lg text-xs font-medium"
                  >
                    <ImageIcon className="w-3.5 h-3.5 mr-1.5 shrink-0" />
                    Design in Studio, no flyer needed
                  </Button>
                </div>

                {field.value && (
                  <div className="relative h-56 rounded-xl overflow-hidden border border-hairline group bg-surface-2">
                    <img src={field.value} alt="Event flyer preview" className="w-full h-full object-contain" />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-transparent opacity-0 group-hover:opacity-100 transition-opacity flex items-end justify-between p-3">
                      <span className="text-xs text-white/90 font-medium truncate max-w-[80%]">
                        {field.value.startsWith("http") || field.value.startsWith("/uploads") ? field.value : "Attached Flyer"}
                      </span>
                      <Button
                        type="button"
                        variant="destructive"
                        size="icon"
                        className="h-7 w-7 rounded-full"
                        onClick={() => field.onChange("")}
                        aria-label="Remove flyer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  </div>
                )}
              </div>
              <FormMessage />
            </FormItem>
          )}
        />

        <div id="ef-basics" className="scroll-mt-36" aria-hidden="true" />
        <FormField
          control={form.control}
          name="title"
          render={({ field }) => (
            <FormItem>
              <FormLabel className="text-white font-bold uppercase tracking-wider text-xs">Event Title</FormLabel>
              <FormControl>
                <Input {...field} className="h-12 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary transition-all text-base" placeholder="Enter event title" />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <FormField
            control={form.control}
            name="eventType"
            render={({ field }) => (
              <FormItem>
                <FormLabel className="text-white font-bold uppercase tracking-wider text-xs">Event Type</FormLabel>
                <Select
                  onValueChange={field.onChange}
                  value={field.value || "party"}
                >
                  <FormControl>
                    <SelectTrigger className="h-12 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary transition-all">
                      <SelectValue placeholder="What kind of event is it?" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {EVENT_TYPES.map((t) => (
                      <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            )}
          />

          {/* Sits right beside the type picker so it is seen the moment
              "Other" is chosen, not below the fold. */}
          {watchedEventType === "other" ? (
            <FormField
              control={form.control}
              name="eventTypeLabel"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-white font-bold uppercase tracking-wider text-xs">What kind of event?</FormLabel>
                  <FormControl>
                    <Input {...field} value={field.value || ""} autoFocus className="h-12 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary text-base" placeholder="e.g. Album Listening Party" maxLength={40} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          ) : (
            <div className="hidden md:block" aria-hidden="true" />
          )}

          <FormField
            control={form.control}
            name="date"
            render={({ field }) => (
              <FormItem className="flex flex-col">
                <FormLabel className="text-white font-bold uppercase tracking-wider text-xs">Date</FormLabel>
                <Popover open={dateOpen} onOpenChange={setDateOpen}>
                  <PopoverTrigger asChild>
                    <FormControl>
                      <Button
                        variant={"outline"}
                        className={cn(
                          "h-12 pl-3 text-left font-normal bg-white/5 border-white/10 text-white rounded-xl hover:bg-white/10",
                          !field.value && "text-muted-foreground"
                        )}
                      >
                        {field.value ? (
                          format(new Date(field.value), "EEE, d MMM yyyy")
                        ) : (
                          <span>Pick a date</span>
                        )}
                        <CalendarIcon className="ml-auto h-4 w-4 opacity-50" />
                      </Button>
                    </FormControl>
                  </PopoverTrigger>
                  <PopoverContent className="w-auto p-0" align="start">
                    <Calendar
                      mode="single"
                      selected={field.value ? new Date(field.value) : undefined}
                      onSelect={(day) => {
                        if (!day) return;
                        setStart(withTime(day, timeValue || defaultStartTime(day)));
                        setDateOpen(false);
                      }}
                      disabled={(date) =>
                        !isEditing && date < new Date(new Date().setHours(0, 0, 0, 0))
                      }
                      initialFocus
                    />
                  </PopoverContent>
                </Popover>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormItem className="flex flex-col">
            <FormLabel htmlFor="event-start-time" className="text-white font-bold uppercase tracking-wider text-xs">Start time</FormLabel>
            <Input
              id="event-start-time"
              type="time"
              step={300}
              value={timeValue}
              onChange={(e) => {
                const t = e.target.value;
                if (!t) return;
                const base = watchedDate ? new Date(watchedDate) : new Date();
                setStart(withTime(base, t));
              }}
              className="h-12 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary text-base [color-scheme:dark]"
            />
            {isRunning ? (
              <p className="text-xs text-gold">This event has started. You can still change its times and save.</p>
            ) : startsInPast ? (
              <p className="text-xs text-red-400">That time has already passed today. Pick a later time.</p>
            ) : startsToday ? (
              <p className="text-xs text-gold">Happening today. Tickets sell until the event starts, and up to 6 hours after.</p>
            ) : (
              <p className="text-xs text-muted-foreground">When doors open. Guests see this on their ticket.</p>
            )}
          </FormItem>

          <FormField
            control={form.control}
            name={"endsAt" as any}
            render={({ field }) => {
              const ends = field.value ? new Date(field.value as any) : null;
              const validEnds = !!ends && !isNaN(ends.getTime());
              const nextDay = validEnds && hasDate && ends!.toDateString() !== parsedDate!.toDateString();
              return (
                <FormItem className="md:col-span-2">
                  <FormLabel htmlFor="event-end-time" className="text-white font-bold uppercase tracking-wider text-xs">Ends at (optional)</FormLabel>
                  <div className="flex gap-2">
                    <FormControl>
                      <Input
                        id="event-end-time"
                        type="time"
                        step={300}
                        disabled={!hasDate}
                        value={validEnds ? format(ends!, "HH:mm") : ""}
                        onChange={(e) => {
                          const t = e.target.value;
                          if (!t || !hasDate) return;
                          field.onChange(endAfterStart(parsedDate!, t));
                        }}
                        className="h-12 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary text-base [color-scheme:dark]"
                      />
                    </FormControl>
                    {validEnds && (
                      <Button type="button" variant="outline" className="h-12 border-white/15 text-white hover:bg-white/10" onClick={() => field.onChange(null)}>
                        Clear
                      </Button>
                    )}
                  </div>
                  {!hasDate ? (
                    <p className="text-xs text-muted-foreground">Pick the date and start time first.</p>
                  ) : validEnds ? (
                    <p className="text-xs text-gold">
                      Ends {format(ends!, "EEE d MMM, h:mm a")}{nextDay ? " (next morning)" : ""}. Tickets sell until then, including at the door.
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      Tickets sell until this time. Left empty, sales close 6 hours after the start.
                      For a party that goes till dawn, enter e.g. 6:00 AM and it rolls to the next morning.
                    </p>
                  )}
                  <FormMessage />
                </FormItem>
              );
            }}
          />

          <FormField
            control={form.control}
            name="location"
            render={({ field }) => (
              <FormItem className="md:col-span-2">
                <FormLabel className="text-white font-bold uppercase tracking-wider text-xs">Location</FormLabel>
                <FormControl>
                  <Input {...field} className="h-12 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary text-base" placeholder="Venue name and area, e.g. Eko Hotel, Victoria Island" />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        {/* Visibility: who can find and open this event. */}
        <FormField
          control={form.control}
          name="visibility"
          render={({ field }) => (
            <FormItem>
              <FormLabel className="text-white font-bold uppercase tracking-wider text-xs">Event Visibility</FormLabel>
              <FormControl>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {VISIBILITY_OPTIONS.map((opt) => {
                    const selected = (field.value || "public") === opt.value;
                    return (
                      <button
                        type="button"
                        key={opt.value}
                        onClick={() => field.onChange(opt.value)}
                        className={`text-left rounded-xl border p-4 transition-all cursor-pointer ${
                          selected
                            ? "border-primary bg-primary/10"
                            : "border-white/10 bg-white/5 hover:border-white/25"
                        }`}
                      >
                        <span className={`block font-bold text-sm ${selected ? "text-primary" : "text-white"}`}>{opt.label}</span>
                        <span className="block mt-1 text-xs text-muted-foreground leading-relaxed">{opt.hint}</span>
                      </button>
                    );
                  })}
                </div>
              </FormControl>
              <FormDescription className="text-xs text-muted-foreground mt-2">
                You can change this any time. Invite-only events ask guests for an access code.
              </FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />

        {form.watch("visibility") === "invite_only" && (
          <FormField
            control={form.control}
            name="accessCode"
            render={({ field }) => (
              <FormItem>
                <FormLabel className="text-white font-bold uppercase tracking-wider text-xs">Access Code</FormLabel>
                <div className="flex gap-2">
                  <FormControl>
                    <Input
                      {...field}
                      value={field.value || ""}
                      onChange={(e) => field.onChange(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8))}
                      className="h-12 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary font-mono tracking-widest"
                      placeholder="6-character code"
                    />
                  </FormControl>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-12 border-white/15 text-white hover:bg-white/10"
                    onClick={() => {
                      const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
                      let code = "";
                      for (let i = 0; i < 6; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
                      field.onChange(code);
                    }}
                  >
                    Generate
                  </Button>
                </div>
                <FormDescription className="text-xs text-muted-foreground">
                  Share this with your guest list. Guests enter it once to open the page. You can also send personal invite links from Manage Event, which skip the code entirely.
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
        <div id="ef-tickets" className="space-y-4 scroll-mt-36">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div>
              <h3 className="text-white font-bold uppercase tracking-wider text-sm">Ticket Types</h3>
              <p className="text-xs text-muted-ink">Create free RSVP passes (Price: ₦0) or paid tiers.</p>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                onClick={addFreeTicketType}
                variant="outline"
                size="sm"
                className="press border-gold/40 text-gold hover:bg-gold/10 text-xs"
              >
                <Plus className="w-3.5 h-3.5 mr-1" /> + Free RSVP Tier
              </Button>
              <Button
                type="button"
                onClick={addTicketType}
                variant="outline"
                size="sm"
                className="press border-primary text-primary hover:bg-primary hover:text-background text-xs"
              >
                <Plus className="w-3.5 h-3.5 mr-1" /> Add Ticket Tier
              </Button>
            </div>
          </div>
          <div className="space-y-4">
            {ticketTypes.map((type, index) => {
              const isFreeTier = Number(type.price || 0) === 0;
              const badWindow = typeof type.saleOpen === "string" && !!type.saleClose && Date.parse(type.saleClose) <= Date.parse(type.saleOpen);
              if (collapsedTiers.has(index) && !badWindow && type.name?.trim()) {
                const sold = Number(type.sold || 0);
                const windowText = type.saleClose
                  ? `Sales end ${new Date(type.saleClose).toLocaleDateString("en-NG", { day: "numeric", month: "short" })}`
                  : typeof type.saleOpen === "string" && type.saleOpen
                    ? `On sale ${new Date(type.saleOpen).toLocaleDateString("en-NG", { day: "numeric", month: "short" })}`
                    : "Sells until the event";
                return (
                  <button
                    key={index}
                    type="button"
                    onClick={() => setTierOpen(index, true)}
                    className="press flex w-full items-center gap-3 rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-left hover:border-gold/40"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-ink">{type.name}</span>
                      <span className="block text-xs text-muted-ink">
                        {isFreeTier ? "Free" : `₦${Math.round(Number(type.price) / 100).toLocaleString("en-NG")}`}
                        {" · "}{Number(type.capacity || 0).toLocaleString("en-NG")} tickets
                        {sold > 0 ? ` · ${sold.toLocaleString("en-NG")} sold` : ""}
                        {" · "}{windowText}
                      </span>
                    </span>
                    <span className="shrink-0 text-xs font-medium text-gold">Edit</span>
                  </button>
                );
              }
              return (
                <Card key={index} className="bg-white/5 border-white/10 p-4">
                  <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <label className="text-xs text-muted-foreground uppercase font-bold">Tier Name</label>
                        {/* A blank new tier is not "free" yet, just unpriced. */}
                        {isFreeTier && (type.name?.trim() || Number(type.capacity) > 0) && (
                          <span className="text-[10px] uppercase font-bold px-1.5 py-0.5 rounded bg-green-500/10 text-green-400 border border-green-500/20">
                            Free Entry
                          </span>
                        )}
                      </div>
                      <Input 
                        value={type.name} 
                        placeholder="e.g. Free RSVP or VIP"
                        onChange={(e) => updateTicketType(index, 'name', e.target.value)}
                        className="bg-background border-white/10"
                      />
                    </div>
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <label className="text-xs text-muted-foreground uppercase font-bold">Price (₦ · 0 for Free)</label>
                        {!isFreeTier && (
                          <button
                            type="button"
                            onClick={() => updateTicketType(index, 'price', 0)}
                            className="text-[10px] text-gold hover:underline"
                          >
                            Set Free
                          </button>
                        )}
                      </div>
                      <Input 
                        type="number"
                        min="0"
                        inputMode="numeric"
                        // Stored in kobo like every money figure; typed and shown in naira.
                        // 0 shows as an empty box (the Free Entry badge says it is free), so a
                        // stuck "0" never ends up in front of what the organizer types.
                        value={type.price ? Math.round(Number(type.price) / 100) : ""}
                        placeholder="e.g. 6000"
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => {
                          const naira = e.target.value === "" ? 0 : Math.max(0, parseInt(e.target.value, 10) || 0);
                          updateTicketType(index, 'price', naira * 100);
                        }}
                        className="bg-background border-white/10"
                      />
                    </div>
                    <div className="space-y-2">
                      <label className="text-xs text-muted-foreground uppercase font-bold">Capacity</label>
                      <Input 
                        type="number"
                        min="0"
                        value={type.capacity || ""}
                        placeholder="e.g. 100"
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => {
                          const val = e.target.value === "" ? 0 : Math.max(0, parseInt(e.target.value, 10) || 0);
                          updateTicketType(index, 'capacity', val);
                        }}
                        className="bg-background border-white/10"
                      />
                    </div>
                    <div className="flex items-end gap-2">
                      {type.name?.trim() && (
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => setTierOpen(index, false)}
                          className="press h-10 flex-1 border-white/15 text-ink hover:text-gold text-xs"
                        >
                          Done
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        onClick={() => removeTicketType(index)}
                        className="press h-10 w-10 shrink-0 border-red-500/30 text-red-400 hover:bg-red-500/10 hover:text-red-300"
                        aria-label={`Remove ${type.name || "tier"}`}
                      >
                        <Trash2 className="w-4 h-4" />
                      </Button>
                    </div>
                  </div>
                  <div className="mt-4 grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div className="space-y-2">
                      <label className="text-xs text-muted-foreground uppercase font-bold" htmlFor={`tier-perks-${index}`}>What's included (optional)</label>
                      <Input
                        id={`tier-perks-${index}`}
                        value={type.description || ""}
                        maxLength={200}
                        placeholder="e.g. Front rows, meet the artist"
                        onChange={(e) => updateTicketType(index, 'description', e.target.value)}
                        className="bg-background border-white/10"
                      />
                    </div>
                    <div className="space-y-2">
                      <label className="text-xs text-muted-foreground uppercase font-bold" htmlFor={`tier-open-${index}`}>On sale from (optional)</label>
                      <Input
                        id={`tier-open-${index}`}
                        type="datetime-local"
                        value={toLocalInput(type.saleOpen)}
                        onChange={(e) => updateTicketType(index, 'saleOpen', e.target.value ? new Date(e.target.value).toISOString() : null)}
                        className="bg-background border-white/10 [color-scheme:dark]"
                      />
                    </div>
                    <div className="space-y-2">
                      <label className="text-xs text-muted-foreground uppercase font-bold" htmlFor={`tier-close-${index}`}>Sales end (optional)</label>
                      <Input
                        id={`tier-close-${index}`}
                        type="datetime-local"
                        value={toLocalInput(type.saleClose)}
                        onChange={(e) => updateTicketType(index, 'saleClose', e.target.value ? new Date(e.target.value).toISOString() : null)}
                        className="bg-background border-white/10 [color-scheme:dark]"
                      />
                    </div>
                  </div>
                  {badWindow ? (
                    <p className="mt-2 text-xs text-destructive" role="alert">Sales end must be after "On sale from".</p>
                  ) : (
                    <p className="mt-2 text-xs text-muted-foreground">
                      Leave both dates empty to sell until the event. For an Early Bird, set when sales end; for the Regular that follows, set when it goes on sale.
                    </p>
                  )}
                  {/* Add-on: an extra that rides on another ticket (e.g. "Extra
                      person" on "Per Family"). It is picked inside that ticket's
                      checkout, never bought alone. */}
                  {ticketTypes.filter((o: any, j: number) => j !== index && o.name?.trim() && !o.addonFor).length > 0 && (
                    <div className="mt-4 space-y-2 max-w-sm">
                      <label className="text-xs text-muted-foreground uppercase font-bold">Sold as</label>
                      <Select
                        value={type.addonFor || "own"}
                        onValueChange={(v) => updateTicketType(index, 'addonFor', v === "own" ? null : v)}
                      >
                        <SelectTrigger className="h-11 bg-background border-white/10 text-white"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="own">Its own ticket</SelectItem>
                          {ticketTypes
                            .filter((o: any, j: number) => j !== index && o.name?.trim() && !o.addonFor)
                            .map((o: any) => (
                              <SelectItem key={o.name} value={o.name}>Add-on to {o.name}</SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">
                        An add-on shows inside that ticket and is added at checkout, like an extra person on a family ticket.
                      </p>
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
        </div>

        {/* Good to know: the facts guests ask before they buy. All optional;
            anything left empty simply does not show on the event page. */}
        <div className="rounded-md border border-hairline p-4 sm:p-5 space-y-4">
          <div>
            <p className="text-white font-bold uppercase tracking-wider text-xs">Good to know (optional)</p>
            <p className="text-xs text-muted-foreground mt-1">Shown on your event page so guests are not left guessing.</p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <FormField
              control={form.control}
              name={"ageLimit" as any}
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-xs text-muted-foreground">Age limit</FormLabel>
                  <Select value={(field.value as string) || "none"} onValueChange={(v) => field.onChange(v === "none" ? null : v)}>
                    <FormControl>
                      <SelectTrigger className="h-11 bg-white/5 border-white/10 text-white"><SelectValue /></SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      <SelectItem value="none">Not stated</SelectItem>
                      <SelectItem value="All ages">All ages</SelectItem>
                      <SelectItem value="16+">16+</SelectItem>
                      <SelectItem value="18+">18+</SelectItem>
                      <SelectItem value="21+">21+</SelectItem>
                    </SelectContent>
                  </Select>
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name={"endsText" as any}
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-xs text-muted-foreground">Ends</FormLabel>
                  <FormControl>
                    <Input {...field} value={(field.value as string) || ""} maxLength={40} placeholder="e.g. Till dawn, 2am" className="h-11 bg-white/5 border-white/10 text-white" />
                  </FormControl>
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name={"dressCode" as any}
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-xs text-muted-foreground">Dress code</FormLabel>
                  <FormControl>
                    <Input {...field} value={(field.value as string) || ""} maxLength={60} placeholder="e.g. All white, Smart casual" className="h-11 bg-white/5 border-white/10 text-white" />
                  </FormControl>
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name={"refundPolicy" as any}
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-xs text-muted-foreground">Refunds</FormLabel>
                  <Select value={(field.value as string) || "unset"} onValueChange={(v) => field.onChange(v === "unset" ? null : v)}>
                    <FormControl>
                      <SelectTrigger className="h-11 bg-white/5 border-white/10 text-white"><SelectValue /></SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      <SelectItem value="unset">Not stated</SelectItem>
                      <SelectItem value="none">No refunds</SelectItem>
                      <SelectItem value="none_no_transfer">No refunds or transfers</SelectItem>
                      <SelectItem value="7_days">Refunds up to 7 days before</SelectItem>
                      <SelectItem value="contact">Contact the organizer</SelectItem>
                    </SelectContent>
                  </Select>
                </FormItem>
              )}
            />
          </div>
        </div>

        {/* Tiers own price and capacity once they exist; these fields are for tier-less events. */}
        {ticketTypes.length === 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
          <FormField
            control={form.control}
            name="price"
            render={({ field }) => (
              <FormItem>
                <FormLabel className="text-white font-bold uppercase tracking-wider text-xs">Default/Base Price (₦)</FormLabel>
                <FormControl>
                  <Input 
                    type="number" 
                    min="0"
                    {...field}
                    inputMode="numeric"
                    value={field.value ? Math.round(Number(field.value) / 100) : 0}
                    onChange={e => field.onChange(Math.max(0, parseInt(e.target.value, 10) || 0) * 100)}
                    className="h-12 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary text-base" 
                  />
                </FormControl>
                <FormDescription className="text-[10px]">Legacy price if no ticket types added (₦0 for free event)</FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="capacity"
            render={({ field }) => (
              <FormItem>
                <FormLabel className="text-white font-bold uppercase tracking-wider text-xs">Total Capacity</FormLabel>
                <FormControl>
                  <Input 
                    type="number" 
                    {...field} 
                    onChange={e => field.onChange(parseInt(e.target.value))}
                    className="h-12 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary text-base" 
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
        )}


        {studioOpen && (
          <Suspense fallback={null}>
          <FlyerStudio
            open={studioOpen}
            onClose={() => setStudioOpen(false)}
            event={{
              title: form.watch("title") || "",
              date: form.watch("date") || null,
              location: form.watch("location") || "",
              imageUrl: form.watch("imageUrl") || null,
              branding: form.watch("branding") || null,
            }}
            priceLabel={(() => {
              // The flyer states the cheapest buyable ticket, like every card does.
              const paid = ticketTypes.map((t: any) => Number(t.price) || 0).filter((k: number) => k > 0);
              if (paid.length) return `From ₦${Math.round(Math.min(...paid) / 100).toLocaleString("en-NG")}`;
              return ticketTypes.length ? "Free entry" : "";
            })()}
            onApplyCover={(url) => form.setValue("imageUrl", url, { shouldDirty: true })}
          />
          </Suspense>
        )}

        <div id="ef-about" className="scroll-mt-36" aria-hidden="true" />
        <FormField
          control={form.control}
          name="description"
          render={({ field }) => (
            <FormItem>
              <div className="flex items-center justify-between gap-3">
                <FormLabel className="eyebrow">Description</FormLabel>
                <CopySuggest
                  kind="description"
                  label="Draft it for me"
                  facts={{
                    title: form.watch("title"),
                    date: form.watch("date"),
                    location: form.watch("location"),
                    eventType: form.watch("eventType"),
                    price: form.watch("price"),
                    tiers: ticketTypes.filter((t: any) => t.name).map((t: any) => ({ name: t.name, price: t.price })),
                  }}
                  onApply={(text) => form.setValue("description", text, { shouldDirty: true })}
                />
              </div>
              <FormControl>
                <Textarea {...field} className="bg-surface-2 border-hairline text-ink min-h-[150px] rounded-md focus-visible:border-gold focus-visible:ring-0 transition-colors text-base resize-none" placeholder="Tell us more about the event..." />
              </FormControl>
              <FormMessage />
              <FormDescription>
                Drafts come from your event details. Edit freely before saving.
              </FormDescription>
            </FormItem>
          )}
        />

        {/* ── Selling preferences: what guests see and how checkout works ── */}
        <div id="ef-settings" className="scroll-mt-36 rounded-xl border border-white/10 bg-white/[0.03] p-5">
          <h3 className="text-white font-bold uppercase tracking-wider text-sm">Selling preferences</h3>
          <p className="text-xs text-muted-foreground mt-1 mb-2">Your event, your rules. Change these any time.</p>
          <FormField
            control={form.control}
            name="showRemainingCounts"
            render={({ field }) => (
              <ToggleRow
                id="pref-counts"
                label="Show tickets-remaining counts"
                hint={"Guests see how many tickets are left per tier. Off hides the counts; capacity is still enforced."}
                checked={field.value !== false}
                onChange={field.onChange}
              />
            )}
          />
          <FormField
            control={form.control}
            name="showAttendeeCount"
            render={({ field }) => (
              <ToggleRow
                id="pref-attendees"
                label="Show attendee count"
                hint={'Displays "142 going" on the event page as social proof.'}
                checked={field.value === true}
                onChange={field.onChange}
              />
            )}
          />
          <FormField
            control={form.control}
            name="waitlistEnabled"
            render={({ field }) => (
              <ToggleRow
                id="pref-waitlist"
                label="Waitlist when sold out"
                hint={"Sold-out tiers collect names and emails instead of turning buyers away. Export the list from Manage Event."}
                checked={field.value === true}
                onChange={field.onChange}
              />
            )}
          />
          <FormField
            control={form.control}
            name="guestCheckout"
            render={({ field }) => (
              <ToggleRow
                id="pref-guest"
                label="Allow guest checkout"
                hint={"Off requires buyers to create an account first. On is lower friction."}
                checked={field.value !== false}
                onChange={field.onChange}
              />
            )}
          />
          <FormField
            control={form.control}
            name="buyerPaysFee"
            render={({ field }) => (
              <ToggleRow
                id="pref-fee"
                label="Buyers pay the Black Heritage fee"
                hint={"On: our platform fee is added at checkout. Off: it comes out of your sales."}
                checked={field.value === true}
                onChange={(v: boolean) => {
                  field.onChange(v);
                  // Events saved before the split followed this switch for
                  // processing too; pin processing so it stays put.
                  if (form.getValues("buyerPaysProcessing") == null) form.setValue("buyerPaysProcessing", field.value === true, { shouldDirty: true });
                }}
              />
            )}
          />
          <FormField
            control={form.control}
            name="buyerPaysProcessing"
            render={({ field }) => (
              <ToggleRow
                id="pref-processing"
                label="Buyers pay the Paystack processing fee"
                hint={"On: the card fee (1.5% + ₦100, capped at ₦2,000) is added at checkout. Off: it comes out of your sales. With both on, you receive your full ticket price."}
                checked={typeof field.value === "boolean" ? field.value : form.watch("buyerPaysFee") === true}
                onChange={field.onChange}
              />
            )}
          />
          <FormField
            control={form.control}
            name="promoCodesPublic"
            render={({ field }) => (
              <ToggleRow
                id="pref-promo"
                label="Advertise promo codes on the event page"
                hint={"Lists your live codes (and their discounts) right on the page. Off keeps codes quiet, shared privately."}
                checked={field.value === true}
                onChange={field.onChange}
              />
            )}
          />

          <div className="pt-4 mt-2 border-t border-white/5">
            <Label className="text-sm font-medium text-white">Checkout also collects</Label>
            <p className="text-xs text-muted-foreground mt-0.5 mb-3">Extra details you want from buyers, on top of name and email.</p>
            <div className="flex flex-col gap-3">
              <label className="flex items-center gap-3 text-sm text-white/90 cursor-pointer">
                <Checkbox checked={!!checkoutFields?.phone} onCheckedChange={(v) => toggleField("phone", v === true)} />
                Phone number
              </label>
              <label className="flex items-center gap-3 text-sm text-white/90 cursor-pointer">
                <Checkbox checked={!!checkoutFields?.tableNote} onCheckedChange={(v) => toggleField("tableNote", v === true)} />
                Table or seating preference
              </label>
              <label className="flex items-center gap-3 text-sm text-white/90 cursor-pointer">
                <Checkbox checked={!!checkoutFields?.dietaryNote} onCheckedChange={(v) => toggleField("dietaryNote", v === true)} />
                Dietary requirement
              </label>
            </div>
          </div>
        </div>

        {/* ── Template: layout + motion, one pick ── */}
        <div id="ef-look" className="scroll-mt-36 rounded-xl border border-white/10 bg-white/[0.03] p-5">
          <h3 className="text-white font-bold uppercase tracking-wider text-sm">Page template</h3>
          <p className="text-xs text-muted-foreground mt-1 mb-4">
            Choose how your event page is built. Each template has its own layout and entrance animation. Your brand color sets the colors; if you skip it, the Black Heritage gold shows.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {Object.values(themePresets).map((preset) => (
              <ThemePresetCard
                key={preset.key}
                preset={preset}
                selected={form.watch("theme") === preset.key}
                branding={branding}
                onSelect={() => {
                  const selected = form.watch("theme") === preset.key;
                  form.setValue("theme", selected ? null : preset.key);
                }}
              />
            ))}
          </div>
        </div>

        {/* ── Branding: their identity on their event surfaces ── */}
        <div className="rounded-xl border border-white/10 bg-white/[0.03] p-5">
          <h3 className="text-white font-bold uppercase tracking-wider text-sm">Event branding</h3>
          <p className="text-xs text-muted-foreground mt-1 mb-4">
            Your name, logo, and color on the event page header, the PDF ticket, and the confirmation email. "Issued via BlackHeritage" stays in the footer.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground uppercase font-bold">Organizer display name</Label>
              <Input
                value={branding.displayName || ""}
                onChange={(e) => setBranding({ displayName: e.target.value })}
                className="h-11 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary"
                placeholder="e.g. Tunde Live Concepts"
                maxLength={60}
              />
            </div>
            <div className="space-y-2">
              <Label className="text-xs text-muted-foreground uppercase font-bold">Accent color</Label>
              <div className="flex gap-2">
                <input
                  type="color"
                  value={/^#[0-9a-fA-F]{6}$/.test(branding.accentHex || "") ? branding.accentHex : "#E3B23C"}
                  onChange={(e) => setBranding({ accentHex: e.target.value.toUpperCase() })}
                  aria-label="Pick accent color"
                  className="h-11 w-14 rounded-lg bg-transparent border border-white/10 cursor-pointer p-1"
                />
                <Input
                  value={branding.accentHex || ""}
                  onChange={(e) => setBranding({ accentHex: normalizeHex(e.target.value) })}
                  className="h-11 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary font-mono"
                  placeholder="#E3B23C"
                  maxLength={7}
                />
              </div>
              {branding.accentHex && !/^#[0-9a-fA-F]{6}$/.test(branding.accentHex) && (
                <p className="text-xs text-red-400">Use a 6-digit hex color, like #E3B23C.</p>
              )}
            </div>
          </div>
          <div className="space-y-3 mt-4">
            <div className="flex items-center justify-between">
              <Label className="text-xs text-muted-foreground uppercase font-bold">Organizer Logo (optional)</Label>
              <div className="flex items-center gap-1 rounded-lg border border-hairline p-0.5 bg-surface-2">
                <button
                  type="button"
                  onClick={() => setLogoTab("upload")}
                  className={cn(
                    "px-2 py-0.5 text-[10px] font-medium rounded transition-colors",
                    logoTab === "upload"
                      ? "bg-primary text-primary-foreground font-semibold"
                      : "text-muted-ink hover:text-white"
                  )}
                >
                  Upload
                </button>
                <button
                  type="button"
                  onClick={() => setLogoTab("url")}
                  className={cn(
                    "px-2 py-0.5 text-[10px] font-medium rounded transition-colors",
                    logoTab === "url"
                      ? "bg-primary text-primary-foreground font-semibold"
                      : "text-muted-ink hover:text-white"
                  )}
                >
                  URL
                </button>
              </div>
            </div>

            <div className="flex items-center gap-3">
              {branding.logoUrl ? (
                <div className="relative group shrink-0">
                  <img
                    src={branding.logoUrl}
                    alt="Logo preview"
                    aria-hidden="true"
                    className="h-12 w-12 rounded-xl object-cover ring-1 ring-gold/40 bg-white/5"
                    onError={(e) => ((e.target as HTMLImageElement).style.visibility = "hidden")}
                    onLoad={(e) => ((e.target as HTMLImageElement).style.visibility = "visible")}
                  />
                  <button
                    type="button"
                    onClick={() => setBranding({ logoUrl: "" })}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-destructive text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                    aria-label="Remove logo"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ) : (
                <span aria-hidden="true" className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-dashed border-white/20 text-white/40 bg-surface-2">
                  <ImageIcon className="h-5 w-5" />
                </span>
              )}

              {logoTab === "upload" ? (
                <div className="flex-1 flex items-center gap-2">
                  <input
                    id="event-form-logo-file-upload"
                    type="file"
                    accept="image/*"
                    disabled={isUploadingLogo}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) uploadLogoFile(file);
                      e.target.value = "";
                    }}
                    className="sr-only"
                  />
                  <label
                    htmlFor="event-form-logo-file-upload"
                    className={cn(
                      "flex-1 h-11 flex items-center justify-center gap-2 px-4 rounded-xl border border-hairline cursor-pointer text-xs font-medium transition-colors",
                      isUploadingLogo
                        ? "bg-gold/10 border-gold/40 text-gold"
                        : "bg-white/5 text-ink hover:border-gold/40 hover:text-gold"
                    )}
                  >
                    {isUploadingLogo ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Uploading logo...
                      </>
                    ) : (
                      <>
                        <Upload className="w-3.5 h-3.5" />
                        {branding.logoUrl ? "Replace logo file" : "Upload logo image (PNG/JPG)"}
                      </>
                    )}
                  </label>
                </div>
              ) : (
                <Input
                  value={branding.logoUrl || ""}
                  onChange={(e) => setBranding({ logoUrl: e.target.value })}
                  className="h-11 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary text-xs flex-1"
                  placeholder="https://... direct logo URL"
                />
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Square images look best. Used on the event header, ticket PDF, and confirmation emails.
            </p>
          </div>
        </div>

        {/* ── Attendee Community / WhatsApp Group (Optional) ── */}
        <div className="rounded-xl border border-white/10 bg-white/[0.03] p-5 space-y-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 flex items-center justify-center shrink-0">
              <MessageCircle className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-white font-bold uppercase tracking-wider text-sm">
                Attendee WhatsApp Group (Optional)
              </h3>
              <p className="text-xs text-muted-foreground mt-0.5">
                Invite ticket holders to join your event's official WhatsApp group.
              </p>
            </div>
          </div>

          <FormField
            control={form.control}
            name="whatsappGroupUrl"
            render={({ field }) => (
              <FormItem className="pt-1">
                <FormLabel className="text-xs text-muted-foreground uppercase font-bold">
                  Group Invite Link
                </FormLabel>
                <FormControl>
                  <Input
                    {...field}
                    value={field.value || ""}
                    placeholder="https://chat.whatsapp.com/..."
                    className="h-11 bg-white/5 border-white/10 text-white rounded-xl focus:border-primary text-sm font-mono"
                  />
                </FormControl>
                <FormDescription className="text-xs text-muted-ink">
                  When attendees complete their booking, they see a direct button on the confirmation screen to join this group.
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        {/* Event photos and videos (Optional): past editions or the venue */}
        <div className="space-y-4 rounded-xl border border-hairline bg-surface p-6">
          <div>
            <h2 className="text-sm font-bold uppercase tracking-wider text-white flex items-center gap-2">
              <ImageIcon className="w-4 h-4 text-gold" />
              Photos and videos (Optional)
            </h2>
            <p className="text-xs text-muted-foreground mt-1">
              Show guests what to expect: photos from earlier editions, or of the venue if this is the first one.
            </p>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-white">These photos show</legend>
            <div role="radiogroup" className="flex flex-wrap gap-2">
              {([["past", "Past editions"], ["venue", "The venue"]] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={galleryKind === value}
                  onClick={() => setGalleryKind(value)}
                  className={`h-9 rounded-md border px-4 text-sm transition-colors ${
                    galleryKind === value ? "border-gold text-gold bg-gold/10" : "border-white/10 text-muted-foreground hover:text-white"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </fieldset>

          {/* Photo gallery */}
          <div className="space-y-3 pt-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs font-medium text-white">Photos</Label>
              <span className="text-xs text-muted-foreground font-mono">{gallery.length} / 12</span>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="file"
                id="event-form-photo-upload"
                multiple
                accept="image/*"
                onChange={async (e) => {
                  const files = e.target.files;
                  if (!files || files.length === 0) return;
                  if (gallery.length + files.length > 12) return;
                  setIsUploadingGallery(true);
                  try {
                    const urls: string[] = [];
                    for (const file of Array.from(files)) {
                      if (!file.type.startsWith("image/")) continue;
                      const fd = new FormData();
                      fd.append("file", file);
                      const res = await fetch("/api/uploads/portfolio", {
                        method: "POST",
                        credentials: "include",
                        body: fd,
                      });
                      if (res.ok) {
                        const data = await res.json();
                        if (data.url) urls.push(data.url);
                      }
                    }
                    if (urls.length > 0) {
                      setGallery((prev) => [...prev, ...urls].slice(0, 12));
                    }
                  } finally {
                    setIsUploadingGallery(false);
                    e.target.value = "";
                  }
                }}
                className="hidden"
                disabled={isUploadingGallery || gallery.length >= 12}
              />
              <Button
                type="button"
                variant="outline"
                onClick={() => document.getElementById("event-form-photo-upload")?.click()}
                disabled={isUploadingGallery || gallery.length >= 12}
                className="press h-10 border-hairline text-ink hover:text-gold text-xs shrink-0"
              >
                {isUploadingGallery ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />
                ) : (
                  <Upload className="w-3.5 h-3.5 mr-1.5" />
                )}
                Upload photos
              </Button>

              <div className="flex gap-2 flex-1">
                <Input
                  value={galleryUrlDraft}
                  onChange={(e) => setGalleryUrlDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (galleryUrlDraft.trim() && gallery.length < 12) {
                        setGallery([...gallery, galleryUrlDraft.trim()]);
                        setGalleryUrlDraft("");
                      }
                    }
                  }}
                  placeholder="Or paste an image URL..."
                  className="h-10 text-xs bg-surface-2 border-hairline text-ink"
                  disabled={gallery.length >= 12}
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    if (galleryUrlDraft.trim() && gallery.length < 12) {
                      setGallery([...gallery, galleryUrlDraft.trim()]);
                      setGalleryUrlDraft("");
                    }
                  }}
                  disabled={!galleryUrlDraft.trim() || gallery.length >= 12}
                  className="press h-10 px-3 text-xs border-hairline text-ink hover:text-gold shrink-0"
                >
                  <Plus className="w-3.5 h-3.5 mr-1" />
                  Add
                </Button>
              </div>
            </div>

            {gallery.length > 0 && (
              <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2 pt-2">
                {gallery.map((url, i) => (
                  <div key={i} className="group relative aspect-square rounded-md overflow-hidden border border-hairline bg-surface-2">
                    <img src={url} alt={`Gallery ${i + 1}`} className="w-full h-full object-cover" />
                    <button
                      type="button"
                      onClick={() => setGallery(gallery.filter((_, idx) => idx !== i))}
                      aria-label="Remove photo"
                      className="absolute inset-0 bg-black/60 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-destructive"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Recap videos */}
          <div className="space-y-3 pt-3 border-t border-hairline">
            <div className="flex items-center justify-between">
              <Label className="text-xs font-medium text-white flex items-center gap-1.5">
                <Video className="w-3.5 h-3.5 text-gold" />
                Recap Video Links
              </Label>
              <span className="text-xs text-muted-foreground font-mono">{pastEventVideos.length} / 4</span>
            </div>

            <div className="flex gap-2">
              <Input
                value={videoUrlDraft}
                onChange={(e) => setVideoUrlDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (videoUrlDraft.trim() && pastEventVideos.length < 4) {
                      setPastEventVideos([...pastEventVideos, videoUrlDraft.trim()]);
                      setVideoUrlDraft("");
                    }
                  }
                }}
                placeholder="https://www.youtube.com/watch?v=..."
                className="h-10 text-xs bg-surface-2 border-hairline text-ink"
                disabled={pastEventVideos.length >= 4}
              />
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  if (videoUrlDraft.trim() && pastEventVideos.length < 4) {
                    setPastEventVideos([...pastEventVideos, videoUrlDraft.trim()]);
                    setVideoUrlDraft("");
                  }
                }}
                disabled={!videoUrlDraft.trim() || pastEventVideos.length >= 4}
                className="press h-10 px-3 text-xs border-hairline text-ink hover:text-gold shrink-0"
              >
                <Plus className="w-3.5 h-3.5 mr-1" />
                Add
              </Button>
            </div>

            {pastEventVideos.length > 0 && (
              <ul className="space-y-2 pt-1">
                {pastEventVideos.map((url, i) => (
                  <li key={i} className="flex items-center justify-between gap-2 px-3 py-2 rounded-md border border-hairline bg-surface-2/60 text-xs">
                    <span className="font-mono text-muted-foreground truncate">{url}</span>
                    <button
                      type="button"
                      onClick={() => setPastEventVideos(pastEventVideos.filter((_, idx) => idx !== i))}
                      aria-label="Remove video"
                      className="text-muted-foreground hover:text-destructive transition-colors shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* Publishing Readiness: Clear Checklist of What's Completed vs Remaining */}
        <div className="rounded-xl border border-hairline bg-surface-2/60 p-4 sm:p-5 space-y-3.5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-hairline pb-3">
            <div className="flex items-center gap-2">
              <span className={cn(
                "w-2.5 h-2.5 rounded-full",
                isPublishReady ? "bg-green-500 animate-pulse" : "bg-gold"
              )} />
              <span className="text-xs font-bold uppercase tracking-wider text-ink">
                Publishing Readiness: {completedCount} of {checklistItems.length} required details completed
              </span>
            </div>
            <span className={cn(
              "text-xs font-semibold px-2.5 py-0.5 rounded-full inline-flex items-center self-start sm:self-auto",
              isPublishReady
                ? "bg-green-500/10 text-green-400 border border-green-500/20"
                : "bg-gold/10 text-gold border border-gold/30"
            )}>
              {isPublishReady ? "Ready to Publish" : `${remainingItems.length} Remaining`}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 pt-0.5">
            {checklistItems.map((item) => (
              <div
                key={item.id}
                className={cn(
                  "flex items-start gap-2.5 p-2.5 rounded-lg border text-xs transition-colors",
                  item.done
                    ? "bg-green-500/5 border-green-500/20 text-white/90"
                    : "bg-surface border-hairline text-muted-ink"
                )}
              >
                <div className={cn(
                  "w-4 h-4 rounded-full flex items-center justify-center shrink-0 mt-0.5",
                  item.done ? "bg-green-500 text-black" : "border border-white/20 text-transparent"
                )}>
                  <Check className="w-3 h-3 stroke-[3]" />
                </div>
                <div>
                  <div className={cn("font-medium", item.done ? "text-white" : "text-ink")}>
                    {item.label}
                  </div>
                  <div className="text-[11px] text-muted-ink mt-0.5">
                    {item.done ? "Completed" : item.desc}
                  </div>
                </div>
              </div>
            ))}
          </div>

          {!isPublishReady && (
            <div className="flex items-start gap-2 pt-1 text-xs text-gold/90">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>
                Remaining before publishing: <strong>{remainingItems.map(r => r.label).join(", ")}</strong>. You can also save as draft at any time.
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-col sm:flex-row gap-3">
          {allowDraft && (
            <Button
              type="button"
              variant="outline"
              disabled={isLoading}
              onClick={handleDraftSubmit}
              className="press sm:flex-none px-6 border-white/20 text-white hover:bg-white/10 font-medium text-base h-12 rounded-md"
            >
              Save as draft
            </Button>
          )}
          <Button 
            type="submit" 
            disabled={isLoading}
            className="press flex-1 bg-primary text-primary-foreground hover:bg-gold-soft font-medium text-base h-12 rounded-md"
          >
            {isLoading ? <Loader2 className="w-5 h-5 animate-spin mr-2" /> : null}
            {/* Saving publishes (status defaults to published), so the button says so. */}
            {initialData ? "Save changes" : "Publish event"}
          </Button>
        </div>
      </form>
    </Form>
    <aside className="hidden lg:block sticky top-24">{previewEl}</aside>
    {previewOpen && (
      <div
        className="fixed inset-0 z-[60] flex flex-col bg-background/95 backdrop-blur-xl lg:hidden"
        role="dialog"
        aria-modal="true"
        aria-label="Event page preview"
      >
        <div className="flex items-center justify-end px-4 pt-4" style={{ paddingTop: "calc(env(safe-area-inset-top) + 1rem)" }}>
          <Button type="button" variant="outline" onClick={() => setPreviewOpen(false)} className="press h-9 border-white/15 text-ink">
            <X className="w-4 h-4 mr-1" /> Back to editing
          </Button>
        </div>
        <div className="flex-1 overflow-y-auto px-4 py-4">{previewEl}</div>
      </div>
    )}
    </div>
  );
}
