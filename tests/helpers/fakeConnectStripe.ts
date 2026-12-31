/**
 * Stripe as the lender's or landlord's own connected account keeps it: links,
 * the pages opened from them, and card pages. Nothing here reaches Stripe.
 * Every call records the account it was scoped to.
 */
type Obj = Record<string, any>;

const noAccess = (account: string) =>
  Object.assign(new Error(`The provided key does not have access to account '${account}' (or that account does not exist).`), { code: "account_invalid", statusCode: 403 });
const missing = () => Object.assign(new Error("No such object"), { code: "resource_missing", statusCode: 404 });

export class FakeConnectStripe {
  links = new Map<string, Obj>();
  sessions = new Map<string, Obj>();
  accountsAsked: Array<string | undefined> = [];
  /** Runs before a link or a page is made: where two clicks meet. */
  beforeCreate: () => Promise<void> = async () => undefined;
  /** Runs before a page is closed: where a borrower pays first. */
  beforeExpire: (id: string) => void = () => undefined;
  down = false;
  /** Links Stripe answers with an error for. */
  stuckLinks = new Set<string>();
  private n = 0;
  private tag = Math.random().toString(36).slice(2, 8);
  private prices = new Map<string, number>();

  private ask(options?: { stripeAccount?: string }) {
    if (this.down) throw new Error("stripe is down");
    if (options?.stripeAccount && this.accountSays.get(options.stripeAccount) === "gone") throw noAccess(options.stripeAccount);
    this.accountsAsked.push(options?.stripeAccount);
  }
  private id(prefix: string) {
    return `${prefix}_${this.tag}_${++this.n}`;
  }

  /** What Stripe says about an account when it isn't the usual: more to say, gone, or no answer. */
  accountSays = new Map<string, Obj | "gone" | "down">();
  /** Every account made, with the options it was made with. */
  accountsMade: Array<{ id: string; params: Obj; options?: Obj }> = [];
  /** Every onboarding page opened, by account. */
  onboarding: string[] = [];
  accountsLookedUp: string[] = [];

  accounts = {
    retrieve: async (id: string): Promise<Obj> => {
      this.accountsLookedUp.push(id);
      const says = this.accountSays.get(id);
      if (this.down || says === "down") throw new Error("stripe is down");
      // Stripe answers the same for a closed account and one that took back access.
      if (says === "gone") throw noAccess(id);
      return {
        id, charges_enabled: true, payouts_enabled: true, details_submitted: true,
        capabilities: { card_payments: "active", transfers: "active" }, ...says,
      };
    },
    create: async (params: Obj, options?: Obj): Promise<Obj> => {
      if (this.down) throw new Error("stripe is down");
      const again = this.accountsMade.find((a) => options?.idempotencyKey && a.options?.idempotencyKey === options.idempotencyKey);
      if (again) return { id: again.id };
      const id = `acct_${this.id("made")}`;
      this.accountsMade.push({ id, params, options });
      return { id };
    },
  };
  accountLinks = {
    create: async (p: Obj): Promise<Obj> => {
      if (this.down) throw new Error("stripe is down");
      this.onboarding.push(p.account);
      return { url: `https://connect.example/${p.account}` };
    },
  };

  client() {
    const self = this;
    return {
      accounts: self.accounts,
      accountLinks: self.accountLinks,
      prices: {
        create: async (p: Obj, o: Obj) => {
          self.ask(o);
          const id = self.id("price");
          self.prices.set(id, p.unit_amount);
          return { id };
        },
      },
      paymentLinks: {
        create: async (p: Obj, o: Obj) => {
          await self.beforeCreate();
          self.ask(o);
          const id = self.id("plink");
          const link = { id, url: `https://buy.example/${id}`, active: true, metadata: p.metadata ?? {}, asks: self.prices.get(p.line_items[0].price), params: p };
          self.links.set(id, link);
          return link;
        },
        retrieve: async (id: string, _p: unknown, o: Obj) => {
          self.ask(o);
          const link = self.links.get(id);
          if (!link) throw missing();
          return link;
        },
        update: async (id: string, p: Obj, o: Obj) => {
          self.ask(o);
          if (self.stuckLinks.has(id)) throw new Error("stripe could not do that");
          const link = self.links.get(id);
          if (!link) throw missing();
          return Object.assign(link, p);
        },
        list: async (p: Obj, o: Obj) => {
          self.ask(o);
          const live = [...self.links.values()].filter((l) => p.active === undefined || l.active === p.active);
          const from = p.starting_after ? live.findIndex((l) => l.id === p.starting_after) + 1 : 0;
          return { data: live.slice(from, from + p.limit), has_more: live.length > from + p.limit };
        },
      },
      checkout: {
        sessions: {
          create: async (p: Obj, o: Obj) => {
            await self.beforeCreate();
            self.ask(o);
            const id = self.id("cs");
            const cents = p.line_items[0].price_data.unit_amount;
            return self.addSession({ id, url: `https://checkout.example/${id}`, amount_total: cents, metadata: p.metadata, params: p });
          },
          retrieve: async (id: string, _p: unknown, o: Obj) => {
            self.ask(o);
            const s = self.sessions.get(id);
            if (!s) throw missing();
            return { ...s };
          },
          expire: async (id: string, _p: unknown, o: Obj) => {
            self.beforeExpire(id);
            self.ask(o);
            const s = self.sessions.get(id);
            if (!s) throw missing();
            if (s.status !== "open") throw new Error(`This Checkout Session is ${s.status}`);
            s.status = "expired";
            return { ...s };
          },
          list: async (p: Obj, o: Obj) => {
            self.ask(o);
            return { data: [...self.sessions.values()].filter((s) => s.payment_link === p.payment_link).map((s) => ({ ...s })) };
          },
        },
      },
    };
  }

  addSession(s: Obj): Obj {
    const now = Math.floor(Date.now() / 1000);
    const full: Obj = { status: "open", payment_status: "unpaid", payment_intent: null, created: now, expires_at: now + 86_400, ...s };
    this.sessions.set(full.id, full);
    return full;
  }

  /** The borrower opens a link. Null when Stripe shows "this link is no longer active". */
  open(linkId: string): Obj | null {
    const link = this.links.get(linkId);
    if (!link?.active) return null;
    return this.addSession({ id: this.id("cs"), payment_link: linkId, amount_total: link.asks, metadata: { ...link.metadata } });
  }

  /** The borrower pays an open page. False when it can no longer be paid. */
  pay(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || s.status !== "open") return false;
    Object.assign(s, { status: "complete", payment_status: "paid", payment_intent: `pi_${sessionId}` });
    const link = s.payment_link ? this.links.get(s.payment_link) : undefined;
    if (link?.params?.restrictions?.completed_sessions?.limit === 1) link.active = false;
    return true;
  }

  /** Every way money could still be taken: live links and open card pages. */
  payable(): string[] {
    return [
      ...[...this.links.values()].filter((l) => l.active).map((l) => l.id),
      ...[...this.sessions.values()].filter((s) => s.status === "open").map((s) => s.id),
    ];
  }
}
