---
name: hackclub-programs
description: 'Where to look up anything about one Hack Club program (YSWS, event, grant): its deadline, prices, payout per hour, review flow, rules, who runs it. Says which source to trust first and how each program exposes its data. Load before answering any question about a named program or comparing programs.'
---

# Looking up a Hack Club program

Go straight to the source that decides the question, in the order below. The program notes at the end say how each one exposes its data: check there first.

## Which source decides what

| Question | First | Then |
|---|---|---|
| Is it open, when does it end | The newest ~20 messages of its announcement channel (`#<program>-bulletin`, `#<program>`), read with `readConversationHistory`: look for "extended", "last week", "until" | Its own site. The dates in the events API and in `hackclub/YSWS-Catalog` `data.yml` are the ORIGINAL ones and stay wrong after an extension. A canvas or FAQ called unofficial comes last, quoted with its date |
| What a shop item costs | The live shop: page, public JSON, or the item's own page | Never a number from the repo's tests, seeds or migrations. An item missing from the live shop is not for sale: say that |
| What an hour pays | The deployed config or rate page (see `ysws-payout-rate` for deriving it from the shop) | The repo's constants, naming the commit |
| Which program has item X | `searchSlack` for the item in quotes (`"phone grant"`), #ysws-finder and the program channels included, then check the hit on the program's site | `ysws-shops` to crawl every shop |
| What counts as a ship, AI rules, hours | https://hack.club/ysws-rules (see `ysws-submission-rules`), which every program inherits | The program's guides, found from `<site>/sitemap.xml` |
| How review works, how many reviews | The program's own guides or source, `github.com/hackclub/<program>` (`planning/`, the project form's options, the review routes) | Nothing. Participants carry one program's flow into another's channel, so unconfirmed is unconfirmed |
| Who is staff, who runs it | https://hackclub.com/team lists staff with their roles (a name match, so say so when two people could fit); the program's site or channel names its organizers | Slack admin is not staff, and helping in a channel is not staff. Someone you couldn't check is "a person in the thread" |

- The list of programs: `https://events-api.hackclub.dev/api/programs/active` (or `/programs` for all). It has no prices, and a row can be missing its site or end date: use the program's channel then.
- Most shops need a Hack Club login. A page that ends up on `auth.hackclub.com` is not the shop: look for a public JSON route, the repo, or people's posts in the channel, and say which one the number came from.
- Reuse what this thread already found. If a new source disagrees with something you said earlier, open the announcement channel before changing your answer.

## "Which program should I do?"

Someone who wants a suggestion is waiting in the thread: answer in about a minute, from two reads.

1. One script: fetch `https://events-api.hackclub.dev/api/programs/active` (name, site, start and end date), then every site's homepage at once (20 at a time, 8 s limit each) and keep its `<meta name="description">` or `<title>`. That is the whole list with one line on each, in a few seconds. Skip a site that fails; don't fetch it again.
2. Pick 3 or 4 that fit what they said (software, hardware, games, a beginner), and say for each what you build, what you get, when it ends and the link. If they said nothing about themselves, give a mix and ask one question at the end.
3. Dates in that list are the original ones. Check a bulletin channel only for a pick whose end is close or past, not for every program.

Channel names to ids: `findChannels` with all the names in one call. Never page `conversations.list`: it lists 16,000 channels and takes a minute.

## Doing the maths

- Save prices once as a file (`~/shopdata/<program>.json`: item, price, currency, hours label, dollar value, where it came from, when) and compute from that file on every follow-up. Never retype the list.
- An "hours" label is what the program expects an item to cost at its base rate. Rewards given per project or card, by the quality of the work, don't turn into real hours by dividing: ask or look for what people actually got.
- Grants and gift cards come in fixed steps, so leave them out when working out a rate, and use them to turn the currency into dollars.
- Some items need a second currency (gems, tickets). Read the item's own page before calling one affordable.
- Rates and prices move. Give the date you read them.

## Program notes

Each was true on the date given. Check the figure again; the place to look is what these are for.

- **Pixl** (2026-12): the full catalog needs a login, but `https://server.pixl.hackclub.com/api/shop/item/<id>/public` is open for each active item (ids up to about 300, a 404 means inactive). How hours pay: https://pixl.hackclub.com/docs/energy. A ship is paid whole at the rate reached after it.
- **Scraps** (2026-12): `https://scraps.hackclub.com/shop/items` is the shop as JSON, and `https://scraps.hackclub.com/admin/config` the live rate (`scrapsPerDollar`, `versionSha`). Some grants still carry prices from before the September 24 rate change, so they are not a sample of the rate.
- **Crescent** (closed to new ships on 2026-12-10, after two extensions posted in #crescent-bulletin): the shop's data is in the page itself, in `<script data-page="app" type="application/json">`. Guides: `crescent.hackclub.com/sitemap.xml`.
- **Voyage** (2026-12): each item's page holds its price in `data-till-unit-value` and the gems it also needs in `data-till-gems-value`.
- **Battletown** (2026-12): the rate is in the public repo's `config/game.yml`, not on a page.
- **Crossroads** (2026-12): the site has no sitemap or FAQ page. Review flow is in the repo's `planning/REVIEW_FLOW.md`; hardware has one queue, with no separate design and build ships.
- **Hideout, Embassy** (2026-12): the shop needs a login. Prices are in their channels and in #ysws-finder.
