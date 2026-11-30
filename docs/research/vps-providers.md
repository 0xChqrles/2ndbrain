# Where to host the 2ndbrain box: VPS and server providers

**Snapshot date: 2026-11-30.** Prices were read that day from official pricing pages, official order-catalog APIs (OVHcloud, Vultr, Linode) and the JSON embedded in netcup's pages. Hosting prices moved a lot in 2026: memory prices rose sharply ("rampocalypse"), Hetzner raised prices twice and OVHcloud repriced its VPS range. **Re-check every number before you order.** Nothing was ordered and no account was opened. Every performance number comes from third-party benchmarks.

**Evidence tags** (the same as the other reports in `docs/research`):
- **[DOCS]**: an official provider page, catalog or API, with its URL.
- **[3P]**: a third-party source (benchmark site, press, forum), with its URL.
- **[UNVERIFIED]**: inferred, or a single anecdote, not confirmed.

Unless marked otherwise, prices are per month in EUR, **excluding VAT**. A French consumer pays 20 % VAT on top at every EU provider listed here.

---

## 0. TL;DR and recommendation

**What the workload needs.** About 8 to 12 vCPU, 32 GB RAM and 200 GB or more of NVMe, running 24/7. Most of the time it is I/O-bound (Claude Code sessions waiting on the API). It peaks during builds: `pnpm install`, `tsc`, `cargo`. There are no public ports: everything goes through Tailscale, plus outbound HTTPS.

1. **#1 for the owner: netcup Root Server RS 4000 G12.5.**
   - **Specs:** 12 dedicated AMD EPYC 9645/9655 cores (Zen 5), 32 GB ECC RAM, 512 GB NVMe on hardware RAID, 2.5 Gbit/s, flat-rate traffic, copy-on-write snapshots included.
   - **Price:** **€64.90/mo on a 12-month term**, location "No preference Europe" (AT/DE/NL), plus €0.50 for IPv4. That is about **€78.50/mo with 20 % VAT**. Month-to-month costs €85.99 (Nuremberg only), and a 24-month term costs €55.09 [DOCS netcup].
   - **Why:** it is the only offer that meets the preferred spec (dedicated cores, 32 GB, more than 200 GB NVMe) for under €100 including VAT. It has 50 % more cores and twice the disk of Hetzner's CCX33, at about 55 % of its price.
   - **Costs:** no hourly billing, a young REST API (beta since Oct 2025) with no maintained Terraform provider, ID or prepayment verification, and upgrades only (no downgrades).
2. **Runner-up: Hetzner Cloud.**
   - **CCX33:** 8 dedicated vCPU, 32 GB, 240 GB, **€117.99/mo in Helsinki** (€138.99 in Nuremberg).
   - **CPX62:** 16 shared vCPU, 32 GB, 640 GB, **€110.99 in Helsinki**.
   - **Pick it instead** when you want the best API, official Terraform provider and cloud-init, hourly billing, one-click rescale, firewalls, backups at +20 % and throwaway VMs. That is also the case when the install docs need a "scriptable default".
   - **Caveat:** since 26 June 2026, Hetzner has restricted new cloud-server creation for **new customers** and some randomly chosen existing ones [3P cloudfleet, 3P betterstack]. A fresh account may simply be unable to create the VM.
3. **Budget option: netcup VPS 4000 G12.5.**
   - **Specs:** 12 *shared* vCores, 32 GB ECC, 512 GB SSD.
   - **Price:** **€43.33/mo month-to-month** (EU) or €37.61 on a 12-month term, plus €0.50 for IPv4 [DOCS netcup].
   - **Ultra-budget with easy French billing: OVHcloud VPS-4 (2027 range).** 8 vCores, 24 GB, 200 GB NVMe, **€23.49/mo with no commitment**. Unlimited traffic, datacentres in France, daily backup [DOCS OVH catalog]. It has only 24 GB of RAM, and the CPU generation is not guaranteed (an OVH US VPS-4 2027 trial landed on Haswell) [3P VPSBenchmarks].
4. **Avoid for this workload:**
   - **Contabo:** recurring CPU-steal and disk-contention reports, and 2019-era EPYC 7282 even on its "dedicated" VDS.
   - **Oracle Always Free:** A1 reportedly halved to 2 OCPU / 12 GB in 2026, idle reclaim, chronic "out of capacity" errors.
   - **Hostinger:** the headline $25.99 needs 24 months prepaid and renews at $49.99. The month-to-month price is $73.99.
   - **AWS, GCP, Scaleway, Linode, Vultr, DigitalOcean, UpCloud:** 2 to 4 times the price for the same 8 vCPU / 32 GB, plus egress, block-storage and IPv4 extras.
   - **IONOS:** no 32 GB VPS, and a setup fee.
5. **ARM64 is not better value in Nov 2026.** Hetzner CAX31/CAX41 are sold out everywhere. netcup's ARM VPSs cost exactly the same as its x86 VPSs. Oracle's free ARM tier was cut. Scaleway's ARM BASIC2 is about €100 for 8/32. **Stay on x86_64.**
6. **Growth path:**
   - netcup: RS 8000 / 12000 / 16000 (16 to 24 cores, 64 to 128 GB). Upgrades stay within the same generation.
   - Hetzner: AX dedicated servers with hourly billing and no minimum term, plus GPU servers.
   - OVHcloud: Eco and Advance bare metal, and GPU.
   - When a GPU is needed for transcription, rent it **separately** (hourly GPU cloud) rather than moving the main box.

---

## 1. Requirements recap

| Need | Implication |
|---|---|
| 1–3 persistent Claude Code "Project Lead" sessions + task agents, each ~200–365 MiB RSS, mostly idle on network | RAM, not CPU, dominates baseline. Shared vCPU is fine for this part. |
| 1 heavy ultracode mission (4–6 concurrent model calls + builds/tests) + 1–2 light missions in rootless Docker | Build peaks want 8+ real cores and fast NVMe. Dedicated cores avoid steal-induced build time variance. |
| Postgres 18 + pgvector, optional CPU embedding model | Low-latency local disk (NVMe), 2–4 GB RAM for PG. |
| No public ports, Tailscale, outbound HTTPS to Anthropic/Google/Slack/GitHub/npm/crates/Telegram | Low traffic (well under 1 TB/mo). **Keep a public IPv4**: GitHub is still largely IPv4-only, so IPv6-only plans would need NAT64 [UNVERIFIED for late 2026; check before choosing IPv6-only]. |
| Snapshots/backups, resize, API/Terraform/cloud-init, Debian 13 / Ubuntu 24.04+ | Favours a real cloud (Hetzner/DO/Vultr). netcup and OVH VPS give snapshots but weaker automation. |
| Easy signup for strangers (OSS install docs) | Hetzner, netcup and OVH all run KYC or fraud checks. DO and Vultr are the low-friction (but expensive) options. |

---

## 2. Comparison table: ~8 vCPU / 32 GB / 200+ GB NVMe

The table is EU region, excluding VAT, month-to-month unless stated otherwise, and as of 2026-11-30. "Ded." means dedicated cores and "Shr." means shared.

| Provider and plan | vCPU | RAM | Disk | €/mo (excl. VAT) | Hourly? | IPv4 | Backups/snapshots | API / Terraform / cloud-init | Notes |
|---|---|---|---|---|---|---|---|---|---|
| **netcup RS 4000 G12.5** | 12 Ded. EPYC 9645/9655 (Zen 5) | 32 GB ECC | 512 GB NVMe (HW RAID) | **85.99** (1M, NUE) · **64.90** (12M, EU) · 55.09 (24M, EU) | No | +€0.50 (default) | CoW snapshots incl.; no backup product | REST API (beta 2025); TF provider stale; cloud-init [UNVERIFIED] | Best value meeting full spec [DOCS netcup] |
| netcup VPS 4000 G12.5 | 12 Shr. | 32 GB ECC | 512 GB SSD | **43.33** (1M, EU) · 37.61 (12M) · 31.90 (24M) | No | +€0.50 | CoW snapshots incl. | same as above | Budget 32 GB pick [DOCS netcup] |
| Hetzner Cloud **CCX33** | 8 Ded. AMD | 32 GB | 240 GB NVMe | **117.99** (HEL) · 138.99 (NBG) | Yes (€0.1891/h) | incl. | Backups +20 %, snapshots per GB | Excellent: hcloud API, official Terraform, cloud-init | New-customer creation restricted since 26 Jun 2026 [DOCS hetzner, 3P cloudfleet] |
| Hetzner Cloud **CPX62** | 16 Shr. AMD | 32 GB | 640 GB NVMe | **110.99** (HEL) · 130.49 (FSN/NBG) | Yes (€0.1779/h) | incl. | same | same | 20 TB traffic [DOCS hetzner] |
| Hetzner Cloud CPX42 (16 GB tier) | 8 Shr. EPYC Genoa | 16 GB | 320 GB NVMe | 59.49 (HEL) · 69.99 (FSN/NBG) | Yes | incl. | same | same | Nearest 16 GB option [DOCS hetzner] |
| Hetzner Cloud CX53 / CAX41 | 16 Shr. x86 / 16 Ampere | 32 GB | 320 GB | 29.99 / 41.49 | Yes | incl. | same | same | **Not available** (sold out) [DOCS hetzner, 3P thegoated] |
| Hetzner dedicated **AX41** | 6C/12T Ryzen 5 3600 (Zen 2) | 64 GB DDR4 | 2×512 GB NVMe | **59.00**, €0 setup | Yes (€0.0945/h) | 1 incl. | none (DIY) | Robot API; no cloud-init (installimage) | Bare metal, no snapshots [DOCS hetzner] |
| Hetzner dedicated AX42 | 8C/16T Ryzen 7 PRO 8700GE (Zen 4) | 64 GB DDR5 ECC | 2×512 GB NVMe | 99.00 + €49 setup | Yes | 1 incl. | none | same | No minimum term [DOCS hetzner] |
| OVHcloud **VPS-4 (2027)** | 8 vCores (Shr.) | 24 GB | 200 GB NVMe | **23.49** (no commit) · 19.96 (12M) | No | 1 incl. | Daily backup (Standard, catalog €1.00); Premium 7-day €4.90; snapshot €1.40 | OVH API; TF provider (VPS support partial) [UNVERIFIED] | Max 24 GB; CPU varies [DOCS OVH, 3P VPSB] |
| OVHcloud Eco RISE-GAME-1 (in stock) | 6C/12T Ryzen 5 5600X | 32 GB ECC | 2×512 GB NVMe | 64.99 (+ setup) | No | 1 incl. | none | OVH API | Bare metal [DOCS OVH catalog/availability] |
| OVHcloud Eco RISE-LE-1 | 8C/16T Ryzen 7 PRO 3700 | 32 GB ECC | 2×960 GB NVMe | 34.99 (+ setup) | No | 1 incl. | none | OVH API | **Out of stock** 2026-11-30 [DOCS OVH availability] |
| Contabo Cloud VPS 12 | 12 Shr. | 48 GB | 200 GB NVMe | ~20–25 (24-month effective rate) | No | incl. | 3 snapshots; Auto Backup paid | API, CLI, cloud-init | Steal reports [DOCS contabo, 3P] |
| Contabo Cloud VDS M | 8 "virtual cores" EPYC 7282 (Zen 2) | 32 GB | 240 GB NVMe | 54.40 (24-month effective rate) | No | incl. | paid | same | Old CPU [DOCS contabo] |
| Hostinger KVM 8 | 8 Shr. EPYC | 32 GB | 400 GB NVMe | $25.99 (24 months prepaid) → renews $49.99; $73.99 list | No | incl. | weekly backups free | API; limited TF | Promo trap [DOCS hostinger] |
| IONOS VPS XL+ (16 GB max shown) | 8 vCores | 16 GB | 480 GB NVMe | 41.00 + €10 setup | No | 1 incl. (+€5 each extra) | Cloud Backup add-on | IONOS API | No 32 GB VPS [DOCS ionos.fr] |
| Scaleway BASIC3-X8C-32G | 8 Shr. EPYC Turin | 32 GB | block extra | ~172.86 | Yes | extra | extra | Good API / TF | [DOCS scaleway] |
| Scaleway BASIC2-A8C-32G (ARM) | 8 Shr. Ampere | 32 GB | block extra | ~100.59 | Yes | extra | extra | same | [DOCS scaleway] |
| Scaleway POP2-8C-32G | 8 Ded. | 32 GB | block extra | ~211.70 | Yes | extra | extra | same | [DOCS scaleway] |
| DigitalOcean Basic 8 vCPU (16 GB max) | 8 Shr. | 16 GB | 320 GB | $96 | Per-second | incl. | Backups 20–30 %; snapshots $0.06/GB | Excellent | [DOCS DO] |
| DigitalOcean General Purpose | 8 Ded. | 32 GB | 100 GB | $252 | Per-second | incl. | same | Excellent | [DOCS DO] |
| Vultr vc2-8c-32gb / vhf-8c-32gb / vhp-8c-16gb | 8 Shr. | 32 / 32 / 16 GB | 640 / 512 / 350 GB | $160 / $192 / $96 | Yes | incl. | Backups extra | Excellent | [DOCS Vultr API] |
| Akamai/Linode 32GB / Dedicated 16GB | 8 Shr. / 8 Ded. | 32 / 16 GB | 640 / 320 GB | $192 / $144 | Yes | incl. | Backups $40 / $20 | Excellent | [DOCS Linode API] |
| UpCloud 8xCPU-32GB | 8 | 32 GB | 640 GB (older) | ~€192 [UNVERIFIED] | Yes | incl. | extra | Good | Plan line changed Apr 2026 [3P] |
| AWS Lightsail 8 vCPU / 32 GB | 8 (burstable) | 32 GB | 640 GB | $164 | Yes | incl. | snapshots extra | AWS API / TF | [DOCS AWS] |
| AWS EC2 m7a.2xlarge | 8 | 32 GiB | EBS extra | ~$339+ ($0.464/h US list) | Yes | $3.60/mo [UNVERIFIED] | EBS snapshots | Best-in-class | [3P vantage] |
| GCP e2-standard-8 (Paris) | 8 Shr. | 32 GB | PD extra | ~$227 | Yes | extra | extra | Best-in-class | [3P gcloud-compute] |
| Oracle Always Free A1 | reportedly 2 OCPU (was 4) | reportedly 12 GB (was 24) | 200 GB block | €0 | n/a | incl. | — | OCI API / TF | Halved and reclaimable [3P InfoQ, DOCS Oracle] |
| Infomaniak VPS Cloud | 4–32 vCPU | 12–128 GB | 250 GB–3 TB NVMe | from CHF 38.41 (entry); 8/32 not retrieved [UNVERIFIED] | Monthly | incl. | paid | OpenStack-based API [UNVERIFIED] | Swiss; configurator not scraped [DOCS infomaniak] |

---

## 3. Provider by provider

### 3.1 netcup (DE/AT): **recommended**

**Prices** [DOCS https://www.netcup.com/en/server/root-server, https://www.netcup.com/en/server/vps]

The product JSON embedded in the pages gives net prices without the IPv4 option. The product page confirms that €55.09 plus €0.50 for IPv4, plus 19 % VAT, equals the displayed €66.16.

| Plan | Ded./Shr. | RAM | Disk | 1-month | 12-month | 24-month |
|---|---|---|---|---|---|---|
| RS 2000 G12.5 | 8 ded. | 16 GB | 256 GB | 44.73 (NUE) | 33.70 (EU) | 28.57 (EU) |
| **RS 4000 G12.5** | **12 ded.** | **32 GB** | **512 GB** | **85.99 (NUE)** | **64.90 (EU)** / 74.70 (NUE) | 55.09 (EU) |
| RS 8000 G12.5 | 16 ded. | 64 GB | 1 TB | 164.44 (NUE) | 124.22 (EU) | 105.51 (EU) |
| VPS 2000 G12.5 | 8 shr. | 16 GB | 256 GB | 29.41 (NUE) | 22.12 (EU) | 18.73 (EU) |
| **VPS 4000 G12.5** | 12 shr. | 32 GB | 512 GB | **43.33 (EU)** / 49.91 (NUE) | 37.61 (EU) | 31.90 (EU) |

**Locations.** "No preference Europe" means AT, DE or NL. Picking a specific location (Vienna, Nuremberg, Amsterdam) costs about €5 to €10 more per month. netcup also has Manassas (US) and Singapore. VAT is charged at the customer's country rate [DOCS product page].

**Plan details** [DOCS https://www.netcup.com/en/server/root-server/rs-4000-g12.5-iv-24m-eu, https://www.netcup.com/en/server/vps/vps-4000-g12.5-iv-24m-eu]
- **RS 4000 hardware:** AMD EPYC 9645 or 9655, 2.5 Gbit/s NIC, NVMe on a hardware RAID controller, and Local Block Storage expandable to 8 TB.
- **RS 4000 traffic:** flat rate. Above 3 TB per 24 h, the port is throttled to 300 Mbit/s. That is irrelevant for us.
- **VPS 4000 traffic:** throttled to 200 Mbit/s if the 24 h average exceeds 2 TB.
- **Common features:** €0 setup fee, a 30-day money-back guarantee on first orders, KVM, a remote console, custom ISOs and image import, and copy-on-write snapshots.
- **Provisioning:** the page warns of "possible delays due to high order volume" and says some locations are unavailable.

**Resize.** You can upgrade within the same generation, for example RS 2000 G12.5 to RS 4000 G12.5, from the CCP. You cannot downgrade, and you cannot cross generations (G11 to G12) or switch between VPS and RS [DOCS FAQ on the root-server page].

**Performance**
- VPSBenchmarks trial of RS 1000 G12 (EPYC 9645, July 2026): steal 0.00–0.01 % across a 24 h endurance run, steady throughput, overall price-weighted score 51 (86 in their price-weighted index) [3P https://www.vpsbenchmarks.com/trials/netcup_performance_trial_23Jul2026, https://www.vpsbenchmarks.com/trials/netcup_performance_trial_23Jul2026/endurance_runs/last].
- That trial ran in Virginia. EU nodes are [UNVERIFIED] but use the same hardware generation.
- No independent steal data exists for the shared VPS 4000 G12.5 [UNVERIFIED].

**Reliability (2026)**
- Status aggregators list a long-running "Netzwerkstörung Nürnberg" (minor, Mar–Apr 2026), an SCP control-panel disruption (Mar–Apr 2026) and delayed VPS/RS provisioning from April 2026 [3P https://pingoru.io/providers/netcup/incidents/136829].
- No major data-loss event was found.
- Support is known as slow and German-centric [UNVERIFIED, community lore].

**Signup and KYC**
- After the first order, netcup asks for **identity verification (Stripe ID document capture) or prepayment**. The link is valid for 14 days [DOCS https://www.netcup.com/en/helpcenter/documentation/general/identity-verification, https://helpcenter.netcup.com/en/wiki/general/prepayment].
- One netcup page says Stripe ID verification is "currently not available", so prepayment may be the only path [DOCS, conflicting].
- One forum report says small orders were restricted after repeated use of the 14-day cancellation right [3P lowendtalk, UNVERIFIED].

**Automation**
- The new **REST API** has been a public beta since 1 Oct 2025. The SOAP webservice was scheduled for shutdown on 1 May 2026 [DOCS https://www.netcup.com/en/helpcenter/documentation/server/rest-api, https://www.netcup.com/en/helpcenter/documentation/server/scp-webservice].
- The only Terraform provider, `rincedd/terraform-provider-netcup-scp`, wraps the old SOAP API and is stale [3P https://github.com/rincedd/terraform-provider-netcup-scp].
- Cloud-init support is [UNVERIFIED].
- **Plan to provision with an idempotent SSH bootstrap** (shell or Ansible) after a Debian 13 / Ubuntu 24.04 install, not with Terraform.

**Terms of service.** We found no clause against long-running automation, Docker or AI agents [UNVERIFIED; AGB not read in full].

**Growth.**
- RS 8000, 12000 and 16000 go up to 24 cores and 128 GB.
- netcup offers no GPU, so a GPU would come from elsewhere.

### 3.2 Hetzner (DE/FI): **runner-up; the best cloud, but constrained in 2026**

**2026 pricing turmoil**
- **First increase, 1 Apr 2026:** applied to existing and new products [DOCS https://www.hetzner.com/pressroom/statement-price-adjustment; 3P https://www.tomshardware.com/tech-industry/hetzner-to-raise-prices-by-up-to-37-percent-from-april-1].
- **Second repricing, 15 Jun 2026:** applies to new orders and rescales only. Averages: about +99 % in DE and +158 % in the US. Example: CPX41 in the US went from €38.99 to €120.49. IPv4 prices are unchanged [3P https://heise.de/-11333037].
- **Existing servers keep their price.** Do not rescale an old Hetzner VM, because a rescale re-prices it.

**Availability**
- The status-page incident "Limited availability of cloud instances" opened on 26 Jun 2026. New cloud-server creation is restricted for new customers and some random existing customers. Restricted accounts cannot create, rescale or transfer servers [3P https://cloudfleet.ai/learning/cloud-providers/why-cant-i-create-a-hetzner-server/ (14 Nov 2026), https://betterstack.com/community/guides/web-servers/hetzner-cloud-review/].
- Our fetch of status.hetzner.com on 2026-11-30 did not show this incident among the ongoing ones. It may have been closed or may not render [UNVERIFIED].
- **Live stock on 2026-11-29 23:40 UTC:** CPX42, CPX52, CPX62, CCX23 and CCX33 were available in FSN1, NBG1 and HEL1. CAX31 and CAX41 were sold out everywhere [3P https://hetzner.thegoated.dev/].
- On the official pages, the Cost-Optimized CX and CAX lines show "not available" [DOCS https://www.hetzner.com/cloud/cost-optimized].

**Prices** [DOCS https://www.hetzner.com/cloud/regular-performance, https://www.hetzner.com/cloud/general-purpose]

All prices are excluding VAT and include IPv4.

| Plan | vCPU | RAM | Disk | FSN/NBG | HEL | Hourly | Traffic |
|---|---|---|---|---|---|---|---|
| CPX42 | 8 shr. | 16 GB | 320 GB | 69.99 | 59.49 | 0.0953 | 20 TB |
| CPX52 | 12 shr. | 24 GB | 480 GB | 100.99 | 85.49 | 0.1370 | 20 TB |
| **CPX62** | 16 shr. | 32 GB | 640 GB | 130.49 | **110.99** | 0.1779 | 20 TB |
| CCX23 | 4 ded. | 16 GB | 160 GB | 86.49 (NBG) | 73.49 | 0.1178 | 20 TB |
| **CCX33** | 8 ded. | 32 GB | 240 GB | 138.99 (NBG) | **117.99** | 0.1891 | 30 TB |
| CCX43 | 16 ded. | 64 GB | 360 GB | 276.49 (NBG) | 234.99 | 0.3766 | 40 TB |

Overage traffic costs €1/TB in EU and US locations.

**Backups and snapshots**
- Backups cost 20 % of the server price and keep 7 rolling copies [DOCS https://docs.hetzner.com/cloud/servers/backups-snapshots/overview/ (7 slots); 3P for the 20 %].
- Snapshots are billed per GB per month. The pre-2026 rate was about €0.011/GB; the current rate is [UNVERIFIED].

**Performance**
- A CPX42 run (Jan 2026, NBG) landed on an AMD EPYC Genoa at 2.4 GHz. Geekbench 6: 1927 single-core, 8977 multi-core. fio 4k: 316 MB/s (79k IOPS). fio 1m: 5.87 GB/s. iperf to London: 3.7 Gbit/s [3P https://www.vpsbenchmarks.com/yabs/hetzner-8c-15gb-20260117-49cd60].
- The CPX line is shared, so expect some variance. The CCX line is dedicated.

**Reliability (2026)**
- Status aggregators show repeated "cloud leaf" switch faults in NBG1, FSN1 and HEL1. Some lasted 10 to 16 hours for the affected racks (NBG1 leaf97 in July 2026, FSN1 leaf17 in late July) [3P https://isdown.app/status/hetzner/incidents/630664-cloud-leaf-fault-nbg1-cloud1-leaf97, https://isdown.app/status/hetzner/incidents/629325-cloud-leaf-fault-fsn1-cloud2-leaf17].
- A Cloud API/Console outage lasted about 3.6 hours [3P https://isdown.app/status/hetzner/incidents/686232-fault-report-on-cloud-api-and-hetzner-console].
- A Nuremberg Object Storage incident in Aug 2026 lasted about 145 hours.
- On 2026-11-30 the status page showed an ongoing UPS fault in NBG1-DC2 [DOCS https://status.hetzner.com/].

**Signup and KYC** [DOCS https://docs.hetzner.com/general/security-and-identify/fraud-prevention-faq/, last changed 2026-08-06]
- New accounts are verified with a government ID or a credit-card prepayment.
- Hetzner advises against using a VPN or a free email address at signup.
- First orders are checked for plausibility, so large first orders can be rejected.
- Rejections are often unexplained [3P Trustpilot/Reddit].
- Default cloud resource limits apply. A limit increase can only be requested after one month and a paid first invoice [DOCS https://docs.hetzner.com/cloud/servers/faq].

**Terms of service.** Prohibited uses are crypto mining, scanning foreign networks and spoofed source IPs. There is nothing about AI agents, automation or CPU usage [DOCS https://www.hetzner.com/legal/cloud-server/].

**Features.** The best in this list: hcloud API and CLI, an official Terraform provider, cloud-init, private networks, a stateless firewall, Primary IPs, volumes, rescale up and down (the disk only grows), and hourly billing with a monthly cap.

**Dedicated servers**
- **AX41:** Ryzen 5 3600, 64 GB DDR4, 2×512 GB NVMe, €59/mo, €0 setup, also billed hourly, in FSN1 and HEL1 [DOCS https://www.hetzner.com/dedicated-rootserver/ax41/].
- **AX42:** Ryzen 7 PRO 8700GE, 64 GB DDR5 ECC, €99/mo plus €49 setup, no minimum term [DOCS https://www.hetzner.com/dedicated-rootserver/ax42/].
- The Server Auction now starts at €83.70, so it is no longer cheaper than AX41 [DOCS https://www.hetzner.com/sb/].
- Hetzner standardised its dedicated configurations on 15 Jun 2026 [3P heise].
- Dedicated servers are a valid alternative if you accept no snapshots (back up with restic) and no cloud-init.

**Growth.** CCX43/53/63, AX102/162, and GPU servers (GEX line [UNVERIFIED current pricing]).

### 3.3 OVHcloud (FR): **budget VPS and bare metal; French billing and support**

**VPS 2027 range** [DOCS https://www.ovhcloud.com/en-ie/vps/; public catalog https://eu.api.ovh.com/v1/order/catalog/public/vps?ovhSubsidiary=FR]

| Plan | vCores | RAM | NVMe | No commitment | 6M | 12M |
|---|---|---|---|---|---|---|
| VPS-1 | 2 | 4 GB | 40 GB | 4.49 | 4.26 | 3.81 |
| VPS-2 | 4 | 8 GB | 75 GB | 8.49 | 8.06 | 7.21 |
| VPS-3 | 6 | 12 GB | 100 GB | 12.24 | 11.62 | 10.40 |
| **VPS-4** | 8 | 24 GB | 200 GB | **23.49** | 22.31 | 19.96 |

- **VPS-4 bandwidth:** 3 Gbps, unlimited traffic in Europe. The 3 TB quota applies only in APAC.
- **VPS-4 IP addresses:** 1 IPv4 plus an IPv6 /128.
- **VPS-4 SLA:** 99.9 %.
- **VPS-4 add-ons:** Snapshot €1.40/mo, "Automated Backup Standard" €1.00/mo (marketing says daily backup is included), Premium 7-day backup €4.90/mo, extra 200 GB disk €8.60/mo.
- **Locations:** GRA, SBG, RBX (France), DE, UK, WAW, MIL, BHS, SGP, SYD, YNM.
- **Images:** Debian 13, Ubuntu 24.04 and 26.04.
- **Older range:** the 2026 range (VPS-4 to VPS-6, up to 24 vCores / 96 GB) is still in the catalog at €36.99 to €72.99 but is no longer tagged for the order funnel. It appears to be for existing customers only [DOCS catalog, inferred].
- **Repricing:** OVH repriced the VPS 2026 range at renewal from 1 Apr 2026 (VPS-4 went from $26 to $43.50) [3P https://capitalandcompute.net/md/ovhcloud-price-increase-2026.md]. Dedicated servers rose from Sep 2026, up to +87 % on some ranges [3P https://techradar.com/pro/ovh-cloud-tells-users-to-expect-87-percent-price-rise-with-gaming-servers-hit-particularly-hard].

**Performance**
- VPSBenchmarks VPS-4 trial, Sep 2026, London: EPYC Milan, about 0.01 % steal over 24 h, disk above 3,000 MiB/s, overall grade B [3P https://www.vpsbenchmarks.com/trials/ovhcloud_performance_trial_07Sep2026].
- The **US VPS-4 2027** trial (Sep 2026) ran on an *Intel Haswell*, with web D, CPU C and stability D [3P https://www.vpsbenchmarks.com/trials/ovhcloud_us_performance_trial_18Sep2026].
- OVH staff say more than 16 CPU models are in the pool and that the oldest model is exposed for live-migration compatibility [3P OVH community thread, via search].
- **CPU generation is a lottery.** It is fine for I/O-bound agents but not ideal for builds.

**Bare metal (Eco, Kimsufi, So you Start, Rise)** [DOCS catalog https://eu.api.ovh.com/v1/order/catalog/public/eco?ovhSubsidiary=FR; live stock https://eu.api.ovh.com/v1/dedicated/server/datacenter/availabilities]
- **RISE-LE-1:** Ryzen 7 PRO 3700 8C/16T, 32 GB ECC, 2×960 GB NVMe, €34.99/mo. It would be the value king, but it is **out of stock everywhere**.
- **RISE-S:** Ryzen 7 9700X, 64 GB DDR5, €64.99. Also out of stock.
- **In stock (within 1 h) in FRA, GRA, SBG, WAW and LON:** RISE-GAME-1 (Ryzen 5 5600X, 32 GB, 2×512 NVMe) at €64.99, and RISE-1 (Xeon E-2386G, 64 GB) at €56.99.
- On no-commitment orders the catalog shows a setup fee equal to one month.

**Reliability (2026)**
- Aggregators list a GRA IPv6 packet-loss event (9 Jul 2026, about 94 h), a multi-GRA compute outage (9 Oct 2026), an SBG S3 outage (6 Mar 2026, electrical), and a GRA VPS incident from cooling problems [3P https://isdown.app/status/ovhcloud/outage-history, https://isdown.app/status/ovhcloud/incidents/619929-gra-network-public-network-incident-notification].

**Signup.** New orders can sit on "administrative hold" for automated fraud checks for 40 hours or more. Orders are cancelled when the account name or address doesn't match the card holder [3P https://community.ovhcloud.com/t/i-am-writing-regarding-order-22164308-vps-1-2027-which-has-been-placed-on-administrative-hold-after-my-payment-was-successfully-authorized/53568, https://lowendtalk.com/discussion/comment/4815388/].

**Automation.** The OVH API is comprehensive. The Terraform provider is strong for Public Cloud, but VPS coverage is [UNVERIFIED]. OVH Public Cloud (OpenStack, hourly billing) is the cloud-grade option, but its prices were not retrieved [UNVERIFIED].

### 3.4 Contabo (DE): **avoid for builds**

**Prices** [DOCS https://contabo.com/en/vps/, https://contabo.com/en/vds/]

These are the "effective monthly rate for a 24-month subscription". The page shows a Black Friday price of −20 % next to the regular price.

| Plan | vCPU | RAM | NVMe | Regular | Black Friday |
|---|---|---|---|---|---|
| Cloud VPS 8 | 8 | 24 GB | 150 GB | €14.00 | €11.20 |
| Cloud VPS 12 | 12 | 48 GB | 200 GB | €25.00 | €20.00 |
| Cloud VDS M | 8 "virtual cores", AMD EPYC 7282 (2019) | 32 GB | 240 GB | €68.00 | €54.40 |

- Only Cloud VPS 4 carries a setup fee, and only on monthly terms. Contabo blames RAM prices.
- Contabo's own menu advertises "OpenClaw" and "Hermes AI" templates, so AI-agent workloads are explicitly welcome.

**Performance.** Reports of steal regularly at 20 to 40 % at peak (quoted by a competitor, so treat with caution), and NVMe IOPS around a quarter of a comparable SATA SSD on contended nodes. Experte scores Contabo's performance 2.3/10. HostAdvice found consistent CPU [3P https://ramnode.com/ramnode-contabo, https://learnwithhasan.com/self-hosting-hub/vps-providers/contabo-vps/, https://www.experte.com/server/contabo, https://hostadvice.com/hosting-company/contabo-reviews/].

**Reliability.** Contabo's Nuremberg datacentre went down in Sep 2024 after a cooling failure [3P https://contabo.com/blog/nuremberg-incident-root-cause-analysis/].

**Verdict.** The RAM is cheap, but build-time variance and disk contention hit exactly our peak workload.

### 3.5 Hostinger: **promo pricing trap**

- **KVM 8:** 8 vCPU EPYC, 32 GB, 400 GB NVMe, 32 TB traffic, free weekly backups.
- **Price:** $25.99/mo only with **24 months prepaid** ($623.76), renewing at $49.99/mo. The list price is $73.99 [DOCS https://www.hostinger.com/vps-hosting].
- **Verdict:** fine hardware on paper, but a poor fit for recommending to strangers because of the renewal shock and prepay.

### 3.6 IONOS

- **VPS XL+:** 8 vCores, 16 GB, 480 GB NVMe, €41 excl. VAT (€49.20 incl.) plus €10 setup, unlimited traffic up to 1 Gbit/s [DOCS https://www.ionos.fr/serveurs/vps].
- Each extra IPv4 costs €5/mo.
- No 32 GB VPS is shown, so it is out.

### 3.7 Scaleway (FR)

All prices are excluding VAT with a monthly cap, plus block storage and a flexible IPv4 [DOCS https://www.scaleway.com/en/pricing/virtual-instances/].

| Plan | vCPU | RAM | Price/mo |
|---|---|---|---|
| BASIC2-A8C-32G (ARM per Scaleway docs) | 8 | 32 GB | €100.59 |
| BASIC3-X8C-32G (EPYC Turin) | 8 | 32 GB | €172.86 |
| STANDARD3-X8C-32G | 8 | 32 GB | €232.87 |
| PRO2-S | 8 | 32 GB | €163.06 |
| POP2-8C-32G (dedicated) | 8 | 32 GB | €211.70 |

- The ARM identification comes from Scaleway's datasheet; VPSBenchmarks says AMD for a smaller BASIC2 [3P https://www.vpsbenchmarks.com/hosters/scaleway/plans/basic2-a2c-4g].
- **Verdict:** a good French cloud with a good API, but 1.5 to 3 times netcup's price before storage. Its Dedibox / Elastic Metal servers were not priced [UNVERIFIED].

### 3.8 DigitalOcean, Vultr, Akamai/Linode, UpCloud: **easy signup, expensive**

**DigitalOcean** [DOCS https://www.digitalocean.com/pricing/droplets]
- Basic 8 vCPU / 16 GB / 320 GB: $96. General Purpose (dedicated) 8 vCPU / 32 GB / 100 GB: $252.
- Per-second billing since 1 Jan 2026.
- Backups cost 20 % (weekly) or 30 % (daily). Snapshots cost $0.06/GB.
- IPv4 for v5 Droplets is billed as a separate line item, currently $0.

**Vultr** [DOCS https://api.vultr.com/v2/plans]
- vc2-8c-32gb: $160 (Intel, 640 GB, 6 TB). vhf-8c-32gb: $192. vhp-8c-16gb-amd: $96. vx1-g-8c-32g-480s: $223.38.

**Akamai/Linode** [DOCS https://api.linode.com/v4/linode/types]
- Linode 32GB (8 shared vCPU, 640 GB, 16 TB): $192, backups $40. Dedicated 16GB (8 vCPU): $144.

**UpCloud**
- UpCloud retired its Developer, General Purpose, High-CPU and High-Memory plans for new deployments on 17 Apr 2026 and introduced Starter and Premium plans [3P https://upcloud.com/blog/introducing-starter-and-premium-plans/].
- The 8xCPU-32GB plan was about €192 [3P sparecores, UNVERIFIED current].

**Common to all four.** Card or PayPal signup with little KYC [UNVERIFIED; occasional ID requests], excellent APIs, Terraform and cloud-init. These are the right answer for an OSS user who just wants something that works and accepts paying 2 to 3 times as much.

### 3.9 AWS, Google Cloud: **overkill on price**

- **AWS Lightsail:** 8 vCPU / 32 GB / 640 GB / 7 TB costs $164/mo. It is a burstable class [DOCS https://aws.amazon.com/lightsail/pricing/].
- **AWS EC2 m7a.2xlarge:** $0.464/h, about $339/mo before EBS, egress and IPv4 [3P https://instances.vantage.sh/aws/ec2/m7a.2xlarge].
- **GCP e2-standard-8 in Paris:** about $227/mo on demand, or about $143/mo with a 1-year commitment [3P https://gcloud-compute.com/e2-standard-8.html].
- **Verdict:** only worth it with startup credits.

### 3.10 Oracle Cloud Always Free: **do not build on it**

- **Official rules:** idle instances are reclaimed when P95 CPU stays under 20 % for 7 days. "Out of host capacity" errors are common [DOCS https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm].
- **Limits cut in 2026:** InfoQ (Jul 2026) reports that A1 free limits were halved without announcement, to 1,500 OCPU-hours and 9,000 GB-hours, roughly 2 OCPU / 12 GB. Community posts report instances disabled without a grace period [3P https://infoq.com/news/2026/07/oracle-cloud-free-tier-limits/, https://community.oracle.com/customerconnect/categories/oci-arm-compute].
- **Fit:** our agents idle most of the time, which is exactly the reclaim trigger.
- **Recommendation:** never recommend it to OSS users as the primary box.

### 3.11 Infomaniak (CH)

- VPS Cloud runs AMD EPYC with NVMe, from 4 vCPU / 12 GB up to 32 vCPU / 128 GB, starting at CHF 38.41/mo. Resources can be modified at any time. Support runs 7 days a week [DOCS https://www.infomaniak.com/en/hosting/vps-cloud, https://www.infomaniak.com/en/hosting/vps-cloud/prices].
- The 8/32 price sits in a JavaScript configurator we did not scrape [UNVERIFIED].
- It is a good ethical/sovereign option, but probably priced above netcup and OVH.

---

## 4. Cross-cutting findings

### 4.1 Shared vs dedicated for this workload

- The Claude Code sessions are I/O-bound, so shared vCPUs are fine for them.
- Builds (`tsc`, `cargo`, `pnpm install` with postinstall compiles) are where steal hurts, because the ultracode mission's wall-clock time is gated by build and test.
- Dedicated cores matter when two missions build at the same time.
- netcup RS gives 12 dedicated Zen 5 cores for the price of Hetzner's 16 *shared* CPX62. That is the main reason it wins.

### 4.2 ARM64 trade-off (explicit)

| Option | Price for ~8+ cores / 32 GB | Status |
|---|---|---|
| Hetzner CAX41 (16 Ampere, 32 GB) | €41.49 | **Sold out** in all locations |
| netcup VPS 4000 ARM G12.5 | €43.33 (1M NUE €49.91) | Same price as x86 VPS 4000, so no advantage |
| Scaleway BASIC2-A8C-32G | €100.59 | About 1.5× netcup RS (dedicated x86) |
| Oracle A1 free | €0 | Halved, reclaimable, no capacity |

Our stack (Node, Postgres, Claude Code) runs on arm64. The owner's work projects may not build on arm64, though, and Docker images for missions would need multi-arch. **x86_64 wins on both value and safety today.** Revisit if Hetzner restocks the CAX line.

### 4.3 Terms of service

- None of the terms we checked forbid long-running automation, Docker, or high outbound API traffic.
- Hetzner forbids crypto mining, network scanning and spoofing [DOCS].
- Contabo and Hostinger market AI-agent templates (OpenClaw, Hermes) directly [DOCS contabo].
- **Real risk:** abuse heuristics on outbound scanning. Missions doing `nmap` or mass HTTP crawling could trigger an abuse ticket at Hetzner, OVH or netcup. Keep mission egress to an allowlist (the llmproxy plus package registries).
- Full AUPs for netcup, OVH, DO and Vultr were not read in full [UNVERIFIED].

### 4.4 Bandwidth

- Our egress is tiny: API calls, git and package downloads, probably under 200 GB/mo.
- Every EU provider here includes at least 1 TB, and most include 20 TB or are unmetered. Bandwidth is not a differentiator.

### 4.5 Backups

- For netcup and Hetzner dedicated, use **restic or borg to an off-site bucket**. Candidates: Hetzner Storage Box (1 TB €3.20/mo) [DOCS AX42 page], or any S3.
- Add `pg_dump` / WAL archiving for Postgres.
- Provider snapshots are a convenience. They are not a backup: same provider, same account.

---

## 5. Recommendation

### 5.1 For the owner (France, one box, 24/7)

**Order netcup RS 4000 G12.5, 12-month term, "No preference Europe" (or Nuremberg for €74.70), with IPv4+IPv6.**

- **Price:** €64.90 + €0.50 net = **€78.48/mo with 20 % VAT**.
- **Specs:** 12 dedicated EPYC Zen 5 cores, 32 GB ECC, 512 GB NVMe.
- **Before committing:** if you want to try it month-to-month first, the 1-month Nuremberg variant costs €85.99 net (about €103.79 with VAT). The 30-day money-back guarantee also covers first orders.
- **Install:** Debian 13, then our bootstrap script. Tailscale up, close the SSH port, rootless Docker, Postgres 18 + pgvector, restic to a Storage Box or S3.

**Pick Hetzner Cloud CCX33 in HEL1 (€117.99, about €141.59 with VAT) instead if:**
- you value hourly billing, the official Terraform provider, cloud-init and instant rescale more than about €60/mo;
- **and** your account can actually create cloud servers (the new-customer restriction).

CPX62 in HEL1 (€110.99) trades dedicated cores for 16 shared vCPUs and 640 GB.

**Budget fallback:** netcup VPS 4000 G12.5 at €43.33/mo month-to-month (32 GB, 12 shared vCores). If you insist on French datacentres and billing and can live with 24 GB, OVHcloud VPS-4 2027 at €23.49/mo.

### 5.2 For the OSS install docs (strangers signing up)

- **Recommend by spec, not by brand:** "x86_64 KVM VM, ≥8 vCPU, ≥32 GB RAM (16 GB minimum), ≥200 GB NVMe, Debian 13 or Ubuntu 24.04, public IPv4".
- **List three tiers:**
  1. **Value:** netcup RS 4000 or VPS 4000 G12.5 (expect ID or prepayment verification).
  2. **Scriptable:** Hetzner Cloud CPX62 / CCX33 (ID or prepay; new accounts may be capacity-blocked). We ship a Terraform example for it.
  3. **No-friction:** DigitalOcean or Vultr (card signup, 2 to 3 times the price).
- Mention OVHcloud VPS-4 for users who need a French or EU invoice and can live with 24 GB.
- Explicitly warn against Oracle Always Free and promo-priced Hostinger.

### 5.3 Signup and setup gotchas

1. **netcup verification.** After the first order you get a Stripe ID check or a prepayment request. The link expires after 14 days. Stripe ID may be "currently not available", so be ready to prepay. Don't place and cancel several orders: repeated use of the cancellation right reportedly restricts accounts [DOCS, 3P].
2. **netcup terms.**
   - The 12-month term auto-renews; check the notice period in the CCP [UNVERIFIED].
   - Upgrades are possible within G12.5 only, and you cannot downgrade. Start with RS 4000, not RS 8000.
   - Snapshots are included, but there is no off-site backup product, so set up restic on day one.
   - There is no maintained Terraform provider, so provision over SSH.
3. **netcup IPv4.** Keep the default "IPv4 + IPv6" option (+€0.50). "IPv6-only" and "Cloud vLAN only" save €0.50 but break GitHub and some registries [UNVERIFIED for GitHub IPv6 status in late 2026].
4. **Hetzner account.**
   - Use your real name and address, no VPN, and a non-free email address. Verify with ID or a card prepayment.
   - Default resource limits can only be raised after one month and a paid invoice.
   - Since 26 Jun 2026, new accounts may be blocked from creating cloud servers. Check `/v1/server_types` availability and retry later or in another `eu-central` location [DOCS, 3P].
   - Helsinki is about 15 % cheaper than Nuremberg or Falkenstein.
   - Backups are +20 % and must be enabled per server.
5. **Hetzner rescaling.** Never rescale an old, cheaper Hetzner VM: a rescale re-prices it at the 15-Jun-2026 rates [3P heise].
6. **OVH orders.** The account holder's name and address must match the card. New orders can sit on fraud hold for 40 hours or more [3P].
   - **VPS-4:** standard daily backup shows as €1.00/mo in the catalog (marketing says included). Premium 7-day backup costs €4.90/mo and a snapshot €1.40/mo. There is no hourly billing and no downgrade.
   - **Dedicated:** Eco servers on no commitment carry a setup fee of one month.
7. **Everywhere.** VAT is added at the French 20 % rate. All prices here exclude VAT unless marked otherwise.

---

## 6. Open questions / to verify before ordering

- netcup: cloud-init support for RS G12.5 images; the REST API's current GA status; the notice period for 12-month terms; whether the RS 4000 1-month price is available outside NUE.
- Hetzner: whether the new-customer restriction is still active on the day you sign up; current snapshot €/GB; CCX CPU generation (Milan vs Genoa).
- OVH: the actual CPU in EU VPS-4 2027 nodes; whether RISE-LE-1 restocks (it would be the best bare-metal value at €34.99).
- GitHub IPv6 status (it decides whether IPv6-only plans are viable).
- Infomaniak 8/32 price; Scaleway Elastic Metal prices; OVH Public Cloud b3-32 prices.

---

## Sources

**Official [DOCS]**
- Hetzner Cloud overview: https://www.hetzner.com/cloud
- Hetzner Regular Performance (CPX): https://www.hetzner.com/cloud/regular-performance
- Hetzner General Purpose (CCX): https://www.hetzner.com/cloud/general-purpose
- Hetzner Cost-Optimized (CX/CAX): https://www.hetzner.com/cloud/cost-optimized
- Hetzner price statement (23 Feb 2026): https://www.hetzner.com/pressroom/statement-price-adjustment
- Hetzner AX line: https://www.hetzner.com/dedicated-rootserver/matrix-ax/, https://www.hetzner.com/dedicated-rootserver/ax41/, https://www.hetzner.com/dedicated-rootserver/ax42/
- Hetzner Server Auction: https://www.hetzner.com/sb/
- Hetzner fraud-prevention FAQ: https://docs.hetzner.com/general/security-and-identify/fraud-prevention-faq/
- Hetzner Cloud servers FAQ: https://docs.hetzner.com/cloud/servers/faq
- Hetzner backups/snapshots: https://docs.hetzner.com/cloud/servers/backups-snapshots/overview/
- Hetzner cloud-server legal: https://www.hetzner.com/legal/cloud-server/
- Hetzner status: https://status.hetzner.com/
- netcup Root Server: https://www.netcup.com/en/server/root-server
- netcup RS 4000 G12.5: https://www.netcup.com/en/server/root-server/rs-4000-g12.5-iv-24m-eu
- netcup VPS: https://www.netcup.com/en/server/vps
- netcup VPS 4000 G12.5: https://www.netcup.com/en/server/vps/vps-4000-g12.5-iv-24m-eu
- netcup ARM: https://www.netcup.com/en/server/arm-server
- netcup identity verification: https://www.netcup.com/en/helpcenter/documentation/general/identity-verification
- netcup prepayment: https://helpcenter.netcup.com/en/wiki/general/prepayment
- netcup REST API: https://www.netcup.com/en/helpcenter/documentation/server/rest-api
- netcup SCP webservice (SOAP shutdown): https://www.netcup.com/en/helpcenter/documentation/server/scp-webservice
- OVHcloud VPS: https://www.ovhcloud.com/en-ie/vps/
- OVHcloud public VPS catalog: https://eu.api.ovh.com/v1/order/catalog/public/vps?ovhSubsidiary=FR
- OVHcloud public Eco catalog: https://eu.api.ovh.com/v1/order/catalog/public/eco?ovhSubsidiary=FR
- OVHcloud dedicated availability: https://eu.api.ovh.com/v1/dedicated/server/datacenter/availabilities
- OVHcloud VPS 2027 blog: https://blog.ovhcloud.com/vps-2027/
- OVHcloud 2026 pricing blog: https://us.ovhcloud.com/resources/blog/pricing-evolution-of-public-cloud-bare-metal-and-vps-at-ovhcloud/
- OVHcloud dedicated price change (H2 2026): https://us.ovhcloud.com/resources/blog/dedicated-servers-price-change-for-the-second-half-of-2026/
- Contabo VPS: https://contabo.com/en/vps/
- Contabo VDS: https://contabo.com/en/vds/
- Hostinger VPS: https://www.hostinger.com/vps-hosting
- IONOS VPS (FR): https://www.ionos.fr/serveurs/vps
- Scaleway instance pricing: https://www.scaleway.com/en/pricing/virtual-instances/
- Scaleway instance datasheet: https://www.scaleway.com/en/docs/instances/reference-content/instances-datasheet/
- DigitalOcean Droplet pricing: https://www.digitalocean.com/pricing/droplets
- Vultr plans API: https://api.vultr.com/v2/plans
- Linode types API: https://api.linode.com/v4/linode/types
- AWS Lightsail pricing: https://aws.amazon.com/lightsail/pricing/
- Oracle Always Free resources: https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm
- Infomaniak VPS Cloud: https://www.infomaniak.com/en/hosting/vps-cloud, https://www.infomaniak.com/en/hosting/vps-cloud/prices

**Third-party [3P]**
- heise, Hetzner second repricing (15 Jun 2026): https://heise.de/-11333037
- heise, Hetzner April increase: https://heise.de/-11185981
- Tom's Hardware, Hetzner +37 %: https://www.tomshardware.com/tech-industry/hetzner-to-raise-prices-by-up-to-37-percent-from-april-1
- The Register, Hetzner hike: https://theregister.com/on-prem/2026/02/24/hetzner-50-price-hike-no-fooling-from-april-1st/4547119
- Cloudfleet, why you can't create a Hetzner server (14 Nov 2026): https://cloudfleet.ai/learning/cloud-providers/why-cant-i-create-a-hetzner-server/
- Better Stack, Hetzner Cloud review 2026: https://betterstack.com/community/guides/web-servers/hetzner-cloud-review/
- Hetzner live stock tracker: https://hetzner.thegoated.dev/
- Vincent Schmalbach, Hetzner cheap tier unavailable: https://www.vincentschmalbach.com/hetzner-cheap-cloud-unavailable-price-increases/
- VPSBenchmarks, Hetzner CPX42 YABS (Jan 2026): https://www.vpsbenchmarks.com/yabs/hetzner-8c-15gb-20260117-49cd60
- VPSBenchmarks, netcup RS 1000 G12 trial (Jul 2026): https://www.vpsbenchmarks.com/trials/netcup_performance_trial_23Jul2026
- VPSBenchmarks, OVH VPS-4 trial (Sep 2026): https://www.vpsbenchmarks.com/trials/ovhcloud_performance_trial_07Sep2026
- VPSBenchmarks, OVH US VPS-4 2027 trial (Sep 2026): https://www.vpsbenchmarks.com/trials/ovhcloud_us_performance_trial_18Sep2026
- VPSBenchmarks, Scaleway BASIC2: https://www.vpsbenchmarks.com/hosters/scaleway/plans/basic2-a2c-4g
- Spare Cores, Hetzner CPX42: https://sparecores.com/server/hcloud/cpx42
- IsDown, Hetzner incidents: https://isdown.app/status/hetzner/incidents/630664-cloud-leaf-fault-nbg1-cloud1-leaf97, https://isdown.app/status/hetzner/incidents/629325-cloud-leaf-fault-fsn1-cloud2-leaf17, https://isdown.app/status/hetzner/incidents/686232-fault-report-on-cloud-api-and-hetzner-console
- IsDown, OVHcloud outage history: https://isdown.app/status/ovhcloud/outage-history
- Pingoru, netcup incidents: https://pingoru.io/providers/netcup/incidents/136829
- Capital & Compute, OVHcloud 2026 increases: https://capitalandcompute.net/md/ovhcloud-price-increase-2026.md
- TechRadar, OVH +87 %: https://techradar.com/pro/ovh-cloud-tells-users-to-expect-87-percent-price-rise-with-gaming-servers-hit-particularly-hard
- OVH community, order on administrative hold: https://community.ovhcloud.com/t/i-am-writing-regarding-order-22164308-vps-1-2027-which-has-been-placed-on-administrative-hold-after-my-payment-was-successfully-authorized/53568
- LowEndTalk, OVH order delay: https://lowendtalk.com/discussion/comment/4815388/
- Contabo reviews and steal reports: https://ramnode.com/ramnode-contabo, https://learnwithhasan.com/self-hosting-hub/vps-providers/contabo-vps/, https://www.experte.com/server/contabo, https://hostadvice.com/hosting-company/contabo-reviews/
- Contabo Nuremberg RCA: https://contabo.com/blog/nuremberg-incident-root-cause-analysis/
- InfoQ, Oracle free-tier limits (Jul 2026): https://infoq.com/news/2026/07/oracle-cloud-free-tier-limits/
- Oracle community, A1 threads: https://community.oracle.com/customerconnect/categories/oci-arm-compute
- UpCloud Starter/Premium plans: https://upcloud.com/blog/introducing-starter-and-premium-plans/
- Spare Cores, UpCloud 8xCPU-32GB: https://sparecores.com/server/upcloud/8xCPU-32GB
- Vantage, EC2 m7a.2xlarge: https://instances.vantage.sh/aws/ec2/m7a.2xlarge
- gcloud-compute, e2-standard-8: https://gcloud-compute.com/e2-standard-8.html
- netcup Terraform provider (stale): https://github.com/rincedd/terraform-provider-netcup-scp
- Valebyte, netcup review 2026: https://valebyte.com/en/blog/netcup-review-2026-the-price-performance-king-and-its-fine-print/
