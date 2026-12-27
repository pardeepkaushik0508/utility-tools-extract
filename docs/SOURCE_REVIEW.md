# Source review

Reviewed 27 December 2026 with a handful of spaced requests per site. A page answering HTTP 200 is not permission to reuse it. This is a technical review, not legal advice.

| Source | Reachable | Policy found | Decision |
|---|---|---|---|
| `gssc` gssc.goa.gov.in | Yes | Copyright policy: free reproduction in any format without specific permission, if accurate and the source is prominently acknowledged | Adapter ready; **may be used** |
| `upsc` www.upsc.gov.in | Yes | RSS feed offered. No `robots.txt` (404 page). The first review found no terms page, but a later web search shows one at `/website-policies/`; its reuse terms have not been read, and a request for it was answered HTTP 403 | Adapter ready; **permission required** |
| `hssc` www.hssc.gov.in | Yes | `robots.txt` allows all. Copyright policy: reproduction is free "after taking proper permission by sending a mail to us", accurately and with the source acknowledged | Adapter ready; **permission required** |
| `mcc` mcc.nic.in | Yes | Copyright policy: reproduction only after proper permission | Adapter ready; **permission required** |
| `nsp` scholarships.gov.in | Yes | Copyright policy: no partial or full reproduction without due permission | Adapter ready; **permission required** |
| `sarkariresult-com-cm` | Yes | `robots.txt` allows all. No reuse licence. Its disclaimer denies any official link and any guarantee of accuracy | Adapter ready; **permission required** |
| `ssc` ssc.gov.in | Yes | No `robots.txt` | No adapter: the HTML is an empty application shell and no public API is documented |
| `nta` nta.ac.in | Yes | No `robots.txt`; no policy found on the home page | No adapter: large (764 KB) page, policy unclear |
| `sarkariresult-com` | From a home connection: yes. From a server: HTTP 403 in earlier tests | `robots.txt` names only Googlebot and disallows one error page; an RSS feed is advertised. No reuse licence found | Adapter ready; **permission required** |

Only `gssc` was used for live tests. All others stay off until permission is recorded here.

The adapters may also fetch notices as PDFs: UPSC from `/uploads/<year>/<month>/`, HSSC from `/file/`. Permission has to cover this.

No source yet: `government_schemes`. The myScheme portal allows reuse, but no listing was found that can be read without running its application.

## Enabling

| To enable | Set |
|---|---|
| Goa SSC | `ENABLE_OFFICIAL_SOURCES=true` |
| UPSC | `ENABLE_OFFICIAL_SOURCES=true` and `PERMISSION_CONFIRMED_SOURCES=upsc` |
| HSSC | `ENABLE_OFFICIAL_SOURCES=true` and `PERMISSION_CONFIRMED_SOURCES=hssc` (the same for `mcc`, `nsp`) |
| SarkariResult.com.cm | `ENABLE_SECONDARY_SOURCES=true` and `PERMISSION_CONFIRMED_SOURCES=sarkariresult-com-cm` |
| SarkariResult.com | `ENABLE_SECONDARY_SOURCES=true` and `PERMISSION_CONFIRMED_SOURCES=sarkariresult-com` |

Add an id to `PERMISSION_CONFIRMED_SOURCES` only when you hold written permission. Separate several with commas.

Before enabling UPSC, read its website policies page in a browser and, if reuse needs permission, write to them. Do not use the UPSC name or emblem in a way that suggests a connection. Set `HTTP_USER_AGENT` to something with a contact address so site owners can reach you.

## Observations that shaped the parsers

**Goa SSC**
- Its home page and three listing pages serve ten categories; pages are shared, so one request serves several.
- Advertisement titles only name a number. UtilityTools builds a readable title from the posts.
- Published posts must show the source prominently: that is the condition of its policy.

**UPSC**
- The feed repeats every item as an empty stub dated 1970. Stubs are skipped and counted in `skippedRows`.
- Feed times are labelled UTC but look like Indian office hours. Only the printed calendar day is used.
- The results table shows an upload date, not a declaration date. It is returned as `source.publishedAt`; `resultDate` stays `null`.
- One advertisement covers many posts, so records are identified by vacancy number and document.

**HSSC**
- The "Results" page also lists physical-test notices and corrigenda. Those are marked `NEEDS_REVIEW` and never fill the `result` link.
- Some notices cover several advertisements. The number is then `null` with a warning listing them all.

**SarkariResult.com.cm**
- Category pages mix types: 21 of 100 items on the results page had titles naming something else, mostly answer keys. They are flagged `CATEGORY_MISMATCH`.
- One article checked stated 1,275 posts while its own table added up to 1,170. Such totals are returned as a conflict, not a number.
- Treat it as a pointer to official notices, not as evidence.

**SarkariResult.com**
- Only the homepage and articles are requested. The homepage lists about 30 entries for each section; the section pages hold older ones and are not read.
- Several entries often lead to one article: 230 entries, 196 articles on the page saved on 26 December 2026.
- Entries that link to another site, or to nothing (`#`), are skipped and counted in `skippedRows`.
- Many "Download" buttons lead to the site's own copies (`doc.sarkariresults.org.in`, `/upload/`). These are left out, so an official link may be missing where the page offers a copy.
- It has refused server addresses with HTTP 403. The service then stops asking; the only remedy is to ask the site to allow the server.
