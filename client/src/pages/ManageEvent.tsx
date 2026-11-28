import { useQuery, useMutation } from "@tanstack/react-query";
import { useMemo, useState, useEffect } from "react";
import { api, buildUrl } from "@shared/routes";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Loader2, Calendar, MapPin, Users, Package, Briefcase, FileText, Download, CheckCircle, Clock, Search, Trash2, Edit, ChevronLeft, Tag, UserPlus, MailPlus, Undo2, Activity, TrendingUp, Image as ImageIcon, Banknote, AlertCircle, MessageCircle, Copy } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Link, useLocation } from "wouter";
import { format, isPast } from "date-fns";
import { salesCloseAt } from "@shared/schema";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RowListSkeleton } from "@/components/AsyncStates";
import { InviteGuestsPanel } from "@/components/InviteGuestsPanel";
import { BookingLinkPanel } from "@/components/BookingLinkPanel";
import { ShareFlyerModal } from "@/components/ShareFlyerModal";
import { PartnerSettingsEditor } from "@/components/PartnerSettingsEditor";
import { EventMediaPanel } from "@/components/EventMediaPanel";
import { queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { SalesBySource } from "@/components/SalesBySource";
import { SalesLine } from "@/components/SalesLine";
import { CountUp, EASE_OUT, prefersReducedMotion } from "@/components/motion";
import { motion } from "framer-motion";
import { DuplicateEventDialog } from "@/components/DuplicateEventDialog";
import {
  usePromos, useCreatePromo, useDeletePromo, useIssueManualTickets,
  useRefundBooking, useLiveStats, useCreateGateSale,
} from "@/hooks/use-organizer";

/** Pill filter chip for the attendee list: same visual language as the
 * Explore/Events filter rows, sized down for a table toolbar. */
const attendeeChip = (selected: boolean) =>
  cn(
    "shrink-0 h-8 px-3.5 rounded-full border text-xs font-medium transition-colors duration-200",
    selected
      ? "bg-primary text-primary-foreground border-primary"
      : "bg-transparent text-muted-ink border-hairline hover:border-gold/40 hover:text-ink",
  );

/**
 * Waitlist signups for this event, with CSV export for outreach. Query is
 * enabled only when the tab can render, i.e. waitlist is on.
 */
/**
 * Live sponsor/vendor applications for this event. Rows arrive from the
 * public "Partner With Us" modal on the event page; the organizer emails
 * applicants directly from here.
 */
function BusinessApplicationsPanel({ eventId }: { eventId: string }) {
  const { toast } = useToast();
  const apps = useQuery<any[]>({
    queryKey: ["/api/business-applications"],
    queryFn: async () => {
      const res = await fetch("/api/business-applications", { credentials: "include" });
      if (!res.ok) throw new Error("Could not load applications");
      return res.json();
    },
  });
  const setStatus = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: string }) => {
      const res = await fetch(`/api/business-applications/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ status }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message || "Could not update that application");
      }
      return res.json();
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ["/api/business-applications"] });
      toast({ title: vars.status === "paid" ? "Application confirmed" : vars.status === "cancelled" ? "Application declined" : "Moved back to pending" });
    },
    onError: (err: any) => toast({ variant: "destructive", title: "Update failed", description: err?.message }),
  });

  const mine = (apps.data || []).filter((a: any) => a.eventId === eventId);
  const money = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG")}`;

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
      <Card className="bg-surface border-hairline">
        <CardHeader>
          <CardTitle className="text-ink">Business Applications</CardTitle>
          <CardDescription>Sponsors and vendors who applied through your event page</CardDescription>
        </CardHeader>
        <CardContent>
          {apps.isLoading ? (
            <div className="py-10 text-center text-muted-foreground"><Loader2 className="w-5 h-5 animate-spin mx-auto" /></div>
          ) : mine.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <Briefcase className="w-12 h-12 text-muted-foreground mb-4 opacity-20" />
              <p className="text-muted-foreground">No applications received yet.</p>
              <p className="text-xs text-muted-foreground mt-2">The "Partner With Us" button on your event page sends them here.</p>
            </div>
          ) : (
            <div className="space-y-3">
              {mine.map((a: any) => (
                <div key={a.id} className="p-4 bg-surface-2 rounded-md border border-hairline">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium text-ink truncate">{a.businessName}</div>
                      <div className="text-xs text-muted-ink">{a.contactPerson} · {a.phoneNumber}{a.email ? ` · ${a.email}` : ""}</div>
                    </div>
                    <span className={cn("shrink-0 text-[10px] uppercase tracking-wide px-2 py-1 rounded border", a.type === "sponsor" ? "text-gold border-gold/40" : "text-ink border-hairline")}>
                      {a.type}
                    </span>
                  </div>
                  <div className="text-xs text-muted-ink mt-2">{a.packageName} · {money(a.price)}</div>
                  <p className="text-sm text-muted-ink mt-2">{a.description}</p>
                  <div className="flex items-center gap-2 mt-3">
                    <a
                      href={`tel:${a.phoneNumber}`}
                      className="text-xs text-gold underline underline-offset-2"
                      onClick={(e) => e.stopPropagation()}
                    >
                      Call
                    </a>
                    {a.email && (
                      <a href={`mailto:${a.email}`} className="text-xs text-gold underline underline-offset-2">
                        Email
                      </a>
                    )}
                    <span className="flex-1" />
                    <select
                      value={a.status}
                      onChange={(e) => setStatus.mutate({ id: a.id, status: e.target.value })}
                      className="text-xs bg-surface border border-hairline rounded px-2 py-1 text-ink"
                      aria-label="Application status"
                    >
                      <option value="pending">Pending</option>
                      <option value="paid">Confirmed</option>
                      <option value="cancelled">Declined</option>
                    </select>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function WaitlistPanel({ eventId }: { eventId: string }) {
  const entries = useQuery<any[]>({
    queryKey: ["/api/events", eventId, "waitlist"],
    queryFn: async () => {
      const res = await fetch(`/api/events/${eventId}/waitlist`, { credentials: "include" });
      if (!res.ok) throw new Error("Could not load the waitlist");
      return res.json();
    },
  });

  return (
    <Card className="bg-surface border-hairline">
      <CardHeader className="flex flex-row items-center justify-between">
        <div>
          <CardTitle className="text-ink">Waitlist</CardTitle>
          <CardDescription>
            People who want in if a spot opens. Sort by join date, email from the top.
          </CardDescription>
        </div>
        <a href={`/api/events/${eventId}/waitlist.csv`} download>
          <Button variant="outline" size="sm" className="border-hairline press">
            <Download className="w-4 h-4 mr-2" /> Export CSV
          </Button>
        </a>
      </CardHeader>
      <CardContent className="p-0">
        {entries.isLoading ? (
          <div className="flex justify-center py-10">
            <Loader2 className="w-6 h-6 animate-spin text-gold" />
          </div>
        ) : !entries.data || entries.data.length === 0 ? (
          <p className="text-sm text-muted-ink px-6 py-8">
            Nobody has joined yet. The list fills from the event page once a tier sells out.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr className="border-b border-hairline bg-surface-2">
                  <th className="px-6 py-3 text-xs font-bold uppercase tracking-wider text-muted-foreground">Name</th>
                  <th className="px-6 py-3 text-xs font-bold uppercase tracking-wider text-muted-foreground">Email</th>
                  <th className="px-6 py-3 text-xs font-bold uppercase tracking-wider text-muted-foreground">Tier</th>
                  <th className="px-6 py-3 text-xs font-bold uppercase tracking-wider text-muted-foreground">Joined</th>
                </tr>
              </thead>
              <tbody>
                {entries.data.map((e: any) => (
                  <tr key={e.id} className="border-b border-hairline/50">
                    <td className="px-6 py-3 text-sm text-ink">{e.name}</td>
                    <td className="px-6 py-3 text-sm text-muted-ink">{e.email}</td>
                    <td className="px-6 py-3 text-sm text-muted-ink">{e.tierName || "Any"}</td>
                    <td className="px-6 py-3 text-sm text-muted-ink">
                      {format(new Date(e.createdAt), "d MMM yyyy, h:mm a")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default function ManageEvent() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [location, setLocation] = useLocation();
  // Mounted by both /admin/events/:id and /admin/events/:id/bookings. A route
  // pattern for the first cannot match the /bookings suffix, which left the id
  // undefined and the page reporting the event did not exist, so read the id
  // straight off the path. Both URLs land on the ticket buyer list.
  const id = location.match(/^\/admin\/events\/([^/?#]+)/)?.[1];
  const [isFlyerModalOpen, setIsFlyerModalOpen] = useState(false);
  const [isDuplicateOpen, setIsDuplicateOpen] = useState(false);

  const { data: event, isLoading: eventLoading } = useQuery<any>({
    queryKey: [buildUrl(api.events.get.path, { id: id as string })],
    enabled: !!id,
  });

  const { data: bookings, isLoading: bookingsLoading } = useQuery<any[]>({
    queryKey: [buildUrl(api.bookings.listByEvent.path, { id: id as string })],
    enabled: !!id,
    // Live gate counts and momentum rely on fresh bookings while the
    // organizer keeps the dashboard open on event day.
    refetchInterval: 20000,
  });

  // Quick settings (sponsor/vendor applications): settings PATCH, then
  // refresh the event so the toggle reflects what the server stored.
  const saveSettings = useMutation({
    mutationFn: async (patch: Record<string, unknown>) => {
      const res = await fetch(`/api/events/${id}/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.message || "Could not save that setting");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [buildUrl(api.events.get.path, { id: id as string })] });
      toast({ title: "Setting saved" });
    },
    onError: (err: any) => toast({ variant: "destructive", title: "Could not save", description: err.message }),
  });
  const settingsSaving = saveSettings.isPending;

  const updateStatusMutation = useMutation({
    mutationFn: async (status: string) => {
      const res = await fetch(buildUrl(api.events.update.path, { id: id as string }), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.message || "Failed to update status");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [buildUrl(api.events.get.path, { id: id as string })] });
      toast({ title: "Status updated successfully" });
    },
    onError: (err: any) => {
      toast({ title: "Cannot publish yet", description: err.message, variant: "destructive" });
    },
  });

  const deleteEventMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(buildUrl(api.events.update.path, { id: id as string }), {
        method: "DELETE",
        credentials: "include",
      });
      // 409: paid tickets exist, the server says what to do instead.
      // 200 + archived: an admin removed an event with paid sales.
      const body = res.status === 204 ? {} : await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message || "Could not delete this event.");
      return body as { archived?: boolean; message?: string };
    },
    onSuccess: (body) => {
      toast(body?.archived ? { title: "Event archived", description: body.message } : { title: "Event deleted" });
      setLocation("/admin");
    },
    onError: (err: any) => {
      toast({ variant: "destructive", title: "Event not deleted", description: err.message });
    },
  });

  const exportToCSV = (data: any[], filename: string) => {
    if (!data || data.length === 0) return;
    const csvContent = "data:text/csv;charset=utf-8," 
      + Object.keys(data[0]).join(",") + "\n"
      + data.map(row => Object.values(row).join(",")).join("\n");
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const verifyMutation = useMutation({
    mutationFn: async (bookingId: string) => {
      const res = await fetch(`/api/bookings/${bookingId}/verify`, { method: "POST" });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Could not check this guest in.");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [buildUrl(api.bookings.listByEvent.path, { id: id as string })] });
      toast({ title: "Checked in", description: "Guest admitted. Their QR can no longer be scanned in again." });
    },
    onError: (err: any) => {
      toast({ title: "Not checked in", description: err.message, variant: "destructive" });
    }
  });

  // Attendee list: quick search + status filter, showing the first 25 by
  // default so the table stays scannable on big events.
  const [attendeeSearch, setAttendeeSearch] = useState("");
  // Open on confirmed buyers: an unpaid or abandoned checkout is not an attendee.
  const [attendeeStatus, setAttendeeStatus] = useState("paid");
  const [attendeeLimit, setAttendeeLimit] = useState(25);

  // The door's view of the guest list: everyone who paid, and who of them is
  // already inside. Checkouts that were never paid are not guests and never
  // appear here. Refunds get their own chip only when there are any.
  const groupOf = (b: any): string[] => {
    const st = String(b.status || "unknown");
    if (st === "paid") return b.isVerified ? ["paid", "checked_in"] : ["paid"];
    return st === "refunded" ? ["refunded"] : [];
  };
  const attendeeStatuses = useMemo(() => {
    const counts = new Map<string, number>([["paid", 0], ["checked_in", 0]]);
    (bookings || []).forEach((b: any) => groupOf(b).forEach((g) => counts.set(g, (counts.get(g) || 0) + 1)));
    return Array.from(counts.entries());
  }, [bookings]);
  const chipLabel: Record<string, string> = { paid: "Paid", checked_in: "Checked in", refunded: "Refunded" };

  const filteredBookings = useMemo(() => {
    const term = attendeeSearch.trim().toLowerCase();
    return (bookings || []).filter((b: any) => {
      if (!groupOf(b).includes(attendeeStatus)) return false;
      if (!term) return true;
      return (
        String(b.name || "Guest").toLowerCase().includes(term) ||
        String(b.email || "").toLowerCase().includes(term)
      );
    });
  }, [bookings, attendeeSearch, attendeeStatus]);

  const visibleBookings = filteredBookings.slice(0, attendeeLimit);

  if (eventLoading || bookingsLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loader2 className="w-10 h-10 animate-spin text-primary" />
      </div>
    );
  }

  if (!event) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] text-center">
        <p className="eyebrow">Off the list</p>
        <h1 className="mt-3 font-display text-2xl font-bold text-ink">Event not found</h1>
        <Link href="/admin">
          <Button variant="outline" className="mt-5 border-hairline text-ink hover:text-gold">Back to Dashboard</Button>
        </Link>
      </div>
    );
  }

  const eventDate = event.date ? new Date(event.date) : null;
  const hasValidDate = !!eventDate && !isNaN(eventDate.getTime());
  // Running events are not expired: sales stay open until the end time
  // (or six hours after the start), the same rule checkout uses.
  const closesAt = salesCloseAt(event as any);
  const isExpired = closesAt !== null && closesAt < Date.now();

  return (
    <div className="pb-20">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-6 mb-8">
        <div className="w-full">
          <div className="flex flex-col sm:flex-row sm:items-center gap-4 mb-4">
            <Link href="/admin">
              <Button variant="outline" size="sm" className="w-fit border-hairline text-muted-ink hover:text-gold hover:bg-surface-2 transition-colors">
                <ChevronLeft className="w-4 h-4 mr-1" /> Back to Dashboard
              </Button>
            </Link>
            <div className="flex items-center gap-3">
              <h1 className="text-2xl md:text-3xl font-display font-bold text-ink leading-tight break-words tracking-tight">{event.title}</h1>
              {isExpired && (
                <span className="shrink-0 px-2 py-0.5 rounded bg-destructive/10 text-destructive border border-destructive/20 text-[10px] font-bold uppercase tracking-wider">
                  Expired
                </span>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted-foreground">
            <span className="flex items-center gap-1.5"><MapPin className="w-3.5 h-3.5" /> {event.location || "Venue to be announced"}</span>
            <span className="flex items-center gap-1.5"><Calendar className="w-3.5 h-3.5" /> {hasValidDate ? format(eventDate as Date, "PPP") : "Date to be announced"}</span>
            {event.organizerName && <span className="italic text-xs opacity-60">Published by {event.organizerName}</span>}
          </div>
        </div>
        
        {event.status === "draft" && (
          <div className="w-full md:w-full mb-4 rounded-xl border border-gold/40 bg-gold/[0.06] px-4 py-3 flex items-start justify-between gap-4">
            <div>
              <p className="text-sm font-semibold text-gold">Draft: only you can see this event</p>
              <p className="text-xs text-muted-ink mt-0.5">Add the date, venue, description, and an image, then publish when you are ready.</p>
            </div>
            <Button
              size="sm"
              className="press bg-primary text-primary-foreground hover:bg-gold-soft shrink-0"
              onClick={() => updateStatusMutation.mutate("published")}
              disabled={updateStatusMutation.isPending}
            >
              Publish
            </Button>
          </div>
        )}
        <div className="flex flex-wrap gap-2 w-full md:w-auto">
          <Button 
            variant="outline" 
            className="flex-1 md:flex-none border-hairline h-10 px-4"
            onClick={() => setLocation(`/admin/events/${id}/edit`)}
          >
            <Edit className="w-4 h-4 mr-2" /> Edit
          </Button>
          <Button 
            variant="outline" 
            className="flex-1 md:flex-none border-hairline text-ink hover:text-gold hover:border-gold/40 h-10 px-4"
            onClick={() => setIsFlyerModalOpen(true)}
          >
            <ImageIcon className="w-4 h-4 mr-2 text-gold" /> Flyer with QR
          </Button>
          <Button
            variant="outline"
            className="flex-1 md:flex-none border-hairline text-ink hover:text-gold hover:border-gold/40 h-10 px-4"
            onClick={() => setLocation(`/admin?tab=email&event=${id}`)}
          >
            <MailPlus className="w-4 h-4 mr-2 text-gold" /> Email guests
          </Button>
          <Button
            variant="outline"
            className="flex-1 md:flex-none border-hairline h-10 px-4"
            onClick={() => setIsDuplicateOpen(true)}
          >
            <Copy className="w-4 h-4 mr-2" /> Run it again
          </Button>
          <Button 
            variant={event.status === 'published' ? 'outline' : 'default'}
            className={cn(
              "flex-1 md:flex-none h-10 px-4",
              event.status === 'published' ? 'border-gold/40 text-gold hover:bg-gold/10' : 'bg-primary text-primary-foreground'
            )}
            onClick={() => updateStatusMutation.mutate(event.status === 'published' ? 'unpublished' : 'published')}
            disabled={updateStatusMutation.isPending}
          >
            {event.status === 'published' ? 'Unpublish' : 'Publish'}
          </Button>
          <Button 
            variant="destructive" 
            className="h-10 px-3"
            onClick={() => {
              if (confirm("Delete this event? If tickets have been paid for you will be asked to refund them or unpublish instead.")) {
                deleteEventMutation.mutate();
              }
            }}
            disabled={deleteEventMutation.isPending}
          >
            <Trash2 className="w-4 h-4" />
          </Button>
        </div>
      </div>

      {/* Payout & verification compliance notices */}
      {!user?.isVerified && (
        <div className="flex items-center justify-between gap-4 rounded-md border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-200">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-amber-300">Identity verification required before payout disbursement. </span>
              Ticket sales for this event are active and held safely in escrow. Complete organizer verification in Settings so revenues can automatically disburse to your bank account.
            </div>
          </div>
          <Link href="/settings#verification">
            <Button size="sm" variant="outline" className="border-amber-500/40 text-amber-200 hover:bg-amber-500/20 shrink-0 text-xs h-7 px-2.5">
              Verify Account &rarr;
            </Button>
          </Link>
        </div>
      )}

      {user?.isVerified && !user?.bankDetails?.accountNumber && (
        <div className="flex items-center justify-between gap-4 rounded-md border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-200">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-amber-300">Settlement bank account needed. </span>
              Your identity is verified, but you have not linked a settlement bank account to receive automatic payouts.
            </div>
          </div>
          <Link href="/settings#bank">
            <Button size="sm" variant="outline" className="border-amber-500/40 text-amber-200 hover:bg-amber-500/20 shrink-0 text-xs h-7 px-2.5">
              Link Bank &rarr;
            </Button>
          </Link>
        </div>
      )}

      <Tabs defaultValue="attendees" className="space-y-6">
        {/* Tabs wrap on phones instead of scrolling sideways: Organizer Tools
            and door sales were invisible off-screen in the old scroller, and
            nothing signposted that more tabs existed. */}
        <TabsList className="bg-surface border border-hairline max-w-full flex-wrap h-auto justify-start gap-y-1 p-1">
          <TabsTrigger value="attendees">Ticket Buyers</TabsTrigger>
          <TabsTrigger value="tools">Organizer Tools</TabsTrigger>
          <TabsTrigger value="link">Booking Link</TabsTrigger>
          <TabsTrigger value="media">Past Event Media</TabsTrigger>
          <TabsTrigger value="sponsors">Sponsors & Vendors</TabsTrigger>
          <TabsTrigger value="settings">Event Settings</TabsTrigger>
          {(event as any).waitlistEnabled === true && (
            <TabsTrigger value="waitlist">Waitlist</TabsTrigger>
          )}
          {(event as any).visibility === "invite_only" || (event as any).visibility === "unlisted" ? (
            <TabsTrigger value="invites">Invite Guests</TabsTrigger>
          ) : null}
        </TabsList>

        <TabsContent value="attendees">
          {(() => {
            // Momentum, not just state: what changed in the last 24 hours is
            // what pulls an organizer back tomorrow.
            const paid = (bookings || []).filter((b: any) => b.status === "paid");
            const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
            const soldToday = paid
              .filter((b: any) => b.paidAt ? new Date(b.paidAt).getTime() >= dayAgo : false)
              .reduce((acc: number, b: any) => acc + Number(b.quantity || 1), 0);
            const going = paid.reduce((acc: number, b: any) => acc + Number(b.quantity || 1), 0);
            let capacity = Number(event.capacity || 0);
            try {
              const types = JSON.parse(event.ticketTypes || "[]");
              if (types.length > 0) capacity = types.reduce((a: number, t: any) => a + Number(t.capacity || 0), 0);
            } catch { /* fall back to the flat capacity */ }
            const pct = capacity > 0 ? Math.round((going / capacity) * 100) : 0;
            if (paid.length === 0) return null;
            return (
              <div className="rounded-md border border-hairline bg-surface p-5 mb-6">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-sm text-muted-ink">
                    <span className="font-display text-xl font-bold text-ink">{going}</span> going
                    {pct > 0 && <span className="text-muted-ink"> &middot; {pct}% full</span>}
                  </p>
                  <p className={"text-sm " + (soldToday > 0 ? "text-gold font-medium" : "text-muted-ink")}>
                    {soldToday > 0 ? soldToday + " sold in the last 24 hours" : "No sales in the last 24 hours"}
                  </p>
                </div>
                {capacity > 0 && (
                  <div className="mt-3 h-1.5 rounded-full bg-surface-2 overflow-hidden" role="presentation">
                    <div
                      className="h-full rounded-full bg-gold transition-all duration-500"
                      style={{ width: Math.min(100, pct) + "%" }}
                    />
                  </div>
                )}
              </div>
            );
          })()}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-6">
            {(() => {
              try {
                const types = JSON.parse(event.ticketTypes || '[]');
                if (types.length === 0) {
                  const sold = bookings?.filter((b) => b.status === "paid").reduce((acc, b) => acc + b.quantity, 0) || 0;
                  return (
                    <Card className="bg-surface border-hairline">
                      <CardHeader className="pb-2">
                        <CardTitle className="text-sm font-medium text-muted-foreground uppercase">Regular Tickets</CardTitle>
                      </CardHeader>
                      <CardContent>
                        <div className="text-2xl font-bold text-ink">{event.capacity - sold} / {event.capacity}</div>
                        <p className="text-xs text-muted-foreground mt-1">Remaining availability</p>
                      </CardContent>
                    </Card>
                  );
                }
                return types.map((type: any) => (
                  <Card key={type.name} className="bg-surface border-hairline">
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm font-medium text-muted-foreground uppercase">{type.name} Tickets</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="text-2xl font-bold text-ink">
                        <CountUp value={type.capacity - (type.sold || 0)} /> / {type.capacity}
                      </div>
                      <p className="text-xs text-muted-foreground mt-1">Remaining availability</p>
                      {/* How full the tier is, filling to the real share sold. */}
                      <div className="mt-3 h-1.5 rounded-full bg-surface-2 overflow-hidden" aria-hidden="true">
                        <motion.div
                          className="h-full rounded-full bg-gold"
                          initial={prefersReducedMotion() ? false : { width: 0 }}
                          animate={{ width: `${Math.min(100, Math.max(0, ((type.sold || 0) / Math.max(1, type.capacity)) * 100))}%` }}
                          transition={{ duration: 0.9, ease: EASE_OUT }}
                        />
                      </div>
                    </CardContent>
                  </Card>
                ));
              } catch (e) {
                return null;
              }
            })()}
          </div>
          {/* Promotion sources are Black Heritage's own data: admins only. */}
          {((user as any)?.role === "admin" || (user as any)?.isAdmin) && (
            <div className="mb-6"><SalesBySource event={event} bookings={bookings} /></div>
          )}
          <Card className="bg-surface border-hairline">
            <CardHeader className="flex flex-row items-center justify-between">
              <div>
                <CardTitle className="text-ink">Attendee List</CardTitle>
                <CardDescription>
                  {attendeeStatus === "checked_in"
                    ? "Guests already admitted, by QR scan or by Verify here."
                    : attendeeStatus === "refunded"
                      ? "Refunded orders. Their tickets no longer admit anyone."
                      : "Everyone holding a paid ticket. Verify admits them and uses up their QR."}
                </CardDescription>
              </div>
              <div className="flex shrink-0 flex-wrap justify-end gap-2">
                <Link href={`/admin?tab=email&event=${event.id}`}>
                  <Button variant="outline" size="sm" className="border-hairline">
                    <MailPlus className="w-4 h-4 mr-2" /> Email guests
                  </Button>
                </Link>
                <Button
                  variant="outline"
                  size="sm"
                  className="border-hairline"
                  onClick={() => exportToCSV(filteredBookings, `attendees-${event.id}.csv`)}
                >
                  <Download className="w-4 h-4 mr-2" /> Export
                </Button>
              </div>
            </CardHeader>
            <CardContent className="p-0">
              <div className="flex flex-col sm:flex-row sm:items-center gap-3 px-6 py-4 border-b border-hairline">
                <div className="relative flex-1 sm:max-w-xs">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-ink pointer-events-none" />
                  <Input
                    value={attendeeSearch}
                    onChange={(e) => { setAttendeeSearch(e.target.value); setAttendeeLimit(25); }}
                    placeholder="Search name or email"
                    className="pl-9 h-9 bg-surface-2 border-hairline text-sm"
                    aria-label="Search attendees"
                  />
                </div>
                <div className="flex items-center gap-2 overflow-x-auto no-scrollbar" role="group" aria-label="Booking status filter">
                  {attendeeStatuses.map(([s, n]) => (
                    <button
                      key={s}
                      type="button"
                      className={attendeeChip(attendeeStatus === s)}
                      aria-pressed={attendeeStatus === s}
                      onClick={() => { setAttendeeStatus(s); setAttendeeLimit(25); }}
                    >
                      {chipLabel[s] || s} ({n})
                    </button>
                  ))}
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="border-b border-hairline bg-surface-2">
                      <th className="px-6 py-4 text-xs font-medium text-muted-ink">Name/Email</th>
                      <th className="px-6 py-4 text-xs font-medium text-muted-ink">Tickets</th>
                      <th className="px-6 py-4 text-xs font-medium text-muted-ink">Type</th>
                      <th className="px-6 py-4 text-xs font-medium text-muted-ink">Amount</th>
                      <th className="px-6 py-4 text-xs font-medium text-muted-ink">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {visibleBookings.map((booking) => (
                      <tr key={booking.id} className="hover:bg-surface-2 transition-colors">
                        <td className="px-6 py-4">
                          <div className="font-medium text-ink">{booking.name || 'Guest'}</div>
                          <div className="text-xs text-muted-foreground">{booking.email || 'No email'}</div>
                        </td>
                        <td className="px-6 py-4 text-sm text-ink">{booking.quantity}</td>
                        <td className="px-6 py-4 text-xs text-gold font-medium">{booking.ticketType}</td>
                        <td className="px-6 py-4 text-sm text-ink">₦{(booking.totalAmount / 100).toLocaleString()}</td>
                        <td className="px-6 py-4">
                          {booking.status !== "paid" ? (
                            <span className="text-xs text-muted-ink capitalize">{booking.status}</span>
                          ) : booking.isVerified ? (
                            <span className="flex items-center gap-1.5 text-xs text-gold font-medium">
                              <CheckCircle className="w-3 h-3" /> Checked in
                            </span>
                          ) : (booking as any).checkedIn > 0 ? (
                            <span className="text-xs text-gold font-medium">
                              {(booking as any).checkedIn} of {(booking as any).ticketsTotal} in
                            </span>
                          ) : (
                            <Button 
                              size="sm" 
                              variant="outline" 
                              className="h-7 border-gold/40 text-gold text-[10px]"
                              onClick={() => verifyMutation.mutate(booking.id)}
                              disabled={verifyMutation.isPending}
                            >
                              Verify
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {(!bookings || bookings.length === 0) && (
                      <tr>
                        <td colSpan={5} className="px-6 py-12 text-center text-muted-ink">
                          No bookings yet. Share the event link. The first sale is the hardest.
                        </td>
                      </tr>
                    )}
                    {bookings && bookings.length > 0 && filteredBookings.length === 0 && (
                      <tr>
                        <td colSpan={5} className="px-6 py-12 text-center">
                          <p className="text-muted-ink">
                            {attendeeSearch.trim()
                              ? "Nobody here matches that name or email."
                              : attendeeStatus === "paid"
                                ? "No paid tickets yet. Share the event link. The first sale is the hardest."
                                : attendeeStatus === "checked_in"
                                  ? "Nobody checked in yet. Scan tickets from Verify, or tap Verify on a guest."
                                  : "Nothing in this group."}
                          </p>
                          {attendeeSearch.trim() && (
                            <button
                              type="button"
                              className="text-xs text-gold underline underline-offset-4 mt-2"
                              onClick={() => { setAttendeeSearch(""); setAttendeeLimit(25); }}
                            >
                              Clear search
                            </button>
                          )}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              {filteredBookings.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-t border-hairline">
                  <p className="text-xs text-muted-ink">
                    Showing {visibleBookings.length} of {filteredBookings.length}
                    {attendeeSearch.trim() && (bookings || []).length !== filteredBookings.length
                      ? ` (filtered from ${(bookings || []).length})`
                      : ""}
                  </p>
                  {filteredBookings.length > visibleBookings.length && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="border-hairline"
                      onClick={() => setAttendeeLimit((n) => n + 25)}
                    >
                      Load 25 more
                    </Button>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="tools">
          <OrganizerTools event={event} bookings={bookings || []} />
        </TabsContent>

        <TabsContent value="invites">
          <InviteGuestsPanel event={event} />
        </TabsContent>

        <TabsContent value="link">
          <BookingLinkPanel event={event} />
        </TabsContent>

        <TabsContent value="media">
          <EventMediaPanel event={event} />
        </TabsContent>

        <TabsContent value="sponsors">
          <BusinessApplicationsPanel eventId={String(event.id)} />
        </TabsContent>

        <TabsContent value="settings">
          <Card className="bg-surface border-hairline">
            <CardHeader>
              <CardTitle className="text-ink">Event Settings &amp; Community</CardTitle>
              <CardDescription>Attendee community links, partner applications, and event preferences.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <EventWhatsAppGroupSetting
                event={event}
                saving={settingsSaving}
                onSave={(whatsappGroupUrl) => saveSettings.mutate({ whatsappGroupUrl })}
              />

              <PartnerSettingsEditor
                event={event}
                saving={settingsSaving}
                onSave={(patch) => saveSettings.mutate(patch as any)}
              />
              <p className="text-xs text-muted-foreground">
                Selling preferences, templates, and branding live in the Organizer Tools and Booking Link tabs.
              </p>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="waitlist">
          <WaitlistPanel eventId={String(event.id)} />
        </TabsContent>
      </Tabs>

      <DuplicateEventDialog event={event} open={isDuplicateOpen} onClose={() => setIsDuplicateOpen(false)} />
      <ShareFlyerModal
        open={isFlyerModalOpen}
        onClose={() => setIsFlyerModalOpen(false)}
        event={event}
        enableStudio
      />
    </div>
  );
}

function EventWhatsAppGroupSetting({
  event,
  onSave,
  saving,
}: {
  event: any;
  onSave: (url: string) => void;
  saving: boolean;
}) {
  const [val, setVal] = useState(event.whatsappGroupUrl || "");
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    setVal(event.whatsappGroupUrl || "");
    setDirty(false);
  }, [event.whatsappGroupUrl]);

  return (
    <div className="p-4 bg-surface-2 rounded-md border border-hairline space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 pr-3">
          <div className="font-medium text-ink flex items-center gap-2">
            <MessageCircle className="w-4 h-4 text-emerald-400" />
            <span>Attendee WhatsApp Group</span>
          </div>
          <div className="text-xs text-muted-ink mt-0.5">
            Ticket holders see a direct one-tap button to join this WhatsApp group right after ticket purchase.
          </div>
        </div>
      </div>
      <div className="flex flex-col sm:flex-row gap-2 pt-1">
        <Input
          value={val}
          onChange={(e) => {
            setVal(e.target.value);
            setDirty(true);
          }}
          placeholder="https://chat.whatsapp.com/..."
          className="h-10 text-xs bg-surface border-hairline text-ink font-mono"
        />
        <Button
          size="sm"
          disabled={saving || !dirty}
          onClick={() => {
            onSave(val.trim());
            setDirty(false);
          }}
          className="press bg-primary text-primary-foreground hover:bg-gold-soft shrink-0 h-10 px-4 text-xs font-medium"
        >
          {saving ? "Saving..." : "Save Link"}
        </Button>
      </div>
      {event.whatsappGroupUrl && (
        <div className="flex items-center gap-2 text-xs text-emerald-400 pt-0.5">
          <CheckCircle className="w-3.5 h-3.5 shrink-0" />
          <span className="shrink-0 font-medium">Active group link:</span>
          <a
            href={event.whatsappGroupUrl}
            target="_blank"
            rel="noreferrer"
            className="underline hover:text-emerald-300 font-mono text-[11px] truncate"
          >
            {event.whatsappGroupUrl}
          </a>
        </div>
      )}
    </div>
  );
}

const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG")}`;

/** Price of a tier from its JSON blob; 0 when absent or free. */
const tierUnitPrice = (tiers: any[], name: string) => {
  const tier = tiers.find((t) => t.name === name);
  return tier ? Math.round(Number(tier.price || 0)) : 0;
};

function OrganizerTools({ event, bookings }: { event: any; bookings: any[] }) {
  const eventId = String(event.id);
  const { toast } = useToast();
  const promos = usePromos(eventId);
  const createPromo = useCreatePromo(eventId);
  const deletePromo = useDeletePromo(eventId);
  const manualTickets = useIssueManualTickets(eventId);
  const gateSale = useCreateGateSale(eventId);
  const refund = useRefundBooking(eventId);
  const stats = useLiveStats(eventId);

  // Promo form state
  const [promoCode, setPromoCode] = useState("");
  const [promoKind, setPromoKind] = useState<"percent" | "fixed">("percent");
  const [promoValue, setPromoValue] = useState("");
  const [promoMaxUses, setPromoMaxUses] = useState("");

  // Manual ticket form state
  const [mtName, setMtName] = useState("");
  const [mtEmail, setMtEmail] = useState("");
  const [mtQty, setMtQty] = useState(1);
  const [mtTier, setMtTier] = useState("Guest list");

  // Gate sale form state
  const [gsName, setGsName] = useState("");
  const [gsTier, setGsTier] = useState("");
  const [gsMethod, setGsMethod] = useState<"cash" | "pos" | "transfer" | "free">("cash");
  const [gsQty, setGsQty] = useState(1);

  const tiers: any[] = (() => {
    try { return JSON.parse(event.ticketTypes || "[]"); } catch { return []; }
  })();

  const revenue = bookings
    .filter((b) => b.status === "paid")
    .reduce((acc, b) => acc + Number(b.totalAmount || 0), 0);
  // Confirmed sales only: pending and abandoned checkouts are not tickets.
  const ticketsSold = bookings.filter((b) => b.status === "paid").reduce((acc, b) => acc + Number(b.quantity || 0), 0);

  const submitPromo = (e: React.FormEvent) => {
    e.preventDefault();
    const value = Number(promoValue);
    if (!promoCode.trim() || !value || value <= 0) {
      toast({ title: "Add a code name and a value", variant: "destructive" });
      return;
    }
    createPromo.mutate({
      code: promoCode.trim().toUpperCase(),
      kind: promoKind,
      value: promoKind === "percent" ? Math.min(100, value) : value * 100, // naira to kobo
      maxUses: promoMaxUses ? Number(promoMaxUses) : null,
    });
    setPromoCode(""); setPromoValue(""); setPromoMaxUses("");
  };

  const submitManual = (e: React.FormEvent) => {
    e.preventDefault();
    if (!mtName.trim() || !mtEmail.trim()) {
      toast({ title: "Add the recipient's name and email", variant: "destructive" });
      return;
    }
    manualTickets.mutate({
      name: mtName.trim(),
      email: mtEmail.trim(),
      quantity: mtQty,
      tierName: mtTier,
    });
    setMtName(""); setMtEmail(""); setMtQty(1);
  };

  const submitGateSale = (e: React.FormEvent) => {
    e.preventDefault();
    if (!gsName.trim() || !gsTier) {
      toast({ title: "Add the buyer's name and pick a tier", variant: "destructive" });
      return;
    }
    const unit = tierUnitPrice(tiers, gsTier);
    const isFree = gsMethod === "free";
    gateSale.mutate({
      buyerName: gsName.trim(),
      tierName: gsTier,
      quantity: gsQty,
      unitPriceKobo: isFree ? 0 : unit,
      method: gsMethod,
    });
    setGsName(""); setGsQty(1);
  };

  return (
    <div className="space-y-6">
      {/* Live figures */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Card className="bg-surface border-hairline">
          <CardHeader className="pb-1">
            <CardTitle className="text-xs font-medium text-muted-ink uppercase tracking-wider flex items-center gap-1.5">
              <TrendingUp className="w-3.5 h-3.5 text-gold" aria-hidden="true" /> Revenue
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-display font-bold text-gold">
              <CountUp value={revenue} format={(n) => naira(Math.round(n))} />
            </div>
            <p className="text-xs text-muted-ink mt-1">Paid bookings</p>
            <SalesLine bookings={bookings} className="mt-2 w-full h-10" />
          </CardContent>
        </Card>
        <Card className="bg-surface border-hairline">
          <CardHeader className="pb-1">
            <CardTitle className="text-xs font-medium text-muted-ink uppercase tracking-wider">Tickets sold</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-display font-bold text-ink"><CountUp value={ticketsSold} /></div>
            <p className="text-xs text-muted-ink mt-1">Across all tiers</p>
          </CardContent>
        </Card>
        <Card className="bg-surface border-hairline">
          <CardHeader className="pb-1">
            <CardTitle className="text-xs font-medium text-muted-ink uppercase tracking-wider flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5 text-gold" aria-hidden="true" /> Checked in
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-display font-bold text-ink">
              {stats.data ? (
                <>
                  <CountUp value={Number(stats.data.checkedIn) || 0} duration={0.6} /> / {stats.data.expected}
                </>
              ) : "0 / 0"}
            </div>
            <p className="text-xs text-muted-ink mt-1">
              {stats.data?.flagged
                ? `${stats.data.flagged} flagged at the gate`
                : "Gate activity, updates live"}
            </p>
          </CardContent>
        </Card>
        <Card className="bg-surface border-hairline">
          <CardHeader className="pb-1">
            <CardTitle className="text-xs font-medium text-muted-ink uppercase tracking-wider">Last check-in</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-display font-bold text-ink">
              {stats.data?.lastCheckInAt
                ? format(new Date(stats.data.lastCheckInAt), "HH:mm")
                : "None"}
            </div>
            <p className="text-xs text-muted-ink mt-1">Latest entry scanned</p>
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Gate sales */}
        <Card className="bg-surface border-hairline">
          <CardHeader>
            <CardTitle className="text-ink flex items-center gap-2 text-base">
              <Banknote className="w-4 h-4 text-gold" aria-hidden="true" /> Sell at the Gate
            </CardTitle>
            <CardDescription>
              Cash, POS, or transfer sales at the door. Counts against capacity like any online sale, and the ledger includes the door.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={submitGateSale} className="space-y-3">
              <Input
                placeholder="Buyer name"
                value={gsName}
                onChange={(e) => setGsName(e.target.value)}
                className="h-11 bg-surface-2 border-hairline text-ink focus-visible:border-gold focus-visible:ring-0"
                required
              />
              <div className="grid grid-cols-2 gap-3">
                <select
                  value={gsTier}
                  onChange={(e) => setGsTier(e.target.value)}
                  className="h-11 bg-surface-2 border border-hairline rounded-md px-3 text-sm text-ink"
                  aria-label="Tier"
                >
                  <option value="" disabled>Pick a tier…</option>
                  {tiers.map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name} · {naira(Math.round(Number(t.price || 0)))}
                    </option>
                  ))}
                </select>
                <select
                  value={gsMethod}
                  onChange={(e) => setGsMethod(e.target.value as typeof gsMethod)}
                  className="h-11 bg-surface-2 border border-hairline rounded-md px-3 text-sm text-ink"
                  aria-label="Payment method"
                >
                  <option value="cash">Cash</option>
                  <option value="pos">POS</option>
                  <option value="transfer">Transfer</option>
                  <option value="free">Free entry</option>
                </select>
              </div>
              <Input
                type="number"
                min={1}
                max={20}
                value={gsQty}
                onChange={(e) => setGsQty(Math.max(1, Math.min(20, Number(e.target.value) || 1)))}
                className="h-11 bg-surface-2 border-hairline text-ink focus-visible:border-gold focus-visible:ring-0"
                aria-label="Quantity"
              />
              <Button
                type="submit"
                disabled={gateSale.isPending}
                className="w-full h-11 bg-primary text-primary-foreground hover:bg-gold-soft font-medium press"
              >
                {gateSale.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : "Record sale"}
              </Button>
              <p className="text-xs text-muted-ink">
                Real scannable tickets. Ref shows in bookings; no email needed unless you add one later.
              </p>
            </form>
          </CardContent>
        </Card>

        {/* Manual tickets */}
        <Card className="bg-surface border-hairline">
          <CardHeader>
            <CardTitle className="text-ink flex items-center gap-2 text-base">
              <MailPlus className="w-4 h-4 text-gold" aria-hidden="true" /> Issue Complimentary Tickets
            </CardTitle>
            <CardDescription>For VIPs, press, sponsors, or staff. No payment, no service fee.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={submitManual} className="space-y-3">
              <Input
                placeholder="Recipient name"
                value={mtName}
                onChange={(e) => setMtName(e.target.value)}
                className="h-11 bg-surface-2 border-hairline text-ink focus-visible:border-gold focus-visible:ring-0"
                required
              />
              <Input
                type="email"
                placeholder="Recipient email"
                value={mtEmail}
                onChange={(e) => setMtEmail(e.target.value)}
                className="h-11 bg-surface-2 border-hairline text-ink focus-visible:border-gold focus-visible:ring-0"
                required
              />
              <div className="grid grid-cols-2 gap-3">
                <select
                  value={mtTier}
                  onChange={(e) => setMtTier(e.target.value)}
                  className="h-11 bg-surface-2 border border-hairline rounded-md px-3 text-sm text-ink"
                  aria-label="Tier"
                >
                  <option value="Guest list">Guest list</option>
                  {tiers.map((t) => (
                    <option key={t.name} value={t.name}>{t.name}</option>
                  ))}
                </select>
                <Input
                  type="number"
                  min={1}
                  max={10}
                  value={mtQty}
                  onChange={(e) => setMtQty(Math.max(1, Math.min(10, Number(e.target.value) || 1)))}
                  className="h-11 bg-surface-2 border-hairline text-ink focus-visible:border-gold focus-visible:ring-0"
                  aria-label="Quantity"
                />
              </div>
              <Button
                type="submit"
                disabled={manualTickets.isPending}
                className="w-full h-11 bg-primary text-primary-foreground hover:bg-gold-soft font-medium press"
              >
                {manualTickets.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : "Issue Tickets"}
              </Button>
              <p className="text-xs text-muted-ink">Coded PDF tickets go straight to their inbox.</p>
            </form>
          </CardContent>
        </Card>

        {/* Promo codes */}
        <Card className="bg-surface border-hairline">
          <CardHeader>
            <CardTitle className="text-ink flex items-center gap-2 text-base">
              <Tag className="w-4 h-4 text-gold" aria-hidden="true" /> Promo Codes
            </CardTitle>
            <CardDescription>Discounts with usage caps and expiry. Performance tracked live.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <form onSubmit={submitPromo} className="space-y-3">
              <Input
                placeholder="CODE NAME"
                value={promoCode}
                onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
                className="h-11 bg-surface-2 border-hairline text-ink uppercase focus-visible:border-gold focus-visible:ring-0"
                required
              />
              <div className="grid grid-cols-2 gap-3">
                <select
                  value={promoKind}
                  onChange={(e) => setPromoKind(e.target.value as "percent" | "fixed")}
                  className="h-11 bg-surface-2 border border-hairline rounded-md px-3 text-sm text-ink"
                  aria-label="Discount type"
                >
                  <option value="percent">Percent off</option>
                  <option value="fixed">Naira off</option>
                </select>
                <Input
                  type="number"
                  min={1}
                  placeholder={promoKind === "percent" ? "15" : "2000"}
                  value={promoValue}
                  onChange={(e) => setPromoValue(e.target.value)}
                  className="h-11 bg-surface-2 border-hairline text-ink focus-visible:border-gold focus-visible:ring-0"
                  aria-label={promoKind === "percent" ? "Percent" : "Naira amount"}
                  required
                />
              </div>
              <Input
                type="number"
                min={1}
                placeholder="Usage limit (blank = unlimited)"
                value={promoMaxUses}
                onChange={(e) => setPromoMaxUses(e.target.value)}
                className="h-11 bg-surface-2 border-hairline text-ink focus-visible:border-gold focus-visible:ring-0"
              />
              <Button
                type="submit"
                disabled={createPromo.isPending}
                className="w-full h-11 bg-primary text-primary-foreground hover:bg-gold-soft font-medium press"
              >
                {createPromo.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : "Create Code"}
              </Button>
            </form>

            <div className="space-y-2">
              {promos.isLoading ? (
                <RowListSkeleton rows={2} label="Loading codes" />
              ) : promos.data && promos.data.length > 0 ? (
                promos.data.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center justify-between bg-surface-2 border border-hairline rounded-md px-3 py-2.5"
                  >
                    <div>
                      <p className="font-mono font-bold text-sm text-ink">{p.code}</p>
                      <p className="text-xs text-muted-ink">
                        {p.kind === "percent" ? `${p.value}% off` : `${naira(p.value)} off`}
                        {" \u00b7 "}
                        {p.usedCount} used{p.maxUses ? ` of ${p.maxUses}` : ""}
                        {p.expiresAt ? ` \u00b7 expires ${format(new Date(p.expiresAt), "d MMM")}` : ""}
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-muted-ink hover:text-destructive h-8 px-2"
                      aria-label={`Delete ${p.code}`}
                      onClick={() => deletePromo.mutate(p.id)}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                ))
              ) : (
                <p className="text-sm text-muted-ink py-2">No codes yet. Create your first one above.</p>
              )}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Exports and refunds */}
      <Card className="bg-surface border-hairline">
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle className="text-ink">Attendee Export & Refunds</CardTitle>
            <CardDescription>
              CSV carries name, tier, ticket code, payment, and check-in status for event briefing.
            </CardDescription>
          </div>
          <a href={`/api/events/${eventId}/attendees.csv`} download>
            <Button variant="outline" size="sm" className="border-hairline press">
              <Download className="w-4 h-4 mr-2" /> Export CSV
            </Button>
          </a>
        </CardHeader>
        <CardContent className="space-y-2">
          {bookings.filter((b) => b.status === "paid").length === 0 ? (
            <p className="text-sm text-muted-ink py-2">
              No paid bookings yet. Refunds appear here once sales start.
            </p>
          ) : (
            bookings
              .filter((b) => b.status === "paid" || b.status === "cancelled")
              .map((b) => (
                <div
                  key={b.id}
                  className="flex flex-wrap items-center justify-between gap-3 bg-surface-2 border border-hairline rounded-md px-4 py-3"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-ink truncate">
                      {b.name || "Guest"} <span className="text-muted-ink font-normal">\u00b7 {b.quantity}x {b.ticketType} \u00b7 {naira(b.totalAmount)}</span>
                    </p>
                    <p className="text-xs text-muted-ink">{b.email}</p>
                  </div>
                  {b.status === "cancelled" ? (
                    <span className="text-xs text-red-400 font-medium flex items-center gap-1.5">
                      <Undo2 className="w-3.5 h-3.5" /> Refunded
                    </span>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      className="border-hairline text-muted-ink hover:text-destructive hover:border-destructive/40 press"
                      disabled={refund.isPending}
                      onClick={() => {
                        if (confirm(`Refund ${naira(b.totalAmount)} to ${b.name || "this customer"}? The ticket will be voided.`)) {
                          refund.mutate(b.id);
                        }
                      }}
                    >
                      <Undo2 className="w-3.5 h-3.5 mr-1.5" /> Refund
                    </Button>
                  )}
                </div>
              ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
