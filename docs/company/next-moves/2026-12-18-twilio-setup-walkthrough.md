## 2026-12-18 — Customer Twilio setup walkthrough, slice 1: the help guide (founder ruling 2026-12-17)

- **What.** This is a new Help guide, "Texts & calls on your own Twilio account", in `client/src/data/help-content-data.ts`. The served `/help-content.json` was regenerated from it.
  - It lists seven steps in the order a new Twilio account meets them: account and sign-in, Trust Hub profile, approval, buying a number, A2P 10DLC, connecting the account, and who carries what.
  - The connect step points at the live provider-keys page (`/settings/byok`) and names its exact credential format.
- **Also fixed.** The "Platform vs Custom credentials" FAQ said AcreOS had "shared SMS … rails, billed to you in credits". Customer texts are your-own-account only (`counterpartySmsStaysByo`), so it now names only house mail as the shared rail and says texts and calls go out on the customer's own Twilio.
- **Pin.** `twilioSetupWalkthroughIsHonest.test.ts` checks three things:
  - the step order Twilio enforces;
  - that every place the guide sends the customer is real, read from the code that renders it: the page title and route, the format shown on the page AND the format the server validates, and the settings tab holding the A2P guide;
  - that no help copy, across every guide and FAQ, claims a shared texting rail, or that AcreOS registers, verifies or buys anything for the customer.

  10 of 10 mutations turned it red.
- **Not done (slice 2).** The in-app guided flow from the 2026-12-17 addendum is still to build:
  - progress state derived from what AcreOS can really read (credential connected, A2P status);
  - direct links into Twilio console screens, once the desk has verified each URL first-hand.

  No Twilio console URL is in the copy until one is verified.
