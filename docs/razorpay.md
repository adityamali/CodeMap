# CodeMap hosted billing

Settings → Billing works before the first repository is connected. NetGarage identifies the account. Razorpay hosts authorization and recurring payment collection. CodeMap never accepts card details. Existing Stripe configurations for older workspace deployments remain separate. Do not configure both providers for new sales.

## Merchant setup

1. In the [Razorpay dashboard](https://dashboard.razorpay.com/), verify merchant activation, Subscriptions eligibility and international recurring card support for the currencies you will offer. Confirm the business's tax treatment, cancellation and refund terms before taking payments.
2. Use matching test keys and test webhook credentials on an isolated test deployment. Use live credentials only for production. Set server secrets through the hosting provider or an ignored, access-restricted environment file. Never commit or send keys in chat. Configure the existing CodeMap origin, NetGarage sign-in and server-side Supabase storage first.
3. Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and an independent, high-entropy `RAZORPAY_WEBHOOK_SECRET`. Configure a webhook for all subscription events at `https://codemap.netgarage.in/billing/razorpay/webhook` on production or the corresponding public HTTPS URL on test. Use the matching secret in Razorpay. Use the original request body without transformation. Check dashboard delivery logs and alert on failures.
4. Review and provision plans with the commands below. Restrict the currency list to those approved for this merchant. The script lists existing plans and reuses exact CodeMap name, price, interval and currency matches. Run one provisioning job at a time. Never mix live and test plan IDs.
5. Store the generated `RAZORPAY_PLANS` JSON object as a server environment variable. Deploy the same tested build with all four settings. Without them checkout is unavailable. Verify the displayed local amount, seat count, and interval against Razorpay before authorizing. In test mode exercise successful authorization, a failed renewal, retries, cancellation, and signature errors before live use. Monitor successful webhook receipts in the dashboard.

```sh
npm run billing:plans -- --currencies=USD,INR
# With test credentials exported in this shell
npm run billing:plans -- --apply --currencies=USD,INR
# With live credentials exported and the catalog approved
npm run billing:plans -- --apply --live --currencies=USD,INR
```

The default preview makes no network requests. The apply command creates plan definitions only. A customer must authorize a subscription in Razorpay. Keep old configured IDs available for pending checkouts. Existing subscriptions keep their stored plan ID and terms. To change a paid plan or quantity, cancel renewal and subscribe to a new plan after the paid period ends. There is no automatic proration.

## What is metered

| Plan | New connected repositories | Monthly codemap_context calls | USD monthly or annual | INR monthly or annual |
| --- | ---: | ---: | --- | --- |
| Free | 3 | 2,000 | Free | Free |
| Pro | 25 | 25,000 | $9 or $84 | ₹499 or ₹4,990 |
| Team | 100 pooled | 50,000 per paid seat, pooled | $15 or $144 per seat | ₹999 or ₹9,990 per seat |

The full price catalog is in src/cloud/Pricing.ts. Amounts are in minor units. EUR, GBP, CAD, AUD and BRL are optional. Vercel country selection uses the request's country as a price hint with USD fallback. This is not tax residency verification. Non-Vercel deployments offer the configured currencies. Initial mandates are capped at 120 monthly or 10 annual payments. Each new checkout link expires after 24 hours.

Metering starts when configured. Pre-existing repositories are grandfathered. Hosted context tool calls count when accepted, before processing, including capture and impact calls. Usage resets at the UTC calendar month boundary. Local CLI and self-hosted use without billing remain unmetered. Existing maps stay accessible on downgrade. Direct GitHub-token clients use a separate quota tied to the GitHub user ID. Use a CodeMap agent connection to consume account or team capacity.

The purchasing account takes the first seat. A one-use invite is valid for 24 hours. A replacement invalidates the previous one. Seat membership pools capacity and never grants repository access. Removing a member frees the seat but leaves the billed quantity unchanged. Existing personal repository allocations do not move into the team on joining.

## Recovery and verification

- Account, invitation, project ownership and webhook deduplication records use the existing private codemap_records table in separate test and live namespaces. Back up these rows with the rest of the deployment. Preserve records when rotating API keys.
- The server checks plan details, subscription ownership, quantity and paid status against Razorpay. A redirect or browser-supplied status cannot grant access. If a notification is delayed, use Refresh payment status in Settings. An ambiguous creation attempt is held through the checkout expiry to avoid a second purchase.
- Reconcile provider records before manually repairing a failed operation. Check subscription notes for the CodeMap account digest and attempt ID. Never mark an account paid based on a screenshot. Verify the webhook secret and delivery attempts if payments remain pending. Refunds and disputes require merchant review in Razorpay.
- Run `npm run test:cloud` and `npm run test:web`. Local tests simulate Razorpay and do not authorize payments.

Provider references include [plans](https://razorpay.com/docs/api/payments/subscriptions/create-plan/), [subscriptions](https://razorpay.com/docs/api/payments/subscriptions/create-subscription/), [cancellations](https://razorpay.com/docs/api/payments/subscriptions/cancel-subscription/) and [webhook validation](https://razorpay.com/docs/webhooks/validate-test/).
