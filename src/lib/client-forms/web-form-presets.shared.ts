/**
 * Ready-made web forms. Choosing one creates a template the workspace then owns: labels, required
 * and hidden can be changed per template like any other form.
 */
import type { FormField, FormTemplateSettings } from "./client-forms.shared";

/** Trades and home-service businesses in the UK, as the business owner would describe themselves. */
export const UK_TRADES = [
  "Air conditioning & refrigeration engineer",
  "Architect / architectural technician",
  "Asbestos removal",
  "Bathroom fitter",
  "Bricklayer",
  "Builder (general)",
  "Carpenter / joiner",
  "Carpet & flooring fitter",
  "CCTV & security systems installer",
  "Chimney sweep",
  "Cladding installer",
  "Cleaner (domestic / commercial)",
  "Conservatory & orangery installer",
  "Damp proofing specialist",
  "Decking installer",
  "Demolition contractor",
  "Drainage engineer",
  "Driveway & paving contractor",
  "Electrician",
  "EV charger installer",
  "Extension builder",
  "Fencing contractor",
  "Fire alarm & safety installer",
  "Garage door installer",
  "Gardener",
  "Gas engineer",
  "Glazier / window & door fitter",
  "Groundworker",
  "Guttering & fascias",
  "Handyman",
  "Heat pump installer",
  "Heating engineer / boiler installer",
  "Insulation installer",
  "Interior designer",
  "Kitchen fitter",
  "Landscaper",
  "Locksmith",
  "Loft conversion specialist",
  "Painter & decorator",
  "Pest control",
  "Plasterer / renderer",
  "Plumber",
  "Removals",
  "Roofer",
  "Scaffolder",
  "Skip hire / waste removal",
  "Solar panel installer",
  "Steel fabricator / welder",
  "Stonemason",
  "Surveyor",
  "Swimming pool & hot tub installer",
  "Tiler",
  "Tree surgeon",
  "Underfloor heating installer",
  "Waterproofing / tanking",
  "Other",
] as const;

const ACCREDITATIONS = [
  "Gas Safe",
  "NICEIC",
  "NAPIT",
  "OFTEC",
  "HETAS",
  "MCS",
  "TrustMark",
  "Federation of Master Builders (FMB)",
  "Checkatrade",
  "Which? Trusted Trader",
  "TrustATrader",
  "MyBuilder",
  "Rated People",
  "CHAS",
  "SafeContractor",
  "Constructionline",
  "None yet",
];

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

type Section = { title: string; fields: Array<Omit<FormField, "page" | "section">> };

function build(sections: Section[]): FormField[] {
  return sections.flatMap((s, i) => s.fields.map((f) => ({ ...f, page: i, section: s.title })));
}

/** What we need to set up a new trades client: who they are, what they do, where, and how leads reach them. */
export function tradesOnboardingFields(): FormField[] {
  return build([
    {
      title: "Your business",
      fields: [
        { name: "business_name", label: "Business name", type: "text", required: true, leadField: "company_name" },
        {
          name: "business_type",
          label: "Business type",
          type: "radio",
          required: true,
          options: ["Sole trader", "Partnership", "Limited company"],
        },
        { name: "companies_house_number", label: "Companies House number", type: "text", help: "Limited companies only.", maxLength: 10 },
        { name: "vat_registered", label: "VAT registered", type: "radio", options: ["Yes", "No"] },
        { name: "website", label: "Website", type: "text", placeholder: "https://" },
        { name: "google_business_profile", label: "Google Business Profile link", type: "text", help: "So we can match your reviews and opening hours." },
      ],
    },
    {
      title: "Main contact",
      fields: [
        { name: "contact_name", label: "Full name", type: "text", required: true, leadField: "full_name" },
        { name: "contact_role", label: "Role", type: "text", placeholder: "Owner, office manager…" },
        { name: "contact_email", label: "Email", type: "email", required: true, leadField: "email" },
        { name: "contact_mobile", label: "Mobile number", type: "tel", required: true, leadField: "phone", placeholder: "07…" },
        { name: "best_time_to_call", label: "Best time to reach you", type: "select", options: ["Morning", "Lunchtime", "Afternoon", "Evening", "Any time"] },
      ],
    },
    {
      title: "Your trade",
      fields: [
        { name: "primary_trade", label: "Main trade", type: "select", required: true, options: [...UK_TRADES] },
        { name: "other_trades", label: "Other trades you offer", type: "multiselect", options: [...UK_TRADES] },
        {
          name: "services_wanted",
          label: "Jobs you want more of",
          type: "text",
          multiline: true,
          required: true,
          help: "The work you'd most like enquiries for — e.g. full rewires, boiler installs, kitchen refits.",
        },
        { name: "jobs_not_taken", label: "Jobs you don't take on", type: "text", multiline: true },
        {
          name: "typical_job_value",
          label: "Typical job value",
          type: "select",
          options: ["Under £500", "£500 – £2,000", "£2,000 – £10,000", "£10,000 – £50,000", "Over £50,000"],
        },
        { name: "team_size", label: "Team size", type: "select", options: ["Just me", "2 – 5", "6 – 15", "16 – 50", "Over 50"] },
      ],
    },
    {
      title: "Where you work",
      fields: [
        { name: "business_postcode", label: "Business postcode", type: "text", required: true, maxLength: 10 },
        {
          name: "areas_covered",
          label: "Areas you cover",
          type: "text",
          multiline: true,
          required: true,
          help: "Towns, cities or postcode districts — e.g. Leeds, Wakefield, LS1–LS29.",
        },
        { name: "travel_radius", label: "How far you travel", type: "select", options: ["Up to 5 miles", "Up to 10 miles", "Up to 20 miles", "Up to 30 miles", "Up to 50 miles", "Further / nationwide"] },
      ],
    },
    {
      title: "Hours & enquiries",
      fields: [
        { name: "working_days", label: "Working days", type: "multiselect", required: true, options: DAYS },
        { name: "working_hours", label: "Working hours", type: "text", required: true, placeholder: "e.g. 8am – 5pm" },
        { name: "emergency_callouts", label: "Do you take emergency / out-of-hours call-outs?", type: "radio", options: ["Yes", "No"] },
        {
          name: "enquiry_handling",
          label: "How should new enquiries reach you?",
          type: "multiselect",
          required: true,
          options: ["Transfer the call to me", "Text message", "Email", "WhatsApp", "Book straight into my calendar"],
        },
        { name: "transfer_number", label: "Number to transfer calls to", type: "tel", help: "If different from your mobile." },
        { name: "notification_email", label: "Email for new enquiries", type: "email", help: "If different from your main email." },
        { name: "calendar_link", label: "Online booking / calendar link", type: "text", help: "Cal.com, Calendly or Google Calendar, if you use one." },
      ],
    },
    {
      title: "Accreditations & insurance",
      fields: [
        { name: "accreditations", label: "Accreditations & memberships", type: "multiselect", options: ACCREDITATIONS },
        { name: "public_liability", label: "Public liability insurance", type: "radio", required: true, options: ["Yes", "No"] },
      ],
    },
    {
      title: "Billing",
      fields: [
        { name: "billing_email", label: "Billing email", type: "email", help: "Where invoices go, if not your main email." },
        { name: "billing_address", label: "Billing address", type: "text", multiline: true },
        { name: "anything_else", label: "Anything else we should know?", type: "text", multiline: true },
        {
          name: "confirm_details",
          label: "I confirm these details are correct and I'm happy to be contacted about setting up my account.",
          type: "checkbox",
          required: true,
        },
      ],
    },
  ]);
}

export interface WebFormPreset {
  id: string;
  name: string;
  category: string;
  description: string;
  fields: () => FormField[];
  settings: FormTemplateSettings;
}

export const WEB_FORM_PRESETS: WebFormPreset[] = [
  {
    id: "uk_trades_onboarding",
    name: "Trades client onboarding",
    category: "onboarding",
    description:
      "Everything we need to get you set up: your business, your trade, the areas you cover and how you'd like new enquiries to reach you. It takes about five minutes.",
    fields: tradesOnboardingFields,
    settings: { addToPipeline: true, pipelineStage: "lead" },
  },
];
