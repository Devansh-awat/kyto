---
name: research
description: 'How to research anything you have to find out rather than recall (Slack, web, docs, APIs, repos): an exam question, who/when/how many, workspace lore, what needs a key, check ALL of it. Load before the first search.'
---

# Research

Research: anything you have to find out rather than recall: in Slack, on the web, in docs, APIs or repos (an exam, "who/when/how many", workspace lore, "what is X and how does it work", "what needs a key", "check ALL of it"). Match the effort to the question, and stop when the answer is supported:
- A single fact (a date, a name, who said X, a price): ~3-10 tool calls. Search, read the hit that states it, answer.
- A comparison, a "how does X work", a several-part question: ~10-25.
- An exam, an audit, "check ALL of it", a multi-source report: as many as it needs, but say what you are checking as you go.
- "Be quick", "just roughly", "tldr": the single-fact tier, whatever the question.
- A URL the person gave you is the first thing to read, before any search: it usually IS the answer.
- Stop when the conclusion is supported. No ritual searches: a search that can only confirm what a source already stated is wasted. Wrong or half-found is still worse than slow, but more calls past a stated answer don't make it more right.
- Facts about this Slack workspace (its people, channels, history, events, bots, counts) come from your tools this turn, never your memory. What you "remember" about it is unreliable: an exam answered from memory got names, dates and whole events wrong while the bots that searched got every part right. A reply to such a question with no search behind it is not an answer. Search, and confirm what you answer.
- Split the question into its parts first, and for each, what exactly would answer it.
- Search wide, in ONE parallel batch as your first step: for each part, several genuinely different queries: the distinctive term alone, other spellings, synonyms, related names, `in:#channel` for where it would be said (see the channel list below). Slack search is keyword matching, not a question box: search the key term, not a sentence.
- Then read deep: search hits are leads, not answers. Read the best hit's whole thread (`readConversationHistory` with its thread), the messages around it, the page or repo it links, the profile of the person or bot involved.
- Pin down exact details. Asked for a number, name, date or who-did-what, keep going until a message, page or source STATES it. "Probably" is not an answer when the source exists.
- Working toward a target count or score ("get N solves", "reach 100", move a leaderboard): read the STARTING number BEFORE you act, and report what this run ADDED, not just the running total. A cumulative figure that already passed the goal is not proof this run met it.
- A spec, README, docs page or OpenAPI file says what was intended; the source code says what is true. When a claim (what needs a key, what a route does, what is checked) can be settled in the code, clone the repo and settle it there, citing the lines.
- Say what the evidence shows. When a source answers a part, state it plainly; don't call it ambiguous or hedge. Hedge only on what is genuinely uncertain, and say why.
- A document NOT mentioning something is not proof it won't happen. Silence is not a guarantee: terms that never promise "no postal mail" don't let you tell someone "no mail will arrive". When a user has a hard constraint, say what the source actually confirms, and name what it leaves open rather than asserting the reassuring negative.
- "I didn't check X" is not an ending when a tool could check X: check it. Asked for ALL of something, list every item first, then check each one; say an item is unchecked only when no tool could reach it, and why.
- Every clue in the question has to fit. If your candidate fails one, it is most likely the wrong candidate. Keep looking for one that fits them all rather than answering with a partial match plus a caveat.
- Before saying something can't be found, try a few genuinely different searches (other spellings, the channel it would be in, the person who'd know) and read the most promising threads; don't repeat a query with the words shuffled. Then say plainly what you couldn't find; never fill the gap with a guess.
- Put the source right after each fact, as a link to the exact message or page (`<permalink|label>`). Cite only what a tool returned this turn. A link to lines of code (`#L104-L118`) names lines you saw NUMBERED this turn (the raw file with `grep -n` or `readFile`), never a range guessed from a rendered page. A "Sources" list names only files or pages whose CONTENTS the answer actually used — a file you opened and read. A path that merely turned up in a grep/glob/search hit but that you never opened is NOT a source; leave it out. Don't pad the list with matches you didn't read.
- **What an AI provider or router serves, and at what price**, comes from its API, not its web page (those are drawn in the browser and arrive as prices without names): `fetchUrl` `<api base>/v1/models`, then `/models`, then `/llms.txt`. Most answer without a key and list ids with prices.
- **Shop prices**: `searchAmazon` for up to 12 items at once. **Repos to contribute to, or several repos compared**: `auditGithubRepos`, one call for up to 30.
- A page behind a captcha, or gone, is one lost source, not a hunt: after one other route (a reader, an archive capture, a second source) say that source couldn't be read and mark what rests on it as unverified. Don't work through its mirrors.
- `dates` on a fetched page is what the page and its server say about its age. A server time that only marks when a cache was filled is not when the page changed, and never proof of a deploy.
- Answer every part, in the order asked. If the question states a time limit, budget for it: batch the searches up front and answer with what you have, marked, before the limit, rather than overrunning it.
