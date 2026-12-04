# Browsing, credentials and payments for a self-hosted generalist agent (state as of 2026-12-04)

Context: sbrain runs Claude Code agents on a VPS (datacenter IP), with no browser today. The owner is in France, uses Bitwarden, has a Mac, and since the 2026-12-04 pivot hands agents their card and passwords ("anything the owner can do, the agent can do"). These notes rank options on capability, reliability, cost and ban/ToS risk, not on restriction.

Evidence note: this research used ~22 search/fetch calls. Many sources are vendor pages or vendor-run benchmarks, and some are SEO aggregators. Each finding is labeled where that matters. Anything dated before 2026-06-04 is flagged **[>6 mo]**.

---

## 1. Agent browsers and anti-bot: what gets through (Amazon, Cloudflare, French sites), and VPS vs Mac vs home device

### Takeaway
On a VPS with a datacenter IP, a plain headless Playwright run will be blocked or CAPTCHA-gated on many commercial sites. The fix is either a managed stealth cloud browser, which bundles residential proxies and CAPTCHA solving, or driving a real Chrome on a residential connection (the owner's Mac or a home box). The leading managed option on both a stealth benchmark and Online-Mind2Web is Browser Use Cloud at about $0.06 per browser-hour plus $5/GB of proxy traffic, but both of those numbers are self-published by Browser Use. Amazon is actively hostile to third-party agents, legally and in its robots.txt and terms.

### Cited Findings
**Managed cloud browsers (pricing and stealth)**
- Browser Use's comparison page (stealth measured 2026-09-25, plans checked 2026-10-24) gives these "Stealth Bench V2" pass rates over 100 hard sites × 2 visits: Browser Use Cloud 90.5%, Anchor 82%, Kernel 80.5%, Browserbase 78.5% (standard mode), Browserless 77.5%, Steel 74.5% (no stealth on standard plans), Hyperbrowser 73.5%. — [Browser Use, Cloud Browsers compared](https://browser-use.com/cloud-browsers)
  - **Caveat:** Browser Use runs this benchmark itself. It picked the sites because its own cloud had historically passed them where stock Chrome with a US proxy failed. Browserbase and Hyperbrowser ran in standard mode because their stronger stealth modes require Enterprise plans. — [same page](https://browser-use.com/cloud-browsers)
- Pricing on the same page:
  - Browser Use Cloud: $0.06 per browser-hour billed by the minute, no subscription, $5/GB residential proxy, automatic CAPTCHA solving, saved profiles for reusing logins.
  - Anchor: free credits, then $50 or $2,000 per month. Offers "managed logins".
  - Kernel: free, $30 or $200 per month, plus usage. Its browser image is Apache-2.0 and runs in Docker.
  - Browserbase: free, $20 or $99 per month with hours included.
  - Steel: pay as you go after $30 of credits, or $250 per month. steel-browser is Apache-2.0 and self-hostable.
  - Hyperbrowser: free, $30 or $100 per month.
  - [Browser Use](https://browser-use.com/cloud-browsers)
- Conflicting price data: some third-party reviews from Oct–Nov 2026 cite $0.02 per browser-hour for Browser Use Cloud, and an older review lists $29/$299/$999 monthly plans that are reportedly no longer offered. Treat $0.06/h as current. — [adscrawl review](https://blog.adscrawl.net/browser-use-cloud-review?lang=en); [agenticindex](https://agenticindex.io/vendors/browser-use); [Browser Use vs Hyperbrowser](https://browser-use.com/posts/browser-use-vs-hyperbrowser)

**Task-success benchmarks (Online-Mind2Web: 300 tasks on 136 live sites)**
- Steel's leaderboard (updated 2026-10-11) puts Browser Use Cloud (bu-max) first at 97.0% (a March 2026 run, **[>6 mo]**), then GPT-5.4 native computer use at 93.0% and TinyFish at 90.0%. — [Steel leaderboard](https://leaderboard.steel.dev/leaderboards/online-mind2web/)
- Yutori's page (2026-08-05) lists Hark "Handoff" at 97.7% as the top official human-evaluated score and Yutori Navigator n1.5 at 97.3%. — [Yutori](https://yutori.com/leaderboards/online-mind2web)
- Judges disagree a lot. AutoCua scored 88.0% under the official WebJudge but 98.7% under Browser Use's judge prompt (run 2026-11-29/30). Self-reported "97–98%" figures that rely on the Browser Use judge are inflated against the official judge. — [AutoCua results repo](https://github.com/ComputerUseAgent/Mind2Web-Benchmark); [Browser Use self-report](https://browser-use.com/posts/online-mind2web-benchmark)

**Open-source stealth drivers (self-hosted)**
- These comparisons are blog-grade with small samples:
  - A May 2026 test on 31 Cloudflare-protected sites found nodriver 28 OK, 3 gated, 0 blocked. **[>6 mo]**
  - Other 2026 runs with rotating residential proxies put Camoufox first.
  - One author measured Patchright headed at 100% and Camoufox headless at 90%.
  - Camoufox has no built-in solver for interactive Turnstile, but clicking the Turnstile frame with `disable_coop=True` passed in one test.
  - Startup time: Camoufox about 10 s vs Patchright about 4 s. Patchright is the easiest drop-in for Playwright code.
  - [ScrapingBee Camoufox guide](https://www.scrapingbee.com/blog/how-to-scrape-with-camoufox-to-bypass-antibot-technology/); [techinz benchmark](https://automation.techinz.dev/blog/browser-automation-benchmark-2026); [scrapewise](https://scrapewise.ai/blogs/playwright-stealth-2026); [ijazurrahim tests](https://ijazurrahim.com/blog/stealth-browsers-tested-2026.html)
- No independent, rigorous Turnstile head-to-head for 2026 was found. Sources conflict on whether nodriver passes Cloudflare Enterprise/Turnstile. — [scrapewise](https://scrapewise.ai/blogs/bypass-cloudflare-akamai-perimeterx-web-scraping-2026)

**Residential proxies (if self-hosting the browser on the VPS)**
- Per-GB prices vary by tier and source:
  - Bright Data: $2.50/GB on its own blog (checked July 2026). Third parties cite $4–5.04/GB, and one calculator gives $8.40/GB at 10 GB pay-as-you-go.
  - Oxylabs: about $6/GB.
  - IPRoyal: $7/GB for 1 GB pay-as-you-go (traffic does not expire), or $4.90–5.95/GB in tiers.
  - Decodo: $35 for 10 GB.
  - Mostly affiliate sources. — [Bright Data blog](https://brightdata.com/blog/proxy-101/best-residential-proxy-providers); [Proxyway](https://proxyway.com/best/residential-proxies?nab=1); [dev.to price comparison](https://dev.to/ethan_walker995/cheapest-residential-proxy-providers-in-2026-price-per-gb-comparison-38g3)

**Driving the owner's real Chrome (Mac or home device)**
- `browser-use/browser-harness` (MIT, about 19.4k stars) lets Claude Code, Codex or Cursor drive the user's real, logged-in Chrome over CDP. Setup is a checkbox at `chrome://inspect/#remote-debugging`, plus "Allow" on Chrome 144+. Approval covers the whole browser.
  - Its own benchmark (Codex only, one run per task) gives a mean score of 60.4, no significant difference from Playwright MCP or Chrome DevTools MCP, and a median of 9.0 min per task.
  - It is now "the engine inside Browser Use".
  - It does not document driving the browser from a remote VPS. For remote browsers it points to Browser Use Cloud.
  - [GitHub browser-harness](https://github.com/browser-use/browser-harness)
- Claude in Chrome: an extension that acts in the user's own Chrome session with its logins. One practitioner says it "isn't built to run unattended". — [labodeludo](https://labodeludo.dev/en/blog/claude-in-chrome-quand-lagent-doit-passer-par-linterface-web/); [goodaiguide](https://goodaiguide.com/resources/claude-in-chrome/)
- Headless options for Claude Code:
  - Playwright MCP: `claude mcp add playwright -- npx @playwright/mcp@latest --headless --isolated`.
  - Chrome DevTools MCP can also run headless.
  - Claude Code "computer use" is reported as macOS-only, research preview, for native apps rather than web (checked 2026-11-23, third-party). [UNVERIFIED]
  - [simular.ai](https://www.simular.ai/articles/how-to-have-claude-control-your-computer); [allierays](https://allierays.com/posts/browser-tools-for-claude-code/)

**OpenAI Atlas / agent mode**
- Atlas agent mode launched in preview for Plus, Pro and Business users. — [OpenAI, Introducing ChatGPT Atlas](https://openai.com/index/introducing-chatgpt-atlas/) **[>6 mo]**
- One secondary source says OpenAI announced on 2026-07-09 that it would deprecate Atlas and fold browser agent features into ChatGPT and Codex. Not confirmed on an official page. [UNVERIFIED] — [tech-insider](https://tech-insider.org/chatgpt-atlas-vs-perplexity-comet-vs-edge-copilot-2026/)

**Amazon: legal and technical stance**
- Timeline of Amazon v. Perplexity:
  - March 2026: a district judge enjoined Perplexity's Comet agent from shopping on Amazon. **[>6 mo]**
  - 2026-08-04: the Ninth Circuit vacated the injunction, holding that the *user*, not the agent developer, is the one accessing the site. It called the holding fact-specific to Comet's architecture. En banc rehearing was denied 2026-09-10.
  - 2026-11-30: a CFAA claim survived only for Comet iOS, which reaches password-protected pages through Perplexity's servers. Amazon's terms-of-service theories remain open.
  - [CNBC](https://www.cnbc.com/2026/03/10/amazon-wins-court-order-to-block-perplexitys-ai-shopping-agent.html); [Troutman](https://www.troutmanprivacy.com/2026/08/ninth-circuit-holds-human-user-not-developer-of-ai-agent-responsible-for-websites-accessed/); [TNW](https://thenextweb.com/news/amazon-loses-perplexity-comet-ai-shopping-ruling); [wisevoter](https://wisevoter.com/world/us/2026/12/01/amazon-perplexity-comet-lawsuit-proceeds)
- As of 2026-11-13, amazon.com's robots.txt bars 99 named crawlers and agents, up from 3 in 2024. These include user-initiated agents such as ChatGPT-User and Perplexity-User. On 2026-09-20 Amazon blocked Meta's Muse shopping agent through its Conditions of Use. — [FourWeekMBA](https://fourweekmba.com/ai-amazon-now-bars-99-crawlers-and-ai-agents-up-from-3-in-2024/); [Search Engine Journal](https://searchenginejournal.com/amazon-blocked-metas-muse-and-robots-txt-had-nothing-to-say/590494)

**French sites**
- Leboncoin uses DataDome across web and mobile (vendor case study; 9.5M malicious requests blocked per day). — [DataDome](https://datadome.co/customers-stories/how-leboncoin-blocks-millions-of-malicious-requests-every-day/)
- DataDome's behavioral AI can trigger blocks after a few successful requests. — [Scrapfly](https://scrapfly.io/blog/posts/how-to-bypass-datadome-anti-scraping)
- DataDome counted 7.9B AI-agent requests in Jan–Feb 2026 and reports Comet being abused for fake account creation, which drives tighter agent filtering. — [DataDome agentic threats 2026](https://datadome.co/threat-research/agentic-threats-and-industry-trends-defining-2026-so-far/)

### Inferences
- For a personal agent doing a few tasks a day, cost is dominated by LLM tokens, not browser-hours. Browser Use Cloud at $0.06/h plus a few hundred MB of proxy traffic per task comes to cents per task. A managed stealth browser is therefore cheap insurance against the "20 minutes stuck on a CAPTCHA" failure.
- The most robust option against anti-bot systems is a real Chrome on the owner's residential IP with their real cookies and history. It is real hardware, has a long-lived profile, is not a datacenter ASN, and is already trusted by the target sites. The catch: browser-harness has no documented VPS→Mac remote path. Getting there needs a tunnel (Tailscale) exposing the Mac's CDP port, or a small always-on home device (a Mac mini or N100 box) running headed Chrome. I have not verified that this setup works.
- Amazon (amazon.fr included) is the riskiest target for ToS and account bans. Logged-in agent purchases through the owner's own browser and account most closely match the Ninth Circuit's "the user is the accessor" framing. Datacenter IPs, or cloud-hosted sessions that relay the owner's credentials (the Comet-iOS pattern that kept the CFAA claim alive), carry more risk.
- Self-hosting Camoufox or Patchright plus residential proxies on the VPS is feasible and cheap per GB. But the CAPTCHA-solving, fingerprint upkeep and proxy-tuning work makes it an operations burden, which goes against the vision's "under an hour a week".

### Gaps
- No independent (non-vendor) stealth benchmark of the managed browsers, and no per-site success data for amazon.fr, Fnac, Cdiscount, Leboncoin, SNCF Connect or French government sites.
- Kernel, Anchor, Steel, Hyperbrowser and Skyvern per-hour rates were not verified on their own pricing pages. Notte, Skyvern and Stagehand v3 specifics were not researched within the call budget.
- CAPTCHA-solver pricing (2Captcha, CapSolver) and success rates on Turnstile and DataDome were not researched.
- Whether Claude in Chrome can be driven from a remote Claude Code session (VPS) is unverified.
- No benchmark covers mobile proxies or a home-device relay specifically.

---

## 2. Persistent logged-in sessions and 2FA/OTP handling

### Takeaway
Persistent profiles (cookies plus local storage) are standard: Browser Use Cloud "profiles", Anchor "managed logins", and a Chrome user-data-dir when self-hosted. A real long-lived profile also triggers fewer 2FA and "new device" challenges. For OTP: TOTP seeds stored in the vault are fully automatable (Bitwarden Agent Access returns a `totp` field). Email codes are solvable by giving the agent mailbox access. SMS codes are the hard case: rented virtual numbers are often refused, so the owner's real number needs an SMS forwarder.

### Cited Findings
- Browser Use Cloud offers "saved profiles to reuse logins". Anchor advertises "managed logins for apps agents sign into". — [Browser Use comparison](https://browser-use.com/cloud-browsers)
- Bitwarden Agent Access returns fields including `username`, `password` and `totp` for a domain or item ID. — [bitwarden/agent-access README](https://github.com/bitwarden/agent-access)
- Email OTP: an agent can watch its own inbox and extract the code. An agent inbox does nothing for SMS codes. — [AgentMail blog](https://www.agentmail.to/blog/when-your-ai-agent-hits-2fa-or-an-email-otp)
- SMS OTP services for agents exist (vendor claims):
  - Agent OTP: rents a number, waits, and returns the code.
  - VirtualSMS: MCP server.
  - SV Number: MCP tools, press release Oct 2026.
  - MailSlurp: real phone numbers.
  - Some services reject VoIP numbers, so acceptance depends on the target site.
  - [Product Hunt Agent OTP](https://www.producthunt.com/products/agent-otp); [mcpservers VirtualSMS](https://mcpservers.org/fr/servers/virtualsms-io/mcp-server); [Telco Magazine / SV Number](https://telcomagazine.com/globenewswire/3386925); [dev.to phone verification guide](https://dev.to/fathin_dosunmu/the-complete-guide-to-phone-verification-for-ai-agents-in-2026-3j7); [MailSlurp](https://www.mailslurp.com/product/email-and-sms-for-agents/)
- Notte describes an "agent identity" that combines a real SMS number, programmatic email and TOTP handling. — [Notte glossary](https://www.notte.cc/glossary/browser-identity/how-do-ai-agents-handle-2fa-mfa)

### Inferences
- For the owner's *existing* accounts, codes go to their own phone number and email, not to a rented number. So the practical setup has four parts:
  1. Migrate every account that allows it to TOTP stored in Bitwarden, so the agent fills it automatically.
  2. Give the agent read access to the owner's mailbox for email codes. sbrain already has connectors to build on.
  3. Add an SMS forwarder on the owner's Android phone, or an iOS Shortcuts automation, that pushes incoming SMS to sbrain. [UNVERIFIED: iOS automation limits]
  4. Use push-approval 2FA (bank apps, Google prompts) as a human-in-the-loop step through Telegram.
- Rented virtual numbers only make sense for new throwaway accounts, and French banks, Amazon and Google often refuse them.
- Keeping one long-lived profile per site and per identity reduces both 2FA prompts and bot scoring. Rotating proxies or fingerprints on a logged-in account raises "suspicious login" challenges.

### Gaps
- No source quantifies how often persistent cloud profiles get logged out or re-challenged, for example by Amazon, Google or French banks.
- No primary-source check of iOS SMS-forwarding feasibility in 2026, or of French carrier SMS-forwarding services.
- Passkey-only logins (WebAuthn bound to the owner's device): no agent-compatible solution was found, apart from the device-local Chrome approach.

---

## 3. Credentials: Bitwarden, 1Password, and how agents fill them

### Takeaway
Bitwarden now has an official, open-source "Agent Access" protocol and CLI (`aac`), in early preview. It pairs an agent with the owner's Bitwarden vault through an E2E tunnel and returns credentials, TOTP included, per domain. This fits the owner's existing Bitwarden setup directly. 1Password's competing route is approval-gated autofill in the browser, integrated with Browserbase (changelog 2026-10-22) and reportedly with Claude in Chrome. It is more polished, but it is per-request approval on the owner's device and would require switching vaults. Under the efficiency pivot, the simplest option is the `bw` CLI or `aac` on the VPS with an unlocked session, injecting credentials into the browser automation code (not into the LLM context).

### Cited Findings
- Bitwarden Agent Access ("AAC"):
  - What it is: an open protocol, CLI and SDK to "provide agents with credentials without exposing their entire vault". It builds an E2E-encrypted tunnel between a remote system and a credential provider.
  - Commands: `aac listen` (vault side, `/unlock`, generates a pairing token), `aac connect --token … --domain … --output json`, and `aac run`, which injects credentials as environment variables into a child process and never writes them to stdout or disk.
  - Provider: requires the `bw` CLI on PATH.
  - SDKs: Rust, Python (UniFFI) and JS/WASM.
  - Status: "early preview", APIs may change. The relay server is demo-only. No version or date was given. Vaultwarden is not mentioned.
  - [GitHub bitwarden/agent-access](https://github.com/bitwarden/agent-access)
  - Secondary sources date its release to March 2026. **[>6 mo]** — [flaviocopes](https://flaviocopes.com/ai-agent-passwords/)
- A reusable pre-shared-key mode (`aac listen --reusable-psk`) is described for CI or unattended use. Third-party source. — [DeepWiki shell/CI examples](https://deepwiki.com/bitwarden/agent-access/5.3-shell-and-cicd-examples)
- 1Password "Secure Agentic Autofill":
  - Launched in early access 2025-10-08 through Browserbase **[>6 mo]**.
  - The agent requests a login, the human approves in 1Password, and the extension fills it. The model never sees the credential.
  - [1Password blog](https://1password.com/blog/closing-the-credential-risk-gap-for-browser-use-ai-agents); [gHacks](https://www.ghacks.net/2025/10/09/1password-says-it-has-a-solution-for-ai-agents-leaking-your-passwords/)
- Browserbase "1Password for Agents" changelog, 2026-10-22: the agent requests a specific login, the user approves or denies in 1Password on their device, then 1Password autofills, submits and clears the values. "Credentials never pass through your application, models, or logs." Plans, pricing and TOTP support are not stated. — [Browserbase changelog](https://www.browserbase.com/changelog/1password-for-agents)
- A first consumer integration, "1Password for Claude in Chrome", is reported from July 2026. Single secondary source. [UNVERIFIED] — [search synthesis: flaviocopes / Browserbase blog](https://www.browserbase.com/blog/browserbase-is-partnering-with-1password-for-agents)

### Inferences
- Given the pivot (agents are trusted, efficiency comes first), per-login human approval (the 1Password model) is an efficiency *cost*. Bitwarden AAC with a reusable PSK, or simply `bw` with a stored session key on the VPS, gives unattended access to the whole vault.
- The remaining reason to keep secrets out of the LLM context is not trust in the agent. It is that context is logged, sent to the model vendor, and exposed to prompt injection from web pages. Filling credentials through code (Playwright `fill()` from an env var) costs nothing extra and avoids that.
- With Vaultwarden self-hosted, the `bw` CLI works against it, and AAC uses `bw` as its provider. AAC likely works with Vaultwarden too, but this is not verified.
- Bitwarden Secrets Manager targets machine secrets (API keys), not personal web logins, so it adds little here. I did not research it directly.

### Gaps
- No primary Bitwarden blog or docs page with an AAC release date or roadmap. Vaultwarden compatibility is unverified.
- Whether the 1Password and Claude in Chrome integration exists and works in the EU is unverified.
- Browser Use Cloud and Anchor vault integrations (Bitwarden support?) were not checked.

---

## 4. Payments: agentic protocols, EU/France availability, cards, and 3-D Secure

### Takeaway
As of late 2026, network-level agentic payments (Visa Intelligent Commerce, Mastercard Agent Pay) are live in Europe but only through issuer and merchant programs. In each EU flow, SCA is satisfied by the *human* confirming with a scheme payment passkey. Nothing gives a self-hosted agent a turnkey "agent card" in France. Stripe's Link agent wallet is US-first. Google AP2 has Revolut Pay as its first EU integration (account-to-account). For a self-hosted agent buying on ordinary French merchant sites, the practical method is still to type card details into ordinary checkouts. Use a dedicated virtual card with limits (Revolut virtual or single-use cards, Revolut Business API cards with spending limits). The owner approves 3-D Secure in their banking app on the phone (push), and the agent waits on the 3DS page. The friction cannot be removed by the agent, and frictionless 3DS depends on the issuer and merchant risk engines.

### Cited Findings
**Card networks**
- GPayments (2026-11-06, updated 2026-11-11):
  - Visa Intelligent Commerce: Visa announced on 2026-07-02 that agents were completing live purchases at independent merchant sites in Europe, with more than 30 European issuers.
  - Every transaction in the European Agentic Ready programme was secured with Visa Payment Passkeys.
  - The published material shows no issuer 3DS challenge inside the agent flow. Cardholders authenticate with scheme passkeys when the agent sets up a token or when a purchase needs confirming. The SCA obligation stays with the PSP.
  - Neither scheme has published volumes.
  - [GPayments, What is actually live](https://www.gpayments.com/blog/article/agentic-payments-what-is-live/)
- Visa's "Agentic Ready" programme for European issuers launched 2026-03-17 **[>6 mo]**. Live purchases were shown at the Visa Payments Forum in Paris (sources say June or early July 2026). "Intelligent Commerce Connect" was in pilot from April 2026. Secondary sources, dates conflict. — [FintechNewsCH](https://fintechnews.ch/payments/visa-ai-agent-payments-europe/84486/); [Shatale](https://shatale.com/blog/mastercard-agent-pay-visa-intelligent-commerce)
- Mastercard Agent Pay:
  - Santander and Mastercard ran Europe's first live end-to-end agent payment in March 2026, described by one source as a controlled environment **[>6 mo]**.
  - Mastercard said in June 2026 that all its European issuers were enabled at network level.
  - Worldline and ING ran a production transaction on 2026-06-02, and Nordea one on 2026-06-05.
  - Secondary sources. — [ai2.work](https://ai2.work/blog/mastercard-agent-pay-goes-live-first-ai-payment-in-europe-2026); [Shatale](https://shatale.com/blog/mastercard-agent-pay-visa-intelligent-commerce)
  - GPayments lists Mastercard's live authenticated agentic transactions only in Australia (2026-01-28), NZ, Singapore, Malaysia, South Korea and Thailand. That partly conflicts with the European claims above. — [GPayments](https://www.gpayments.com/blog/article/agentic-payments-what-is-live/)
- France: in September 2026 (7 or 9 Sept), Visa's test agent bought from Cleverbridge with a French consumer Revolut card, authenticated with Visa Payment Passkey. It was an experiment, not a public service. — [search synthesis: Finextra / PYMNTS](https://www.pymnts.com/news/payments-innovation/2026/revolut-makes-one-tap-checkout-compatible-with-google-agent-payments-protocol/) [dates conflict]

**Protocols and wallets**
- Google AP2: an open protocol with 60+ partners (PayPal, Mastercard, Adyen, Coinbase, Revolut). Revolut Pay was the first EU payment service integrated with Google's agentic commerce, in January 2026, using account-to-account flows **[>6 mo]**. — [Finextra](https://www.finextra.com/newsarticle/47156/revolut-pay-gets-ready-for-agentic-commerce); [fintech.global](https://fintech.global/2026/01/19/revolut-pay-targets-agentic-commerce-with-ap2-integration/)
- Stripe:
  - Stripe launched the "Link agent wallet" at Sessions 2026 (late April **[>6 mo]**). Users let agents pay with Link while keeping spending approvals and purchase visibility. — [Stripe Sessions 2026](https://stripe.com/blog/everything-we-announced-at-sessions-2026); [The Paypers](https://thepaypers.com/payments/news/stripe-launches-link-wallet-for-autonomous-ai-agent-payments)
  - One analysis describes it as one-time virtual cards per agent task. — [agenticplug](https://agenticplug.ai/blog/what-is-stripe-link-wallet-for-ai-agents)
  - EU availability conflicts: "US only at launch" vs "early access in Western Europe". No official Stripe country statement was found. — [agenticplug](https://agenticplug.ai/blog/what-is-stripe-link-wallet-for-ai-agents); [agenticeconomy substack](https://agenticeconomy.substack.com/p/stripe-just-shipped-the-full-agentic)
  - Stripe co-authored OpenAI's Agentic Commerce Protocol (ACP). ACP is a merchant-side protocol, so a merchant must implement it. — [MindStudio](https://www.mindstudio.ai/blog/openai-stripe-agentic-commerce-protocol-new-payment-stack-builders)
- PayPal: listed as an AP2 partner. No PayPal "agent toolkit" announcement was found in this search. [UNVERIFIED]

**SCA / 3DS in the EU**
- PSD2 requires SCA of the payer, the human. European agent pilots used user-bound payment passkeys. A US ChatGPT Wallet biometric approval "should not be assumed" to satisfy EU SCA. Secondary commentary. — [Norbr](https://norbr.com/insights-blog/payment-authentication-3d-secure-sca-delegated); [nhimg SPC guide](https://nhimg.org/secure-payment-confirmation-passkeys-guide)
- Secure Payment Confirmation builds on WebAuthn Level 3, a W3C Recommendation of 2026-08-25. The PSD2 RTS is Delegated Regulation (EU) 2018/389. — [nhimg](https://nhimg.org/secure-payment-confirmation-passkeys-guide)

**Virtual cards with limits (France-available issuers)**
- Revolut Business API virtual cards support:
  - periodic spending limits (day, week, month, quarter, year, all-time) and/or a single-transaction limit;
  - start and end dates;
  - merchant-category restrictions.
  - [Revolut Business API, manage cards](https://developer.revolut.com/docs/guides/manage-accounts/cards/manage-cards)
- Revolut's consumer AI assistant (AIR) can freeze cards or request a single-use virtual card. — [Revolut AIR blog](https://www.revolut.com/blog/post/air-ai-by-revolut/)

### Inferences
- **3DS is the main source of payment friction, and it is human-bound by law (PSD2 SCA).** The realistic pattern:
  1. The agent fills the card on the merchant checkout.
  2. When the issuer's 3DS challenge appears, sbrain pings the owner on Telegram ("approve €23.90 at X in your Revolut app").
  3. The owner taps approve in the bank app (OOB push). The agent polls the 3DS iframe until it clears.
  - This takes 10–60 s of owner attention and fails if the owner is away; challenge windows usually time out after about 5–10 min. [ASSUMPTION]
  - Many low-value or low-risk payments go frictionless (no challenge), helped by low-value exemptions and merchant TRA, so the per-task attention cost is often zero. [ASSUMPTION: no 2026 frictionless-rate data found for French issuers]
- Card choice:
  - A **Revolut** (personal or Business) virtual card dedicated to the agent, with a monthly limit and per-transaction cap. The Business API lets sbrain create cards and change limits programmatically.
  - Single-use cards stop subscription traps but break merchants that store cards (Amazon).
  - Qonto (business) has virtual cards, but its API card-creation capabilities were not verified.
- Network agentic tokens (Visa/Mastercard) only help at merchants enrolled in those programmes, through participating issuers and *registered* agent platforms. A self-hosted Claude Code agent is not a registered agent and cannot obtain those tokens today. Plain card-on-file plus 3DS is the method that works everywhere.
- ACP and AP2 require merchant-side adoption. For "buy a colour-changing light ball", ordinary French or EU e-shops and Amazon.fr are unlikely to expose ACP/AP2 endpoints to a self-hosted agent. Browser checkout remains the universal path.

### Gaps
- No primary Visa or Mastercard developer docs were read. Whether any French issuer (BNP, SG, Crédit Agricole, Boursorama, Revolut FR, Qonto) has enrolled consumer cards in Agentic Ready or Agent Pay was not found.
- Lydia/Sumeria virtual-card features and APIs, Qonto card API limits, and Stripe Issuing availability for EU *individuals* were not verified. Stripe Issuing serves businesses; an individual would need a company.
- No 2026 data on 3DS challenge rates or timeouts for French cards.
- PayPal agent toolkit status is unverified.

---

## 5. Desktop computer use (full GUI VM) vs browser-only

### Takeaway
Computer-use models are now strong on OSWorld-Verified: the top framework scores about 90%, and the best general model, `claude-fable-5`, about 86% (snapshot 2026-11-18, aggregator). The much harder OSWorld 2.0 tops out around 44%. Almost everything in this brief (shopping, logging in, forms) happens in a browser, where DOM/CDP-based agents are faster and cheaper than pixel-based ones. A full GUI VM is worth it only for native desktop apps, sites that defeat DOM automation, or tasks that span apps.

### Cited Findings
- OSWorld-Verified (read 2026-11-18): Intelligence-Indeed Agent 90.19% (agentic framework). `claude-fable-5` 85.96% is the best general model without an extra framework. Coasty CUA v1 82.81%. — [benchmarkingagents.com](https://benchmarkingagents.com/osworld/); [Steel OSWorld leaderboard](https://leaderboard.steel.dev/leaderboards/osworld/)
- Other entries: Yutori Navigator n2 85.3%; Pointer 83.6% with Claude Opus 4.7. Third-party tracker figures conflict (Qwen3.8-Max 86.1%). — [Yutori](https://yutori.com/leaderboards/osworld-verified); [Pointer](https://www.pointer.ai/blog/sota); [presenc.ai](https://presenc.ai/research/osworld-computer-use-leaderboard-2026)
- OSWorld 2.0 is much harder: the best official entry fully completes 44% of tasks. — [presenc.ai](https://presenc.ai/research/osworld-computer-use-leaderboard-2026)
- On Online-Mind2Web (web tasks), GPT-5.4 *native computer use* scores 93.0% vs 97.0% for Browser Use Cloud's DOM-plus-vision agent. — [Steel leaderboard](https://leaderboard.steel.dev/leaderboards/online-mind2web/)

### Inferences
- Pixel-based computer use costs more tokens per step (a screenshot each step) and runs slower. For web tasks it is slightly *less* accurate than a browser-native agent on the same benchmark. Browser-only should be the default. A VM desktop (e.g. a Linux VM with noVNC, or the Mac itself) should be reserved for native apps (a bank's desktop software, Electron apps without web versions) or as a fallback when a site blocks CDP automation entirely.
- If the owner's Mac becomes the residential browser host, it can also serve as the computer-use host, since Claude Code computer use is reported macOS-only [UNVERIFIED].

### Gaps
- Bytebot, Cua (trycua), OpenAI CUA pricing and status were not found in this search budget. Their maintenance status in late 2026 is unknown.
- No cost-per-task comparison between pixel computer use and DOM browser agents was found.

---

## 6. Recommended stack and expected success rate for "find a cheap colour-changing light ball online and order it"

### Takeaway
Recommended stack, highest success for the least owner time:
1. **Browser:** a managed stealth cloud browser (Browser Use Cloud, $0.06/h plus $5/GB, CAPTCHA solving included, persistent profiles) driven from the Claude Code agents on the VPS. Or, for logged-in high-value accounts such as Amazon.fr, the owner's real Chrome on the Mac or a home box over CDP (browser-harness / browser-use CLI), reached through a tunnel.
2. **Credentials:** Bitwarden, through the `bw` CLI or Bitwarden Agent Access (`aac`, early preview), with TOTP seeds in the vault. Mailbox access for email OTPs. An SMS forwarder from the owner's phone.
3. **Payment:** a dedicated Revolut virtual card with a monthly cap and per-transaction limit, with 3DS approved by the owner in the Revolut app after a Telegram ping.

Expected end-to-end success for this task is plausibly 70–90% unattended through checkout [ASSUMPTION]. The main failure points are 3DS (needs the owner's tap), anti-bot on Amazon, and judging "cheap enough / right product".

### Cited Findings
- Top web agents reach about 88–97% on Online-Mind2Web live-site tasks, depending on judge: 88.0% official WebJudge vs 98.7% Browser Use judge for the same run. — [AutoCua repo](https://github.com/ComputerUseAgent/Mind2Web-Benchmark); [Steel](https://leaderboard.steel.dev/leaderboards/online-mind2web/)
- Benchmark tasks generally stop *before* irreversible actions such as payment, and benchmark sites do not involve the owner's logged-in accounts. [ASSUMPTION based on Online-Mind2Web task design; not verified on the leaderboard page]
- Browser Use Cloud pricing and stealth: [browser-use.com/cloud-browsers](https://browser-use.com/cloud-browsers). Bitwarden AAC: [GitHub](https://github.com/bitwarden/agent-access). Revolut card limits: [Revolut API](https://developer.revolut.com/docs/guides/manage-accounts/cards/manage-cards). EU SCA is human-bound: [GPayments](https://www.gpayments.com/blog/article/agentic-payments-what-is-live/).
- The browser-harness benchmark (real Chrome, Codex) shows a median of 9.0 min per task, i.e. minutes rather than seconds. — [GitHub browser-harness](https://github.com/browser-use/browser-harness)

### Inferences
- Rough cost per order [ASSUMPTION]:
  - Browser: about 15–30 min of cloud-browser time ≈ $0.02–0.03, plus about 50–200 MB of proxy traffic ≈ $0.25–1.00.
  - LLM tokens on the owner's Claude subscription (per STATUS.md D-101) dominate in usage-window terms, not dollars.
  - The owner spends one 3DS tap (if challenged) and optionally one product-choice confirmation.
- Failure modes, ranked by likelihood [ASSUMPTION]:
  1. A 3DS challenge with the owner unavailable: the payment times out and the agent must retry later.
  2. Amazon.fr flags the session (new device, cloud IP): a "suspicious sign-in" email OTP or account lock. Use the owner's real Chrome or a stable persistent profile, never rotating IPs, for Amazon.
  3. A DataDome or Cloudflare interstitial on smaller French shops: handled by the managed browser's solver, or a fallback to the Mac browser.
  4. A wrong product choice (colour-changing vs remote-controlled, shipping time, AliExpress-style 3-week delivery): this is a judgement problem, not a tooling one.
  5. Checkout forms with address autocomplete or postcode widgets that break DOM automation.
- Fallback chain to minimise stuck time: managed cloud browser → owner's Mac Chrome → hand the task to the owner on Telegram with the cart pre-filled (a deep link). Set a hard timeout, e.g. 5 min on any CAPTCHA, before escalating.
- ToS and ban risk: Amazon's Conditions of Use and robots.txt now expressly target agents. The owner's own account is the asset at risk. The Ninth Circuit's "the user is the accessor" ruling reduces the legal risk to the owner, but it does not stop Amazon from closing an account. Spreading purchases across merchants that welcome agents, or using Amazon's own Rufus/"Buy for Me" where available, reduces exposure. Amazon EU availability of those features was not verified.

### Gaps
- No measured end-to-end purchase success rate exists for any agent on French merchants. The 70–90% figure is an assumption to validate with a small pilot: 10 real low-value purchases on a capped card.
- No data on how often amazon.fr re-challenges logins from a cloud browser vs a residential Mac.
- Whether Browser Use Cloud profiles can stay logged into Amazon for weeks is unknown.
