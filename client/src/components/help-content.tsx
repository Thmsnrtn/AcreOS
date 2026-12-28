import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Link } from "wouter";
import {
  PAX_CONTROLS_LABEL,
  PAX_CONTROLS_PATH,
  PAX_LABELS,
  PAX_PAUSE_STILL_WORKS,
  PAX_STANDING_LINE,
} from "@shared/pax-glossary-core";
import {
  Rocket,
  Mail,
  MessageSquare,
  Users,
  Map,
  GitBranch,
  Banknote,
  Bot,
  Key,
  Building2,
  Send,
  FileText,
  Sparkles,
  Target,
  TrendingUp,
  Headphones,
  Phone,
  type LucideIcon,
} from "lucide-react";
import type { HelpFaqItem, HelpFeatureGuide } from "@/data/help-content-data";
import {
  HELP_CONTENT_URL,
  substituteTokens,
  useStaticData,
} from "@/lib/static-data";

/**
 * The feature guides + FAQ items are served as data (/help-content.json,
 * generated verbatim from client/src/data/help-content-data.ts and pinned
 * deep-equal to it) instead of riding inside this chunk as JS. The data
 * names icons and carries {{TOKEN}} placeholders for the Pax glossary's
 * single-source constants; both resolve here, at render time, to exactly
 * the components and strings this file used inline before the extraction.
 */
const HELP_FEATURE_ICONS: Record<string, LucideIcon> = {
  Users,
  Map,
  GitBranch,
  Mail,
  Banknote,
  Bot,
  Phone,
};

const HELP_TOKENS: Record<string, string> = {
  PAX_STANDING_LINE,
  PAX_CONTROLS_LABEL,
  PAX_MENTAL_MODEL: PAX_LABELS.mentalModel.join(" "),
  PAX_FIXED_RULE: PAX_LABELS.fixedRule,
  PAX_QUEUE: PAX_LABELS.queue,
  PAX_PAUSE_STILL_WORKS,
};

interface HelpContentData {
  featureGuides: HelpFeatureGuide[];
  faqItems: HelpFaqItem[];
}

interface HelpContentProps {
  onNavigateToSupport?: () => void;
}

export function HelpContent({ onNavigateToSupport }: HelpContentProps) {
  const { data: helpData, error: helpError } =
    useStaticData<HelpContentData>(HELP_CONTENT_URL);
  const featureGuides = helpData?.featureGuides ?? [];
  const faqItems = helpData?.faqItems ?? [];
  return (
    <div className="space-y-8">
      {helpError && (
        <p className="text-sm text-muted-foreground" data-testid="text-help-load-error">
          Couldn't load the feature guides and FAQ — refresh to try again.
        </p>
      )}
      {/* Getting Started */}
      <Card data-testid="card-getting-started">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Rocket className="w-5 h-5" />
            Getting Started
          </CardTitle>
          <CardDescription>Overview of RangeMeridian capabilities</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-muted-foreground">
            RangeMeridian is an all-in-one platform designed for Land Investors. It helps you manage every aspect of your
            land-investing business, from finding motivated sellers to closing deals and managing seller-financed notes.
          </p>
          
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-4">
            <div className="flex flex-col items-center text-center p-4 rounded-card bg-muted/50">
              <Target className="w-8 h-8 text-primary mb-2" />
              <span className="font-medium">Find Deals</span>
              <span className="text-sm text-muted-foreground">Lead management & marketing campaigns</span>
            </div>
            <div className="flex flex-col items-center text-center p-4 rounded-card bg-muted/50">
              <TrendingUp className="w-8 h-8 text-primary mb-2" />
              <span className="font-medium">Close Deals</span>
              <span className="text-sm text-muted-foreground">Deal pipeline & property tracking</span>
            </div>
            <div className="flex flex-col items-center text-center p-4 rounded-card bg-muted/50">
              <Sparkles className="w-8 h-8 text-primary mb-2" />
              <span className="font-medium">Automate</span>
              <span className="text-sm text-muted-foreground">Workflows, sequences & Pax drafts</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-2">
            <Button asChild variant="outline" size="sm" className="min-h-11 pointer-fine:sm:min-h-9">
              <Link href="/ai" data-testid="link-help-open-pax">Open Pax</Link>
            </Button>
            <Button asChild variant="outline" size="sm" className="min-h-11 pointer-fine:sm:min-h-9">
              <Link href={PAX_CONTROLS_PATH} data-testid="link-help-pax-controls">{PAX_CONTROLS_LABEL}</Link>
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* How Communications Work */}
      <Card data-testid="card-communications">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Send className="w-5 h-5" />
            How Communications Work
          </CardTitle>
          <CardDescription>Who sends what, and from which account</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <p className="text-muted-foreground">
            Email and texts to sellers, buyers and borrowers always go out on your own accounts. RangeMeridian never sends them from a shared address or a shared number.
          </p>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* The org's own accounts */}
            <div className="p-4 rounded-card border bg-card">
              <div className="flex items-center gap-2 mb-3">
                <Key className="w-5 h-5 text-primary" />
                <span className="font-semibold">Your own accounts</span>
              </div>
              <ul className="space-y-2 text-sm text-muted-foreground">
                <li className="flex items-start gap-2">
                  <span className="text-primary mt-1">•</span>
                  Email to a seller, buyer or borrower sends from an email domain or AWS SES account you connect
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-primary mt-1">•</span>
                  Texts send from your own Twilio or Telnyx number, and a prospecting text needs the person's written consent first
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-primary mt-1">•</span>
                  Letters and postcards can go through your own Lob or PostGrid key, using no credits
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-primary mt-1">•</span>
                  You pay those providers directly
                </li>
              </ul>
            </div>

            {/* RangeMeridian house mail and system mail */}
            <div className="p-4 rounded-card border bg-card">
              <div className="flex items-center gap-2 mb-3">
                <Building2 className="w-5 h-5 text-primary" />
                <span className="font-semibold">From RangeMeridian</span>
                <Badge variant="outline">Optional</Badge>
              </div>
              <ul className="space-y-2 text-sm text-muted-foreground">
                <li className="flex items-start gap-2">
                  <span className="text-primary mt-1">•</span>
                  House mail: letters and postcards sent on RangeMeridian's Lob account, paid for only with credits you purchased
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-primary mt-1">•</span>
                  House mail still goes out under your own verified sender name, never RangeMeridian's
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-primary mt-1">•</span>
                  Receipts, trial notices and other mail to you come from RangeMeridian's own address
                </li>
              </ul>
            </div>
          </div>

          <p className="text-sm text-muted-foreground bg-muted/50 p-3 rounded-card">
            <strong>Tip:</strong> Connect your accounts under Settings → Your provider keys.
          </p>
        </CardContent>
      </Card>

      {/* Feature Guides */}
      <div className="space-y-4" data-testid="section-feature-guides">
        <h2 className="text-xl font-semibold flex items-center gap-2">
          <FileText className="w-5 h-5" />
          Feature Guides
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {featureGuides.map((feature) => {
            const FeatureIcon = HELP_FEATURE_ICONS[feature.icon] ?? FileText;
            return (
            <Card key={feature.title} data-testid={`card-feature-${feature.title.toLowerCase().replace(/\s+/g, '-')}`}>
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-2 text-lg">
                  <FeatureIcon className="w-5 h-5 text-primary" />
                  {feature.title}
                </CardTitle>
                <CardDescription>{substituteTokens(feature.description, HELP_TOKENS)}</CardDescription>
              </CardHeader>
              <CardContent>
                <ul className="space-y-1.5 text-sm text-muted-foreground">
                  {feature.details.map((detail, index) => (
                    <li key={index} className="flex items-start gap-2">
                      <span className="text-primary mt-0.5">•</span>
                      {substituteTokens(detail, HELP_TOKENS)}
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
            );
          })}
        </div>
      </div>

      {/* FAQ Section */}
      <Card data-testid="card-faq">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <MessageSquare className="w-5 h-5" />
            Frequently Asked Questions
          </CardTitle>
          <CardDescription>Common questions about using RangeMeridian</CardDescription>
        </CardHeader>
        <CardContent>
          <Accordion type="single" collapsible className="w-full">
            {faqItems.map((faq, index) => (
              <AccordionItem key={index} value={`faq-${index}`} data-testid={`faq-item-${index}`}>
                <AccordionTrigger className="text-left">{substituteTokens(faq.question, HELP_TOKENS)}</AccordionTrigger>
                <AccordionContent className="text-muted-foreground">
                  {substituteTokens(faq.answer, HELP_TOKENS)}
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </CardContent>
      </Card>

      {/* Need More Help */}
      <Card data-testid="card-more-help">
        <CardContent className="flex flex-col sm:flex-row items-center justify-between gap-4 py-6">
          <div>
            <h3 className="font-semibold">Need More Help?</h3>
            <p className="text-sm text-muted-foreground">
              Open a ticket. Pax answers first, and what Pax cannot settle is passed on and stays open.
            </p>
          </div>
          <Button className="min-h-11 pointer-fine:sm:min-h-9" onClick={onNavigateToSupport} data-testid="button-contact-support">
            <Headphones className="w-4 h-4 mr-2" />
            Contact Support
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
