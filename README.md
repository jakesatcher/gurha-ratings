# GURHA Ratings

Player rating system for GURHA Recreational Hockey, at **https://gurha.recleagueratings.com**. Each league on Rec League Ratings gets its own subdomain of `recleagueratings.com` (see [Domains and leagues](#domains-and-leagues)); the old address, robertmagnusmissesthe.net, forwards here.

Approved raters search for players and score them using the official **GURHA Player Rating Form**. The app averages every rater's scores into an overall score (0–20) and a GURHA level (BEG → A).

## Features

### Roles (December 2026)

- **Admin** and **Rater**: unchanged. Rater access is requested on the sign-up page and approved by an admin; both use two-step verification.
- **Player** (replaces Viewer; existing viewers were converted): anyone can sign up for a player account. It works as soon as the person clicks the confirmation link emailed to them (single use, 48 hours), with no admin approval and no two-step verification. Players can see everything read-only, suggest ratings, appeal and request ratings.
- **Captain**: a player made captain of one team by a rater or admin with **Make captain** next to the player on the team page or team summary. That marks them **C** on the roster, and their own player account (matched by name, no email needed) gets captain access; if they don't have an account yet, they get it when their player account is approved. A team has one captain: a new one replaces the old, who loses captain access. **Make assistant captain** marks a player **A** (a team can have several) and gives their account the same captain access. Switching between C and A keeps access; clearing the mark ends it. Click *✓ Captain* / *✓ Assistant* to clear a mark. When the account's name doesn't match the roster, *Give captain access by email* (team page → *Captains*) still works. Captains can add players to their team and edit those players' names and numbers (never ratings), and use two-step verification. Removing a captain makes them a player again.

### Rating requests and suggestions

- **Request a new rating** (anyone, signed in or not): from a player's page, or for someone not listed yet (link under the search results). Optional next-game date/time and message. Handled under **Reviews → Rating requests** (resolve with a note); admins with alerts on are emailed.
- **Suggest a rating** (player accounts): pick a level and Low/Medium/High for a player with a reason; one pending suggestion per player at a time. Raters and admins approve or reject under **Reviews → Suggestions**. An approved suggestion becomes a rating credited to the player who suggested it (tagged *suggested*) and counts in the average.

### User guide

**Help** in the menu (`/help`, open to everyone, signed in or not) is a step-by-step guide in two parts. **For players**: accounts, finding and reading a rating, appeals, rating requests, suggestions, team scores and caps. **For captains**: becoming a captain, managing the roster, the roster builder, printing and CSV downloads, and what captains can't do. A signed-in captain gets links to their own team at the top.

### Feedback and suggestions

**Send feedback or a suggestion** in every page's footer (`/feedback`, open to everyone) takes a name, email, kind (idea, problem, question, other) and message, and remembers which page it was sent from. Each message emails every admin who has notifications on (the same setting as access-request emails), with Reply-To set to the sender so a plain email reply also works. Admins answer from **Admin → Feedback** (`/admin/feedback`): the reply is emailed to the sender from the site's address (Reply-To the admin), kept with the message, and can close it; closed items can be reopened. Signed-in users see their own feedback and the replies on `/feedback`. Spam protection: rate limit, hidden honeypot field, and HTML/script is refused.

### League rules, compliance and goalies

Each league has rules for the season, set by admins on the league's Teams page (**Teams → league → League rules**):

- **Points cap** = **roster size × points per player**, both entered on the form, with the total shown as you type (e.g. 17 × 2.75 = 46.75). Roster size defaults to 17. Blank points per player uses the automatic cap (17 × the middle points of the league's level). The league's per-player figure is the "cap share" next to each team's Avg / player, in the roster builder and its CSV.
- **Highest rating allowed**: no regular player may be rated above it (e.g. 5.00).
- **Players allowed over a rating**: e.g. at most 2 players rated over 4.00.

Every team is checked against them: the team page, team summary and league cards show **In compliance** or **Out of compliance** with each problem spelled out ("Ace Smith is rated 6.00, above the highest rating allowed (5.00)", "3 players are rated over 4.00; 2 are allowed", "Team points … over the cap"), players are tagged *Over max rating* or *Over 4.00*, and the Teams overview counts teams out of compliance per league. Exports add a *Compliance* row per team; the roster builder checks the model live and adds it to its CSV. Every rated player is checked against the rating rules, subs included ; goalies and unrated players aren't.

**Exceptions**: an admin can exempt a player on a team from the two rating rules, with a reason (team page → *Add an exception*). The player is tagged *Exception*; their points still count toward the team. Exceptions are audited and follow the player through a merge.

**Adding a player to a roster** (`/teams/:id/roster/new`, admins and the team's captain) has two parts. **Choose an existing player** searches every listed player by name (all words must match; rater-added placeholders are left out; up to 25 results) and shows each one's teams and rating this season, or the last season they were listed. **Add** puts them on this team with a number, position and sub flag (`POST /teams/:id/roster` with `player_id`); their ratings come with them (ratings are cumulative across seasons), and the change is audited as `player_added_to_roster`. **Add a new player (not listed)** creates a new player. If the name matches someone already listed, the page shows them as *Same name* and asks the captain to pick them or tick *This is a different person* (`confirm_new`) first.

**Positions**: each player on a team page has a position dropdown (F Forward, D Defense, G Goalie, or blank), editable by admins, raters and that team's captain (`POST /teams/:id/roster/:pid/position`; it saves when changed, and every change is audited as `position_changed`). The position is per team spot, so a player can be a goalie on one team and a forward on another. Players see the position as text. The admin player form and the import still set positions too.

**Quick controls everywhere a player is listed** — the team page, the team summary (`/reports/teams?team=…`), the player page (one set per team the player is on) and the player search list: a position dropdown (admins, raters, the team's captain), an **Exception** button (admins; asks for a reason, shows *✓ Exception* once set, click to remove) and an **Edit** button (admins: the full player form; captains: their roster edit). Each one returns to the page and row you were on (a `back` address, accepted only when it's a path on this site). On narrow screens the team summary shows the controls under each player's name.

**Goalies** (position G on the team's roster spot) are tagged *Goalie* and left out of the team's points total, average per player and the rules.

### Roster builder

**Roster builder** in the main menu (signed-in users) is a modeling tool. Pick a team to start from its real roster (a captain starts on their own team), then remove players, add any player in the season by name, or add a hypothetical player at a chosen level, and mark players as subs. The Score (against the league's cap) and the average per player update as you go, with the change from the real roster. Nothing is saved and no roster changes. **Import from CSV** (*Import CSV* at the top, or the card at the bottom) loads a roster from a spreadsheet saved as CSV: a **Player** column ("Last, First" or "First Last") or **First name** + **Last name**, and optionally **Number**, **Sub** (Yes / Sub), **Position** (G marks a goalie), **Team**, and a **Rating** (points) or **Level** (e.g. *C2 Medium*, *C2:M*, *C1*) for players who aren't listed. Header names are matched loosely, commas, semicolons or tabs work, and a CSV downloaded from the builder imports back. **Replace the roster** swaps the model for the file (real players on the chosen team who aren't in the file show as taken off; with no team chosen, a file whose rows all name one team starts from that team), **Add to the roster** adds to it. Listed players are matched by name (accents and case ignored; the chosen team's player wins a tie) and always use their rating from the site; unlisted players with a rating or level in the file come in as hypothetical players, and the rest are listed so you can pick a rating for each or leave them out. The file is read in the browser (`public/js/roster-import.js`) and never uploaded; the model is kept in the browser tab's session storage, so it survives a reload and is gone when the tab closes (**Start over** clears it). Nothing is stored in the database. A template is at `/static/roster-template.csv`. **Print** gives a clean sheet marked "not an official roster"; **Download CSV** (`POST /roster-builder/export.csv`) exports the model with the ratings looked up again on the server, the removed players, and the team totals.

### Analytics (league insights)

**Analytics** in the main menu (signed-in users) shows league insights for the selected season: totals, the level mix, a rating-distribution curve per league and per team, team rankings, players shared between leagues (matrix, combinations, Venn diagram with each league's closest partner), team pairings, and every crossover player. It mirrors the GURHA league-insights page by Andrew Motter (credited in the page title), with the same layout and Barlow fonts, on the current 0–20 scale and level bands.

The numbers are a **snapshot**: an admin clicks **Update analytics** (or calls the API) to recompute them from the live ratings whenever they want fresh figures. A season can have many updates; each one keeps its own address, `/analytics?update=<id>`, so a link always shows the same numbers. `/analytics` (or `?season=<id>`) goes to the season's latest update, and the **Update** menu lists the earlier ones. Weighted averages count every rating; simple averages count each rated player once; unrated players count as players but not in averages; disqualified ratings and rater-added placeholders are left out.

API:
- `GET /api/analytics?update=<id>` (signed in): that update as JSON, with when and by whom it was made. Without `update`, the latest for `?season=<id>` (or the selected season).
- `GET /api/analytics/updates?season=<id>` (signed in): the season's updates, newest first.
- `POST /api/analytics/refresh` (**admins only**; send the CSRF token as `_csrf` or the `X-CSRF-Token` header, optional `season_id`): recomputes and saves a new snapshot. Returns JSON (`{ ok, update, updatedAt, summary }`) when asked for JSON, otherwise redirects to the new update's page. Each refresh is recorded in the audit log.

**Search engines.** The site isn't indexed: every response carries `X-Robots-Tag: noindex, nofollow, noarchive, nosnippet, noimageindex` (pages, exports, static files and the old-hostname redirects), every page has `<meta name="robots" content="noindex, nofollow">`, and `/robots.txt` disallows all crawling. Pages already in a search engine drop out as it recrawls them; use Google Search Console's *Removals* tool to hide them sooner.

**League names.** SportsEngine and older seasons use the old level names: **D3 = today's D2, D2 = today's D1, D1C2 = today's C2** (C1B2 = C1/B2). Each season records which naming it uses (`seasons.division_names`, `former` or `current`), and caps and levels read the season's names that way, so `D2` means today's D1 in an old-naming season and today's D2 in a current one. New seasons use today's names. SportsEngine imports and *Bring in last season* convert old names into today's names when the season uses them. To convert a season that still has the old names, open **Admin → Seasons → the season → League names → Update to today's league names** (`POST /admin/seasons/:id/division-names`; the Teams tab shows a link to it). It renames the season's teams, league caps and league rules in one step (D3 → D2, D2 → D1, D1C2 → C2, with no chaining) and is audited as `league_names_converted`. Archived seasons keep their names.

### Public player lookup (no sign-in)

- The home page (`/`) is a public **name search** for the current season. Results and each public player page (`/player/<id>`) show **only** the player's name, teams, jersey numbers and rating (level and average points). No rating counts, raters, comments, scale, dates of birth, emails or notes. Inactive players and rater-added placeholders aren't listed. Signed-in users still go straight to the full app.
- **Reviews** (main menu, for raters and admins; viewers don't see it): **Appeals** (resolve or reopen, reply by email) and **3rd reviews** (every flagged player in the selected season, close a review with an optional note when no changes are needed, reopen closed ones). Raters can also close or reopen a third review from the player page and see the review note. Changing or disqualifying a rating remains admin-only. The old Admin → Appeals links redirect here.
- Signed-in player pages (`/players/<id>`) have the same **Appeal rating** button, opening the same form with the user's name and email filled in and returning to the signed-in page afterwards. It's shown for players listed publicly in the current season.
- Each public player page has an **Appeal rating** button (old *Contest rating* links redirect). The form takes the person's name, email, relationship to the player, the rating they feel is appropriate (a required level, BEG to A) and why the current rating is inaccurate. They can also tick **Request a reevaluation** and give the **date and time of the player's next game** (read in the league's `TIME_ZONE`; must be upcoming and within a year). Appeals are saved under **Reviews → Appeals** (with *Open*, *Reevaluations* sorted by game time, and *All*; open count on the dashboard) and emailed to admins who have alerts turned on, with Reply-To set to the person's address so admins can answer directly. Admins mark each appeal resolved with an optional note.
- **Rating data and a new rating on every appeal and rating request**: under **Reviews → Appeals** and **Reviews → Rating requests**, each item shows the player's current rating for that season (the rating in use, the raters' average and level, how far apart the raters are, any third-review flag, admin level or earlier assigned rating, teams) and every rating with its rater, date, level, points and comments (disqualified and old-scale ratings shown but marked). **Assign new rating** takes a number from 0 to 20 (up to two decimals; the level steps are offered as suggestions) and a reason, and can resolve the item in the same step. The assigned points become the player's rating for that season everywhere (level, team score and cap, exports, roster builder, analytics, public pages), replacing the raters' average; the ratings themselves are kept. An admin's final-level override is cleared so the level follows the number. The appeal or request records what was assigned and what it replaced, and the change is audited (`rating_assigned`). The player page shows the assigned rating, who set it and why, with **Clear assigned rating** (raters and admins) to go back to the raters' average. Requests for players who aren't listed yet need the player added first. Exports and the team summary mark assigned ratings with *.
- **Reply by email** from **Reviews → Appeals**: write a subject and message on an appeal and the site emails the person (greeting, your message, optionally signed with your name, and their original appeal quoted). Their reply comes back to your own email address. Every email sent is kept on the appeal (with a *not sent* tag if delivery failed, so you can retry), and you can mark the appeal resolved in the same step. Messages are escaped in the email and line breaks are stripped from the subject.
- **How it works** (`/how-it-works`, linked in the header for everyone): ratings are made by a small committee and are a point in time; the full rating scale; how points are averaged, rounded and mapped to levels (with an example); the new level names; and how to appeal or request a reevaluation. Its tables are generated from the scale in `src/lib/levels.js`, so they always match.
- Safety: all queries are parameterized (search text never becomes SQL) and `%`/`_` in search text are matched literally; everything shown is HTML-escaped (pages and emails); the appeal form has a CSRF token, a hidden honeypot field, length limits, control/invisible-character stripping, a strict single-address email check (blocks header injection), and rejects script/HTML tags; search and appeal submissions are rate-limited per IP. Public browsing doesn't create a session, and pages carry `noindex` so search engines don't list player names.

**Roles**

| Role | Can do |
|---|---|
| **Viewer** | Browse every league, team and player, and see averages, submitted ratings and team summaries. Can't rate or change anything. |
| **Rater** | Everything a viewer can, plus submit one rating per player per season. |
| **Admin** | Everything, including approving users, managing players, seasons and imports, and editing ratings. |

People choose **Rater** or **Viewer** when they request access. The admin alert and the Users page show the choice, and the admin approves as either. Admins can change anyone's role later (Make admin / Make rater / Make viewer). Rating pages are blocked on the server for viewers, not just hidden. Viewers can still manage their own password and 2-step verification.

**Seasons**
- Each season has its own teams, rosters (team, jersey, position) and ratings. Players carry over between seasons, so their history builds up over time.
- A season selector under the header switches everything (player list, ratings, team reports, exports) to that season. The **current** season is the default.
- Admins create seasons by hand or by importing from SportsEngine. Admins can also rename seasons, edit teams and divisions, and open or close each season for ratings.
- **Starting a new season** (Admin → Seasons → *Create a season* → *Bring in last season*, or *Bring in rosters* on an existing season's page, `POST /admin/seasons/:id/port`): copies the chosen season's teams and each active, listed player's team spots (number, position, sub). Options, all on by default: **record each returning player's final rating** (`season_players.carried_points`; ratings are cumulative across seasons, so this is only a fallback used when there are no ratings to count, e.g. ones deleted later); **copy league caps, rules and team exceptions**; **move team captains** to the new teams. Optionally **archive the old season** in the same step. Ratings carry over **automatically**, however a player got onto a new season's roster (SportsEngine or CSV import, added by hand, added by a captain), because a season's rating counts every earlier season's ratings (see *Player final rating* below). Until the player has a rating of their own this season it's shown as *carried over from <season>* (marked † on the team summary) and counts as rated in every total (Rated counts, league and team progress, *No ratings yet* lists, the admin dashboard, analytics). New ratings adjust it. Bringing a roster in again is safe: anyone already in the season is left as they are. Rater-added placeholders and inactive players stay behind.
- **Teams** (admins): **+ Add a team** on the Players (leagues) page and Teams tab, on each league's page (league prefilled) and on the season's settings page (`POST /admin/teams` with `name`, `division`, optional `season_id`). Each team page, and each team's summary on the Teams tab (*Move / rename / delete* link), has **Team settings**: rename, **move to another league** (pick one, or *Move to a new league*; `POST /admin/teams/:id`, audited as `team_moved`; its players, captain and exceptions go with it and the new league's cap and rules apply), and **Delete team** (`POST /admin/teams/:id/delete`). Deleting keeps every player on the season roster with their ratings: a player whose only team it was keeps their number and position with no team (shown as *No team*, ready to add to another team, which replaces the team-less spot); a player on other teams just loses this spot.
- **Compare rosters** (Admin → Seasons → *Compare rosters between seasons*, `/admin/seasons/compare?from=&to=`): players in the older season who aren't in the newer one, with the reason (inactive, a rater-added placeholder, no team, or simply not on the new roster), players new in the newer season, and players who changed teams. Tick missing players and **Add ticked players** (`POST /admin/seasons/compare/add`) to put them on the same-name team in the newer season with their number, position and sub status; their ratings carry over.
- **Appeals and rating requests carry over.** Open ones move with the player into the new season when its roster is brought in (*Bring in last season* / *Bring in rosters*) and, when a season is archived, into the current season, so they can still be decided: **Assign new rating** sets the rating in the season they're in now. The season they were made in is kept (`original_season_id`) and shown as *made in Fall, carried over to Winter*. An open one still filed in an archived season (e.g. made before this was added) carries over to the current season when it's decided. Resolved ones stay with their season; reopen one to carry it over. Resolving, reopening and replying by email are never blocked by an archived season.
- **Archiving** (Admin → Seasons → *Archive*, `POST /admin/seasons/:id/archive`; `action=unarchive` to undo): an archived season is read-only. Every change to its ratings, rosters, positions, rules, caps, exceptions, assigned ratings and imports is refused (403), whether it's reached through the season picker or by a team or rating that belongs to it (appeals and rating requests carry over instead, see above). It closes for ratings and is listed under *Archived seasons* with **View** and **Unarchive**. **Archived seasons are visible to admins only** (in the season picker they're marked *archived*). Everyone else always sees the current season: a remembered choice of an archived season is dropped, picking one is ignored, links to a team in an archived season go to the same-named team in the current season (or *not found*), `?season=` and analytics updates for an archived season go to the current one, and season history leaves archived seasons out. Its ratings stay in the database and on every player's season history. The current season can't be archived, and an archived season can't be made current.
- Each player page shows a **season history**: team, average score, level and the change from the previous rated season.

**Raters**
- Request access. An admin must approve the request before the rater can sign in.
- Two-step verification at every sign-in: an **authenticator app** (TOTP) or **email codes**.
- Search players by name, team, division or jersey #. Filter by team, position, "not rated by me" or "needs 3rd review".
- Rate a player with **one overall rating**: pick the level they show (Beginner, D2, D1, C2, C1/B2, B1/A2, A), then Low / Medium / High within it, plus an optional **Comments** box. (Skating, puck skills, passing, shooting, hockey sense and game execution are listed as things to consider, not rated separately.) The points and level update live as you choose.
- **Admin → Users** lists every account in sections by status (*Waiting for approval*, *Waiting for email confirmation*, *Approved*, *Rejected*, *Disabled*), each a one-line row (name, email, role, status) that opens to show details and actions; requests waiting for approval open by default. Quick filters at the top show counts (all, waiting, approved, names that don't match a player). Search by name or email, filter by status, role and name check, and sort by name, newest sign-up or last sign-in (`/admin/users?q=&status=&role=&name=&sort=`).
- **Name check**: each account's name is compared with every listed player (any season; accents, case and punctuation ignored). The row shows the matching player, a **Close match** (same last name and a similar first name, e.g. Matt / Matthew, or the same first name with a last name one letter off), or a red **No matching player** / **No last name** flag. *Name doesn't match a player* (`?name=flagged`) lists the flagged accounts for review: **Mark as checked** keeps an account and stops the flag (undo with *Undo checked*; audited), **Delete account** removes it (`POST /admin/users/:id/delete`, audited as `user_deleted`), and **Delete ticked accounts** removes several at once (`POST /admin/users/delete`). Accounts with ratings can't be deleted, because that would delete their ratings; disable them instead. You can't delete yourself or the last admin.
- **Admin → Raters**: every rater (including admins and paper raters) with how many players they've rated, how many were disqualified, and when they last rated, for the selected season or all seasons. Click a rater to see each player they rated: team and number, the level and Low/Medium/High they chose, points, date, comments, and paper/disqualified tags, with links to the rating on the player page. The rating count on **Admin → Users** links here too.
- **Add Player** (admins, `/admin/players/new`) has an optional **Rating** section with the same level + Low/Medium/High scale and a comments box. Picking a level saves the rating as the admin's own rating for the selected season, in the same step as creating the player; leave it blank to add the player unrated. Shown only while ratings are open for the season.
- **Add unlisted players** (raters and admins, from a team page while ratings are open): for someone who isn't on the roster or isn't wearing their rostered number. Enter a name and/or the number they're wearing plus a brief description (required), then rate them right away. They're listed under *Added by raters* on the team, tagged *Added*, and don't count toward the team Score. If two raters add the same name/number on the same team, the first record is reused. Admins see who added them and can merge them into the real player from the player page (*this is really…*); ratings move over and the rostered number stays.
- After submitting a rating, the rater goes back to the roster the player was opened from (team page, league, search or unrated list, filters kept), scrolled to that player, even if they went through the player's page first. Only same-site roster pages are used as the return address.
- **One rating per player per rater, per season.** This is enforced in the database. Submitting again in the same season shows:
  > You already rated this player. If you feel this is an error, or would like to change your rating, please contact an Admin
- View submitted ratings and averages. Other raters show as "Rater 1", "Rater 2" by default.
- **Export** (Teams tab: *Export all*, *Export league*, or *Export CSV* on a team summary): League, Team, Player, Number, Rating (average points) and Level, one row per team spot, ordered league → team → jersey. After each team come two summary rows: **Team points total** (its Score, with the cap in the Level column) and **Average per player** (over rated skaters, subs included, with its level). **Download CSV** opens in Excel/Sheets; the export page itself prints as a clean table grouped by team.
- **Teams tab**: pick a league, then a team, to see its printable *Team Player Rating & Division Summary*. Each team shows its **Score** (the sum of every skater's final rating, subs included: a full roster is 14 full-time skaters and 3 subs; goalies don't count, unrated players count 0) and its **average points per rated player**. Each league's **cap** is **17 × the middle points of its level** (D2 34, D1 85, C2 136, C1/B2 187, B1/A2 238, A 340), worked out from the league's name (`C1B2`, `C1/B2`; old names like `D3`/`D1C2` map to their new levels); admins can override it per league and season. The Score is **green** at or under the cap, **yellow** up to 5 over, **orange** over 5 and up to 10 over, and **red** more than 10 over; leagues whose names aren't levels have no cap.

**Admins**
- Approve or reject access requests (by email notification and on the Users page). Promote users to admin, disable accounts, reset a user's two-step verification.
- Add or edit players manually. Import players from **CSV / JSON**, or sync from **SportsEngine**.
- **Edit or delete any submitted rating**, with an optional reason. Every change is written to the audit log.
- Set a final level override on a player.
- Edit categories: weights, score ranges, guide text, and adding or deactivating categories.
- Players are **flagged for a third review** when raters' levels differ by 2 or more, as the form's guidelines require.
- Export everything to CSV.

## How scores are calculated

Raters give each player one overall rating: a level, then **Low / Medium / High** within it. Each choice is worth fixed points:

| Level | Low | Mid | High |
|---|---|---|---|
| BEG (Beginner) | 0 | | |
| D2 *(was D3)* | 1 | 2 | 3 |
| D1 *(was D2)* | 4 | 5 | 6 |
| C2 *(was D1/C2)* | 7 | 8 | 9 |
| C1/B2 | 10 | 11 | 12 |
| B1/A2 | 13 | 14 | 15 |
| A | 20 | | |

**Points changed in December 2026**: every existing rating was rescored from the level and step it records (e.g. C2 Medium 7 → 8, A 15 → 20); `rescore_2026_12` keeps each rated player's average and level before and after, and How it works explains the change. **Level names changed earlier that month** (points and meaning unchanged): D3 → D2, D2 → D1, D1/C2 → C2; C1/B2, B1/A2, A and BEG stay. A one-time update renamed every stored rating, admin level override and appeal.

- **Rating** = the points for the chosen level and step (0–20).
- **Calculated level**: round the average to the nearest whole point using standard rounding (.5 and up rounds up), then take the level that point value belongs to (0 BEG, 1–3 D2, 4–6 D1, 7–9 C2, 10–12 C1/B2, 13–17 B1/A2, 18–20 A). Displayed scores are rounded to 2 decimals the same way.
- **Player final rating** is **cumulative across seasons**: in a season it's the average of every counted rating from that season and all earlier seasons, where **each rater counts once, with their latest rating** (a rater who rates again, in any season, replaces their earlier rating; a new rater adds to the average). A rating **assigned** on an appeal or rating request is a **fresh start**: it replaces every rating before it, counts as one rating, and ratings submitted after it average in. Disqualified and old-scale ratings never count, and later seasons never change an earlier season's rating. Until a player has a rating of their own in a season, it shows as *carried over from <season>*. The player's level comes from the rating, unless an admin set an override for that season. The player page lists this season's ratings and the ones *still counted from earlier seasons* (`src/lib/ratings.js`, `summarize`).
- **3rd review flag**: raters' calculated levels for the player differ by ≥ 2 levels. After looking into it, a rater or admin can **close the review** from the player page (with an optional note) when no changes are needed; the flag then disappears from lists, team summaries and the dashboard for that season. It reopens by itself if the counted ratings change (a new rating, an edit, a disqualification or deletion), and raters or admins can reopen it by hand (also from **Reviews → 3rd reviews**).
- Ratings made on the old 0–11 scale are still shown (tagged "old 0–11 scale") but don't count toward any average. An admin can edit one to re-score it on the new scale, or delete it so the rater can rate again.

The form has one optional **Comments** box. Admins can still set a final level override per season.

Ratings made under the earlier systems (separate Skating / Puck Skills / … categories, on either the 0–11 or the level scale) were removed by a one-time update, so only single overall ratings count. Each removed rating was copied into the **Audit log** first (action `rating_deleted`, with its scores and comments), and its rater can rate that player again. The old categories are kept (inactive), and the Categories admin page is no longer in the menu.

## Deploying on Railway

1. Create a new Railway project → **Deploy from GitHub repo** → `gurha-ratings`.
2. Add a **PostgreSQL** database to the project.
3. On the app service, set these variables (see `.env.example`):
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`
   - `NODE_ENV=production`, `SESSION_SECRET`, `ENCRYPTION_KEY`, `APP_URL=https://gurha.recleagueratings.com`
   - `ADMIN_EMAIL`, `ADMIN_PASSWORD`: your first admin account. It is created on first boot.
   - `RESEND_API_KEY` (or the `SMTP_*` variables) and `MAIL_FROM`.
4. Deploy. Migrations run automatically at startup. The health check is `/healthz`.
5. **Custom domain**: Service → Settings → Networking → *Custom Domain* → `gurha.recleagueratings.com`. Railway gives you a CNAME to add at your registrar (name `gurha`), plus a TXT verification record if it asks for one. TLS is issued automatically. See [Domains and leagues](#domains-and-leagues).
6. **Email (Resend)**: see [Email](#email) below.

## Domains and leagues

Each league is its own deployment of this app, with its own database, admins, raters and ratings, on its own subdomain of `recleagueratings.com`:

| League | Address | Railway |
| --- | --- | --- |
| GURHA | `https://gurha.recleagueratings.com` | this project |
| A future league | `https://league2.recleagueratings.com` | a new project (or service + Postgres) deployed from the same repo |

**Moving GURHA to `gurha.recleagueratings.com`**
1. Railway → the app service → Settings → Networking → *Custom Domain* → add `gurha.recleagueratings.com`. At the registrar for `recleagueratings.com`, add the CNAME Railway shows (name `gurha`) and any TXT verification record. Keep `robertmagnusmissesthe.net` attached as well.
2. Set `APP_URL=https://gurha.recleagueratings.com` (used in every emailed link) and `REDIRECT_HOSTS=robertmagnusmissesthe.net,www.robertmagnusmissesthe.net` (only list the ones attached in Railway). Visits to an old hostname get a permanent redirect to the same page on the new one, so bookmarks and old email links keep working. Admin → Email shows where email links go (*Links go to*) and warns if `APP_URL` is still one of the old hostnames. `/healthz` and `/webhooks/*` answer on any hostname.
3. Email: verify `recleagueratings.com` in Resend once (it covers every league), then set `MAIL_FROM=GURHA Ratings <gurha@recleagueratings.com>` and `MAIL_DOMAIN=recleagueratings.com`, and point the Resend webhook at `https://gurha.recleagueratings.com/webhooks/resend`. Until then, keep sending from robertmagnusmissesthe.net; nothing breaks.
4. Redeploy. Sign-ins are tied to a hostname, so everyone signs in once more on the new address. Sessions on different leagues' subdomains are separate, too.

**Adding a league** (e.g. `league2`): create a new Railway project from this repo with its own Postgres, set the same variables with `APP_URL=https://league2.recleagueratings.com`, `APP_NAME`, `ADMIN_EMAIL`/`ADMIN_PASSWORD` and `MAIL_FROM=<League> Ratings <league2@recleagueratings.com>`, then add the `league2` custom domain as above. (Page text still says "GURHA" in places; making the league name fully configurable is a follow-up before a second league goes live.)

Until email is configured, codes are printed to the server log. That is fine for testing, but not for real users.

## SportsEngine

Set `SPORTSENGINE_CLIENT_ID`, `SPORTSENGINE_CLIENT_SECRET` and `SPORTSENGINE_ORG_ID`. Then use **Admin → SportsEngine**:

1. **Choose a SportsEngine season.** The current season (the one running today, or the latest that has started) is offered first; older seasons are listed below it. Only that season's teams are shown on the next step.
2. **Tick the teams to import**, and choose the GURHA season they go into. That can be an existing season, or a new one named and dated from SportsEngine.
3. **Import.** Teams and roster entries are created in that season. Players are matched to existing GURHA players (by SportsEngine ID, then name), so history carries across seasons. Nobody is deleted, and re-importing updates the roster in place.

SportsEngine rejects queries over a complexity budget (101; roughly 1 + page size × nested objects). The app only requests the fields it uses: team ID/name/division, and player name, jersey, position, profile ID, date of birth and SportsEngine ID. It sizes pages to fit the budget, and if the API still reports "Query is too complex", it shrinks the page and retries. A player's profile ID and SportsEngine ID are stored as person-level IDs alongside the roster entry's registration ID, so the same person is recognised across registrations and seasons. Override the budget with `SPORTSENGINE_MAX_COMPLEXITY` if SportsEngine changes it.

The integration authenticates with OAuth client credentials. It reads the GraphQL schema (introspection) and builds every query from the fields your access actually exposes. SportsEngine's `Team` has no season field (only `divisionId`), so teams are matched to a season by whichever link the API offers: a season argument on `teams`, a season field on the team, divisions (queried per season, or carrying a season), or seasons that list their divisions or teams. If there's no `seasons` query, the season list is built from the seasons that divisions or teams point at. If the API offers no link at all, every team is listed, grouped by division, with filters for created date (defaulting to four months before the season starts) and status. **Apply filters** reloads the list from the server; **Show all** clears them. Diagnostics reports which link was used. Rosters are fetched per team with `team(id)` when available. **Admin → SportsEngine → Diagnostics** runs a dry run that shows the generated query and the raw response. If introspection is disabled for your account, set `SPORTSENGINE_ROSTER_QUERY`.

## Password requirements

Passwords must:
- be at least 12 characters long
- include a capital letter, a lowercase letter and a number
- include a special character from `! @ # $ ^ * _ - + . , : ? ~` (optional for passwords of 15+ characters)
- not contain characters common in XSS/SQL-injection payloads: `< > ' " ` ` ; \ / & = % ( ) { } [ ] |`, spaces, or `--`
- not repeat a character more than twice in a row (`aaa`, `111`)
- not run more than two letters or numbers in sequence, up or down (`abc`, `cba`, `123`, `321`); passwords of 15+ characters may have three, but not four (`abcd`, `1234`)

**Browser-suggested passwords work.** The 15-character exceptions match what browsers generate: Chrome suggests 15 random letters and digits, and Safari/iCloud Keychain uses `xxxxxx-xxxxxx-xxxxxx`. Password fields also carry a `passwordrules` attribute (`minlength: 15; … max-consecutive: 2;`), which Safari, iCloud Keychain, 1Password and other generators read so their suggestions follow the rules. The checklist updates when a password is autofilled, not just typed.

The request-access, reset and change-password screens show the requirements and tick them off as you type. The rules live in one file (`public/js/password-policy.js`) used by both the browser and the server, so they can't drift apart. Passwords set before this rule are checked when the user signs in; if one doesn't qualify, the user must choose a new password before they can do anything else.

## Email

Email goes through **Resend's HTTPS API**, which works on Railway even where outbound SMTP is blocked.

**Setup**
1. In Resend → **Domains**, add `recleagueratings.com` (skip this if it's already verified on your account). Add the DNS records Resend lists at your registrar: SPF/MX on the `send` subdomain and the DKIM `resend._domainkey` TXT record. Adding a DMARC record (`_dmarc` TXT, e.g. `v=DMARC1; p=none;`) helps deliverability.
2. In Resend → **API Keys**, create a key with *Sending access* restricted to `recleagueratings.com`.
3. In Railway, set:
   - `RESEND_API_KEY` = that key
   - `MAIL_FROM` = `GURHA Ratings <gurha@recleagueratings.com>` (any address on the verified domain) and `MAIL_DOMAIN` = `recleagueratings.com`
   - `MAIL_REPLY_TO` (optional) = where replies should go, e.g. the commissioner's inbox
4. Redeploy, open **Admin → Email** and click **Send test email**.
5. *(Optional)* Track deliveries and bounces: in Resend → **Webhooks**, add `https://gurha.recleagueratings.com/webhooks/resend` for `email.delivered`, `email.bounced`, `email.complained` and `email.delivery_delayed`. Set its signing secret as `RESEND_WEBHOOK_SECRET`. Requests are signature-checked.

**What gets sent**

| Email | To | When |
|---|---|---|
| Sign-in / setup code | User | Signing in with email codes, or turning them on |
| New access request | Admins (each can opt out on their account page) | Someone requests access |
| Approved / not approved | Requester | An admin approves or rejects the request |
| Password reset link | User | "Forgot password" |
| Security notice | User | Password changed or reset, 2-step method changed, or an admin resets their 2-step |
| Test | Anyone | Admin → Email |

Sends time out after 10 seconds. When Resend rate-limits or errors, the send is retried with the same idempotency key, so no duplicate is sent. If a sign-in code still can't be sent, the user sees a "couldn't send your code" message and can retry immediately. **Admin → Email** shows the provider, sender, warnings (e.g. a `MAIL_FROM` outside `MAIL_DOMAIN`) and a log of recent email with its status (sent / delivered / bounced / failed). Codes are never stored in the log.

## Browsing

**Players** opens on the leagues for the selected season (C1B2, D1C2, D2, D3…). Each league card shows its teams, players and rating progress. Open a league to see its teams, then a team to see its roster (regulars, then subs) with Rate buttons, then a player for their ratings and season history. Breadcrumbs (Leagues › League › Team › Player) link back up. The search box and "Players I haven't rated" / "All players" links are on the leagues page.

## Look and feel

The pages sit on a rink: a full NHL-proportion rink drawn in SVG, rotated for phones. The header is styled like a scoreboard with jersey-style headings (the Oswald font, self-hosted under the SIL Open Font License). Sponsor "dasher boards" scroll under the header, and there are board ads in player lists and a footer banner. The sponsors are fictional and live in `src/lib/ads.js` and `public/ads/`. Set `ADS_ENABLED=false` to turn all ads off.

## Players, registrations and duplicates

SportsEngine issues a new **SportNgin ID for every registration**, not every person. The same player can show up as "Hassan" #50 on one team and "Hassan (Sub)" #23 on another, with two different IDs. The app keeps three separate things:

- **A player** is a person. They're rated **once per season** however many teams they're on.
- **Registration IDs:** every SportNgin/SportsEngine ID seen for that person. A known ID always links straight back to them.
- **Roster spots:** the teams a person is on in a season, each with its own jersey, position and sub flag. Team reports list everyone on the team (subs marked). The player list shows each person once.

Imports match people in this order:

1. A registration ID already linked to someone.
2. **Same name + same date of birth.** Names are normalized first: "(Sub)", "[sub]" and "- Sub" are stripped and recorded as a sub spot; case, accents and punctuation are ignored.
3. Same name when one side has no date of birth and only one person matches.

**Different dates of birth always mean different people** (e.g. a father and son with the same name). Anything ambiguous comes in as a new player and is listed under **Admin → Duplicates**.

**Admin → Duplicates** compares every pair of records and scores how likely they are the same person:
- **Names:** exact matches, typos (Smyth / Smith, one or two letters), nicknames (Mike / Michael, Bob / Robert, Jon / Jonathan …), initials (J / John), short forms, hyphenated last names, and first and last names swapped.
- **Evidence:** the same date of birth, the same team and number in a season, or a rater-added placeholder ("Unlisted #12") whose note mentions a rostered number on its team.
- Each pair gets a **confidence** (high, medium or low) and the reasons; matching name parts are highlighted green and similar ones amber. Siblings (same last name, different first name) and records with different dates of birth are not suggested.
- Filter by confidence or name, or open **Find duplicates** on a player page to see pairs for one player. **Merge two specific players** takes two IDs or player-page links and shows both records side by side first.
- The record suggested to keep is a real (not rater-added) one, then the one with more ratings, then one with a date of birth. Either can be kept. **Different people** hides a pair for good. **Merge all exact matches** handles every same-name + same-date-of-birth pair in one click.

Merging moves registration IDs, rosters, level overrides, ratings, appeals, rating requests and suggestions to the kept record (a second pending suggestion from the same person is closed). If one rater rated both records in the same season, the earlier rating is kept. Every merge is recorded in the audit log.

## SportsEngine roster export (.xls)

**Admin → Import → SportsEngine roster export** takes the workbook SportsEngine exports: one sheet per team. Each sheet has `League`, `Division`, `Season` and `Team` rows (the team row includes the SportsEngine team ID), then a header row: `SportNgin ID`, `Jersey #`, `First Name`, `Last Name`, `Position`, `Date of Birth`, `Gender`, `Height`, `Weight`, `Shoots`, `Grad Year`, `High School`, `ACT`, `SAT`, `GPA`.

| Export column / row | Stored as |
|---|---|
| `League` row | Ignored: it's always Greer Upstate Recreational Hockey League (GURHA) |
| `Team` row (name + ID) | Team in the chosen season, linked by SportsEngine team ID |
| `Division` row (`C1B2 DIVISION`) | Team division (`C1B2`) |
| `Season` row | Suggested season name (the last value, e.g. `FALL SEASON 2026`) |
| `SportNgin ID` | A registration ID on the player (see above) |
| `Jersey #`, `Position` | The player's roster spot on that team (a blank value doesn't erase an existing one) |
| `First Name`, `Last Name` | Player name. Tags like "(Sub)" are removed and mark the spot as a sub; "(Substitute goalie)" also sets the position to goalie |
| `Date of Birth` | Player's date of birth, used for matching. Raters only see the age calculated from it |
| Gender, Height, Weight, Shoots, school/test columns | Ignored |

After upload, the review page shows every row's match (**Existing**, **New**, **Same person** as another row in the file, or **New · review**) and how many people the roster rows add up to. You then pick the teams and the season to import into. Nothing is saved until you confirm, and the upload is discarded afterwards. Only the Excel 97–2003 `.xls` format is supported.

**Admin → Import → SportsEngine registration report (.csv)** compares SportsEngine's registrations report with the rosters of the season selected at the top. Columns are found by meaning, so later reports with slightly different headers still read: `athlete_1_first_name`, `athlete_1_last_name`, `athlete_1_dob`, then per division a `D2 Teams`-style column (the team, or a free-agent answer) followed by that division's `… Player or Goalie` columns. If a team wasn't picked but exactly one team's Player or Goalie question was answered, that team is used (and noted). Emails and order details are ignored and not stored. People who registered more than once are counted once; a person can be registered on several teams.

- **Teams** are matched by name without SportsEngine's `TEAM n` (`TEAM 2 SLOTHS` → `2 SLOTHS`), allowing one typo per word and extra words (`MATTRESS MEN` → `2 MATTRESS MAN STORES`), in the same league. A renamed team (`WARRIORS`, now `Goons`) is matched **by roster**: the team in that league already holding at least half (and 3+) of the label's registered players. Picks saved on the review page, and old names of teams renamed in Team settings, are remembered per season (`registration_team_map`), so later uploads match on their own.
- **Review** (nothing changes until you apply), with checkboxes: **New players** (created and put on their team), **Registered, not on the roster** (added to that team; other teams kept), **Goalies** (position set to G on the team they registered for as goalie) — all ticked by default; **Marked goalie, registered as a player** (clears the G) and **On a roster, not registered** (takes them off that team; they stay in the season, unrostered) — unticked. Also: a by-team table, free agents, and possible duplicates.
- **Apply** makes only the ticked changes and confirms carried-over players who are registered for their team (clears *Not on current roster*). Ratings are never changed. The report stays open, so you can review again or upload a newer report any time; running it again with the same report leaves only the optional items.

Importing a new export over a season that already has rosters (for example one ported from the last season):

- **Ratings are never changed or deleted.** They belong to the player, so they follow them to any team.
- People not in the database are added as new players; people already in it (even unrostered this season) get a spot on the team the file lists.
- **Move players to the teams in this file** (on by default): a player on a different team in this season is taken off it, so they aren't on both. People who aren't in the file, and teams on sheets you didn't select, are left alone. The result lists every move and any team left with no players.
- Teams match by SportsEngine team ID, then name, then name without SportsEngine's number (`3 ACE LANDSCAPING` = `1 ACE LANDSCAPING` = `Ace Landscaping`): in the same league first, else the only team in the season with that name (unless the name is on two teams in the file, like `4 ODD PELICANS` and `7 ODD PELICANS`). A matched team takes the file's league and team ID; a name an admin typed (`Goons`, `Smoke Show`) is kept unless the file renames the team.
- League names: files with an old-only name (`D3`, `D1/C2`) are translated to today's names; files already using today's names (`C1B2`, `C2`, `D1`, `D2`) are kept as they are.
- If no season has the file's exact name, the current season is preselected when its name fits (`Winter` for `WINTER 2027`).
- **Not on current roster:** once a season has had a roster import, players carried over from the previous season (by *Bring in rosters*) that no import has listed are flagged *Not on current roster* on their team page and team summary. The import result counts them, and **Admin → Seasons → (season) → Not on current roster** lists them with **Keep selected** (clears the flag) and **Take selected off their team** (they stay in the season unrostered; ratings are kept).

## Paper rating forms

For raters who'd rather not create an account. **Admin → Paper forms** (or **Print paper form** on a team page):

1. **Print.** Pick one or more teams; each gets a numbered form (e.g. `PF-0007`) listing the whole roster, about 10 players per landscape Letter page, with a few blank write-in rows and an optional rating-guide page. Each page carries the form code and page number so scans can be matched up.
2. **Fill in.** Raters write their name, the points for each category (from the scale key on the sheet: e.g. D2 Mid = 4), and any comments. Blank rows are fine; they're skipped.
3. **Enter.** Only admins can enter sheets. Open the form → **Enter a filled-in sheet**, choose the rater (or create a *paper rater* by name, optional email), optionally attach the scan or photo (PDF, JPEG, PNG, WebP, HEIC; 10 MB max), and type the grid in. Overall scores calculate as you type. Partly filled rows and numbers that aren't on the scale are rejected with a row-by-row list.

Paper ratings follow the same once-per-season rule: if that rater already rated a player (online or on another sheet), the row is skipped and reported, and the existing rating stays (admins can edit it from the player page). Ratings show a **paper** tag (admins see the form code). Scans are stored in the database and only admins can view them.

Paper raters have no password and can't sign in or reset a password, and they don't appear in the Users list. If one later requests access with the same email, their record (and ratings) is converted into a normal pending account.

## Import format

Files are imported into the season selected at the top of the page. Use CSV or JSON with any of these columns: `first_name`, `last_name` (or one `name` column), `jersey_number`, `team`, `division`, `position` (F/D/G or Forward/Defense/Goalie), `age`, `email`, `external_id`, `notes`. Download a template from Admin → Import.

## Local development

```bash
npm install
cp .env.example .env    # set DATABASE_URL to a local Postgres; leave NODE_ENV unset
npm run dev             # http://localhost:3000
npm test                # needs a Postgres database; set TEST_DATABASE_URL
```

The test suite drops and recreates the schema in `TEST_DATABASE_URL`, so never point it at production.

## Tech

Node 22 · Express 5 · PostgreSQL · server-rendered EJS. The front end is mobile-first with no build step. Sessions are stored in Postgres. Passwords are hashed with bcrypt. Authenticator secrets are encrypted with AES-256-GCM. The app uses CSRF tokens, Helmet/CSP and rate limits on auth endpoints.
