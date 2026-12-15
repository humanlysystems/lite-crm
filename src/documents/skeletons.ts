// Blank skeletons a template can start from (design §8). Headings and merge fields only: no legal wording
// ships with the app. Each says so at the top, and the sender replaces every bracketed line.

const NOTICE = "*Example only, not legal advice. Replace every bracketed line with your own wording, or ask your lawyer for it.*";

export const SKELETONS = [
  {
    name: "Mutual NDA (example)",
    typeLabel: "NDA",
    body: `${NOTICE}

## Parties
{{company.legal_name}}, {{company.address}}

{{client.company}}, {{client.address}}

## Purpose
[Why the parties will share information.]

## Confidential information
[What counts as confidential, and what doesn't.]

## Obligations
[How each party protects it, and for how long.]

## Term
[When this starts and ends.]

## Signatures
Signed electronically on the dates shown on the signature page.`,
  },
  {
    name: "Statement of work (example)",
    typeLabel: "SOW",
    body: `${NOTICE}

## Parties
{{company.legal_name}} and {{client.company}}

## Project
{{deal.name}}

## Scope
[What will be delivered.]

## Timeline
From {{poc.start}} to {{poc.end}}.

## Fees
{{deal.amount}}, [payment terms].

## Acceptance
[How the work is accepted.]

## Signatures
Signed electronically on the dates shown on the signature page.`,
  },
  {
    name: "Proposal (example)",
    typeLabel: "Proposal",
    body: `${NOTICE}

Prepared for {{client.contact_name}}, {{client.company}}, on {{today}} by {{sender.name}}.

## The problem
[What the client needs.]

## What we propose
[The solution.]

## Investment
{{deal.amount}}

## Next steps
[What happens after signing.]`,
  },
  {
    name: "Quote (example)",
    typeLabel: "Quote",
    body: `${NOTICE}

Prepared for {{client.contact_name}}, {{client.company}}, on {{today}} by {{sender.name}}.

## What we offer
{{deal.products}}

## Terms
[Payment terms, delivery, and what the price includes.]

## Valid until
This quote can be signed until {{valid_until}}.

## Acceptance
Signing below accepts this quote at the prices above.`,
  },
];
