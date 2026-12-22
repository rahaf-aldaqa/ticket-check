<p align="center">
  <img src="docs/banner.png" alt="Ticket Check: Don't let assumptions become requirements. Checks a Jira ticket against the context around it, before development starts." width="100%">
</p>

<p align="center">
  <a href="https://devpost.com/software/ticketcheck"><b>Project page</b></a> &nbsp;·&nbsp;
  <a href="#what-it-finds"><b>What it finds</b></a> &nbsp;·&nbsp;
  <a href="#see-it-in-jira"><b>Screenshots</b></a> &nbsp;·&nbsp;
  <a href="#how-it-works"><b>How it works</b></a> &nbsp;·&nbsp;
  <a href="#run-it-yourself"><b>Run it yourself</b></a>
</p>

**Ticket Check is a Jira panel that finds the decisions nobody made, before development starts.** One click compares a ticket with its epic, its linked issues and your Confluence docs, then asks the questions that would otherwise come up halfway through the sprint.

## Why I built it

A Jira ticket can be implemented exactly as written and still deliver the wrong thing.

I once wrote a ticket asking the team to record "reset password" in the audit log. The system had two reset-password actions: resetting your own, and an admin resetting someone else's. I wrote the ticket as if there were only one, and nobody asked which. We found out weeks later and had to redo the work.

The gap wasn't in the wording. You could only see it if you knew the rest of the system. So Ticket Check doesn't make a ticket sound better. It reads what the team already has and points to what hasn't been decided.

## What it finds

| Finding | What it means |
| :--- | :--- |
| 🔴 **Contradicts** | The ticket says one thing, a related ticket or document says another |
| 🟠 **Conflict** | One term in the ticket can mean two different things |
| 🔵 **Unclear** | A decision is missing, so someone would have to guess |
| 🟣 **Already built** | A finished ticket or a document shows this already exists |
| 🟡 **Overlaps** | An unfinished ticket is changing the same thing right now |

Every finding is one statement, one question and the source it came from. Up to six are shown, with the blocking ones first.

> **Example, from fictional demo data**
>
> **Contradicts:** Ticket skips the mandatory administrator approval for refunds.<br>
> **Question:** Should operator refunds wait for Merchant Administrator approval before processor submission?<br>
> **Source:** Merchant Portal — Refund Authorization Policy (Demo)

## See it in Jira

**1. Run a check.** The questions that block the work come first.

<img src="https://d112y698adiu2z.cloudfront.net/photos/production/software_photos/006/268/379/datas/original.png" alt="The Ticket Check panel showing Not ready, with three blocking questions" width="100%">

**2. Answer, or ask a teammate.** Pick a suggested answer, write your own, or mention someone in a Jira comment.

<img src="https://d112y698adiu2z.cloudfront.net/photos/production/software_photos/006/268/400/datas/original.png" alt="Answering a finding with suggested options, a custom answer or a teammate mention" width="100%">

**3. Add the decisions.** You review every line first. The rest of the description stays as it was, and you can undo the last add.

<img src="https://d112y698adiu2z.cloudfront.net/photos/production/software_photos/006/268/403/datas/original.png" alt="Confirmed answers under a Decisions heading, each with a name and date" width="100%">

<details>
<summary><b>More: findings that come from other tickets</b></summary>
<br>
<img src="https://d112y698adiu2z.cloudfront.net/photos/production/software_photos/006/268/399/datas/original.png" alt="One finding for work already built and one for work that overlaps" width="100%">
</details>

## How it works

```mermaid
flowchart LR
  A["Jira ticket"] --> D["AI review"]
  B["Epic and linked issues"] --> D
  C["Confluence pages"] --> D
  D --> E["Code checks<br/>each finding"]
  E --> F["Your team<br/>answers"]
  F --> G["Signed decisions<br/>in the ticket"]
```

**The AI suggests, the code verifies, the team decides.**

- **Quotes are checked.** A contradiction must quote its source, and the code confirms the quote is really there. If it isn't, the finding is dropped.
- **Your permissions apply.** Every Jira and Confluence request runs as the current user, so a check reads only what that person can open.
- **No outside servers.** The app runs on Atlassian Forge and uses a Claude model through Forge's LLM API. Results are saved in Jira, so anyone who can open the ticket can see its findings.
- **Nothing changes without a click.** It never changes a ticket's status, and it edits the description only when you add or undo decisions.

<details>
<summary><b>Where things are in the code</b></summary>
<br>

| Path | What it does |
| :--- | :--- |
| `src/frontend/index.jsx` | The Jira panel, built with Forge UI Kit |
| `src/resolvers/index.js` | Reads Jira and Confluence, calls the AI, saves results |
| `src/resolvers/analysis.js` | The AI instructions and the checks each finding must pass |
| `tests/` | 24 automated tests, with made-up data and AI replies |
| `manifest.yml` | Forge modules and permissions |

</details>

## Run it yourself

You need a Jira Cloud site, [Node.js](https://nodejs.org/) 22.15 or newer, and the [Forge CLI](https://developer.atlassian.com/platform/forge/set-up-forge/).

```bash
npm install
npm test          # run the tests
forge register    # give your copy its own app ID
forge deploy
forge install     # install in Jira, then again for Confluence
```

Then open a Jira issue, click **Apps**, choose **Ticket Check**, and click **Run Ticket Check**.

## What's next

- Choosing sources per ticket, from reusable groups of pages
- Acceptance-criteria and edge-case checks
- Reading ticket attachments
- Testing with product owners, BAs, developers and QA on real teams

---

Built by **Rahaf AlDaqqa** for [Codegeist 2026](https://codegeist2026.devpost.com/), with Claude as a coding partner. The idea, product decisions and design choices are mine.

[Privacy Policy](https://rahaf-aldaqa.github.io/ticket-check-legal/privacy.html) · [Terms of Service](https://rahaf-aldaqa.github.io/ticket-check-legal/terms.html)
