/**
 * Which notification switches are real.
 *
 * NOTIFICATION_SCHEMA (notificationPreferences.ts) lists every event a person
 * may hold a stored choice for. This list says which event and channel pairs a
 * sender in this codebase actually checks before it sends. The settings screen
 * and GET /api/notifications/preferences/schema draw THIS list, so a switch
 * nothing reads is never shown. A stored choice for a pair that is not here is
 * kept, not deleted.
 *
 * To make a pair live: build the sender, have it check the preference, then add
 * the row. tests/unit/notificationSwitchesAreReal.test.ts reads every sender in
 * server/ and fails when a row has no sender, or a sender has no row.
 */
import type { NotificationChannel } from "./notificationPreferences";

export type ChannelId = keyof NotificationChannel;

interface LiveNotification {
  /** NOTIFICATION_SCHEMA event id: the key the choice is stored under. */
  eventId: string;
  /** The channels this one sender checks. */
  channels: ChannelId[];
  /** The function that decides to send, and the file it lives in. */
  file: string;
  symbol: string;
  /**
   * Its own row on the screen, when these channels carry a different alert from
   * the event's other channels. Without it the event's own words are used.
   */
  alert?: { label: string; description: string };
}

export const LIVE_NOTIFICATIONS: LiveNotification[] = [
  // Push only, and about a tax certificate. It is stored under the closing
  // reminder's id because that is the id the sender has always read.
  { eventId: "deal.closing_reminder", channels: ["push"], file: "server/jobs/redemptionPush.ts", symbol: "runRedemptionPush" },

  { eventId: "lead.imported", channels: ["inApp", "email"], file: "server/services/teamNotices.ts", symbol: "tellTeamLeadsImported" },
  { eventId: "lead.responded", channels: ["inApp", "email"], file: "server/services/teamNotices.ts", symbol: "tellTeamSellerReplied" },

  { eventId: "campaign.mail_failed", channels: ["inApp", "email"], file: "server/services/teamNotices.ts", symbol: "tellTeamMailingFailed" },

  { eventId: "finance.payment_missed", channels: ["inApp", "email"], file: "server/services/teamNotices.ts", symbol: "tellTeamPaymentsMissed" },
  {
    eventId: "finance.payment_missed",
    channels: ["push"],
    file: "server/services/financeAgent.ts",
    symbol: "ensureLadderRung",
    alert: {
      label: "A borrower reminder is ready for your tap",
      description: "When a payment reminder to a borrower is drafted, before or after the due date. Nothing goes to the borrower until you approve it",
    },
  },
  { eventId: "finance.note_paid_off", channels: ["inApp", "email"], file: "server/services/teamNotices.ts", symbol: "tellTeamNotePaidOff" },
  { eventId: "finance.statement_not_sent", channels: ["inApp", "email"], file: "server/services/teamNotices.ts", symbol: "tellTeamStatementsNotSent" },
  { eventId: "finance.borrower_message", channels: ["inApp", "push"], file: "server/services/borrowerMessageNotify.ts", symbol: "notifyLenderOfBorrowerMessage" },
  { eventId: "finance.borrower_dispute", channels: ["inApp", "push"], file: "server/services/connectDisputes.ts", symbol: "notifyLenderOfBorrowerDispute" },
  { eventId: "finance.rent_late", channels: ["inApp", "email"], file: "server/services/teamNotices.ts", symbol: "tellTeamRentLate" },
  { eventId: "finance.rent_dispute", channels: ["inApp", "push"], file: "server/services/rental/rentMoneyBack.ts", symbol: "tellLandlordOfRentDispute" },
  { eventId: "finance.onboarding_stall", channels: ["inApp", "push"], file: "server/services/connectOnboardingStalls.ts", symbol: "notifyLenderOfOnboardingStall" },

  { eventId: "billing.dunning_sms", channels: ["sms"], file: "server/services/dunning.ts", symbol: "isDunningSMSOptedOut" },

  { eventId: "pax.needs_you", channels: ["inApp", "email"], file: "server/services/notificationDispatcher.ts", symbol: "dispatchPaxAskEvent" },
  {
    eventId: "pax.needs_you",
    channels: ["push"],
    file: "server/services/paxNudges.ts",
    symbol: "pushUrgentNudge",
    alert: {
      label: "Pax has an urgent card",
      description: "When Pax raises something that should not wait, such as a stuck deal or a lead who opted out",
    },
  },
  { eventId: "pax.ask_expiring", channels: ["inApp", "email"], file: "server/services/notificationDispatcher.ts", symbol: "dispatchPaxAskEvent" },
  { eventId: "pax.ask_expired", channels: ["inApp", "email"], file: "server/services/notificationDispatcher.ts", symbol: "dispatchPaxAskEvent" },
  { eventId: "pax.prompt_stopped", channels: ["inApp", "email"], file: "server/services/teamNotices.ts", symbol: "tellTeamPromptStopped" },

  { eventId: "summary.daily_briefing", channels: ["email"], file: "server/jobs/autonomousDealMachine.ts", symbol: "sendEnhancedMorningBriefings" },
  { eventId: "summary.monthly_letter", channels: ["email"], file: "server/services/customerNarrative.ts", symbol: "deliverCustomerLetter" },

  { eventId: "system.workflow_notice", channels: ["inApp"], file: "server/services/workflow-engine.ts", symbol: "executeSendNotification" },
];
